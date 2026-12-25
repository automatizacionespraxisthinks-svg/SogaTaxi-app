package co.sogataxi.conductor

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Cómo se lee el GPS según lo que está haciendo el conductor. */
enum class ModoGps { CARRERA, ESPERA, PAUSA }

class Lectura(
    val lat: Double,
    val lng: Double,
    val precisionM: Float?,
    /** Lo que mide el GPS (15/12/2026): orienta el carro del mapa. Nulos si no los da. */
    val velocidadMs: Float? = null,
    val rumbo: Float? = null,
)

/** El GPS del sistema. Las lecturas se entregan a [MotorDeTurno.lectura], en el hilo principal. */
interface Gps {
    /** Falso si no hay permiso de ubicación. */
    fun configurar(modo: ModoGps, intervaloMs: Long): Boolean
    fun detener()
}

/** El socket `/rt` de la API (socket.io 4), el mismo de la PWA. */
interface TiempoReal {
    /** `eventos`: los únicos que hay que escuchar y pasar a [OyenteTiempoReal.evento]. */
    fun conectar(url: String, token: String, eventos: List<String>, oyente: OyenteTiempoReal)
    fun desconectar()
}

/** Se puede llamar desde cualquier hilo. */
interface OyenteTiempoReal {
    fun conectado()
    fun desconectado()

    /** `json`: el primer argumento del evento, como texto JSON, o nulo. */
    fun evento(nombre: String, json: String?)
}

/** Lo que el sistema le presta al motor mientras el turno está abierto. */
interface AnfitrionDeTurno {
    val gps: Gps
    val tiempoReal: TiempoReal

    /** Cada 20 s con el turno vivo (Android renueva aquí su candado de CPU). */
    fun latido()

    /** El motor ya soltó GPS y socket: el sistema suelta lo suyo. */
    fun alDetener()
}

/**
 * El turno abierto: GPS, socket, cola y vigilancias. Es la parte de la app
 * que tiene que seguir viva con la pantalla apagada.
 *
 * Quién la mantiene viva es cosa de cada sistema: en Android, un servicio en
 * primer plano de tipo `location` (`TurnoService`); en iPhone, la
 * actualización de ubicación en segundo plano (`TurnoIos`). Lo que hace
 * mientras vive es esto, y es lo mismo en los dos.
 */
class MotorDeTurno(private val anfitrion: AnfitrionDeTurno) : OyenteTiempoReal {
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    var activo = false
        private set

    private var latido: Job? = null
    private var vigiaDeFase: Job? = null
    private var iniciadoEn = 0L
    private var ultimaLecturaEn = 0L
    private var lecturasEnModo = 0
    private var avisoSinGps = false
    private var avisadoSinGpsEn = 0L
    private var modoActual: ModoGps? = null

    /** Segundos entre envíos, en carrera y en espera; los dicta la API (`rules.positionSeconds`). */
    private var cadenciaCarrera = 2
    private var cadenciaEspera = 2
    private var ultimoEnvio = 0L

    /** Falso mientras el sistema lo revivió y la oficina no ha dicho que el turno sigue. */
    private var confirmado = true

    /** `revivido`: lo arrancó el sistema solo, no el conductor desde la pantalla. */
    fun iniciar(revivido: Boolean) {
        if (activo) return
        activo = true
        confirmado = !revivido
        // Si quedaba el aviso de un turno interrumpido, ya no aplica.
        Avisos.quitar()
        avisoSinGps = false
        ultimaLecturaEn = 0L
        Diagnostico.turnoIniciado()
        Campana.reanudar()
        Diagnostico.evento(if (revivido) "Servicio revivido por el sistema" else "Servicio de turno iniciado")
        leerReglas()
        socketConectado = false
        intentoDeReconexion = 0
        conectarSocket()
        // Respaldo: cada 20 s, si quedó algo en la cola, se intenta otra vez.
        latido = escena.launch {
            while (isActive) {
                delay(20_000)
                if (Cola.hayDelConductor()) Cola.vaciar()
                anfitrion.latido()
                vigilarGps()
            }
        }
        // El GPS cambia de ritmo con la fase: alta precisión en carrera, a la
        // cadencia de espera cuando está disponible y suave en pausa.
        // Si la sesión se cae con la app en segundo plano (401: la oficina
        // suspendió o revocó el celular), el turno no se queda vivo con el
        // GPS encendido hasta que el conductor abra la app.
        iniciadoEn = ahoraMs()
        vigiaDeFase = escena.launch {
            // También si la API confirma que ya no hay turno (la oficina lo
            // cerró con el socket caído y se perdió `shift:closed`): sin esto
            // el GPS seguía enviando cada 2 s y la API rechazaba cada envío.
            Sesion.flujo.map { Triple(it.fase, it.enLinea, it.turnoDesde != null) }.distinctUntilChanged()
                .collect { (fase, enLinea, conTurno) ->
                    // Viendo el resumen también se puede haber cerrado (24/12/2026).
                    val cerrado = fase == Fase.FUERA_DE_TURNO || (fase == Fase.RESUMEN && !conTurno)
                    if (fase == Fase.ACCESO || (cerrado && enLinea)) detener() else configurarGps(modoGps(fase))
                }
        }
        if (revivido) escena.launch {
            // Lo que el teléfono recuerda puede ser de ayer (24/12/2026): antes
            // de leer la ubicación, la oficina confirma que el turno sigue abierto.
            while (activo && !confirmado) {
                if (Sesion.refrescar()) {
                    confirmado = true
                    // Los dos minutos sin lecturas se cuentan desde aquí.
                    iniciadoEn = ahoraMs()
                    val fase = Sesion.flujo.value.faseDelTurno
                    if (fase != Fase.ACCESO && fase != Fase.FUERA_DE_TURNO) configurarGps(modoGps(fase), forzar = true)
                } else {
                    delay(15_000)
                }
            }
        }
    }

    /**
     * Revivido sin señal en plena carrera se lee igual, sin enviar: si no, los
     * metros a la recogida no salían y «Llegué» quedaba sin su sitio.
     */
    private fun puedeLeer() = confirmado || Sesion.flujo.value.fase == Fase.CARRERA

    /** Al volver la red (wifi o datos), se reenvía la cola sin esperar al socket. */
    fun volvioLaRed() {
        Diagnostico.evento("Volvió la red")
        escena.launch {
            Cola.vaciar()
            Sesion.refrescar()
        }
    }

    /**
     * El turno puede seguir vivo sin recibir ubicación: si el sistema lo
     * revive con la app cerrada, el permiso «mientras se usa la app» puede
     * dejar de entregar lecturas sin que nada falle. El socket sigue, el
     * conductor cree que está en turno y la oficina lo ve quieto. Si pasan dos
     * minutos sin una sola lectura (fuera de la pausa), se le avisa una vez.
     */
    private fun vigilarGps() {
        if (!activo || !confirmado || modoActual == ModoGps.PAUSA) return
        // El conductor abrió la app (eso quita el aviso) y la ubicación sigue
        // sin llegar: se le vuelve a avisar pasados otros dos minutos
        // (02/12/2026). Antes el aviso salía una sola vez por turno.
        if (avisoSinGps && Avisos.sinGpsQuitadoEn > avisadoSinGpsEn) avisoSinGps = false
        if (avisoSinGps) return
        val desde = maxOf(ultimaLecturaEn, iniciadoEn, Avisos.sinGpsQuitadoEn)
        val callado = ahoraMs() - desde
        if (callado < 0) {
            // Le corrigieron la hora hacia atrás: los dos minutos empiezan de nuevo.
            ultimaLecturaEn = ahoraMs()
            iniciadoEn = ultimaLecturaEn
            Avisos.sinGpsQuitadoEn = 0L
        }
        if (callado < SIN_GPS_MS) return
        avisoSinGps = true
        avisadoSinGpsEn = ahoraMs()
        Diagnostico.evento("Dos minutos sin lecturas de GPS con el turno abierto")
        plataforma.avisar(
            Avisos.SIN_GPS,
            "No llega tu ubicación",
            "La oficina no ve dónde estás. Abre SOGATAXI y revisa que el GPS esté encendido.",
        )
    }

    private fun leerReglas() = escena.launch {
        runCatching {
            val yo = Api.get("/v1/driver/rides/me") as? JsonObject
            yo?.objeto("rules")?.objeto("positionSeconds")?.let {
                cadenciaCarrera = it.entero("ride") ?: cadenciaCarrera
                cadenciaEspera = it.entero("idle") ?: cadenciaEspera
            }
            // La lectura del GPS en espera va al ritmo de la cadencia nueva.
            modoActual?.let { configurarGps(it, forzar = true) }
            Diagnostico.evento("Cadencia: $cadenciaEspera s en espera, $cadenciaCarrera s en carrera")
        }.onFailure { Diagnostico.evento("No se leyeron las reglas: ${it.message}") }
    }

    /** Una lectura del GPS. Siempre en el hilo principal. */
    fun lectura(punto: Lectura) {
        if (!activo) return
        // En pausa se lee cada 30 s a propósito, y la primera lectura tras
        // cambiar de modo llega cuando llega: ninguna de las dos es un
        // «hueco de GPS» que haya que anotar.
        val contarHueco = modoActual != ModoGps.PAUSA && lecturasEnModo > 0
        lecturasEnModo += 1
        ultimaLecturaEn = ahoraMs()
        if (avisoSinGps) {
            avisoSinGps = false
            plataforma.quitarAviso(Avisos.SIN_GPS)
        }
        Diagnostico.lectura(contarHueco)
        Posicion.poner(punto.lat, punto.lng)

        // Distancia a la recogida mientras va por el cliente: la pantalla
        // dice cuánto falta y si ya puede marcar "Llegué".
        val sesion = Sesion.flujo.value
        val carrera = sesion.carrera
        if (sesion.fase == Fase.CARRERA && sesion.estadoCarrera == EstadoCarrera.ASSIGNED &&
            carrera?.lat != null && carrera.lng != null
        ) {
            Sesion.acercarse(metrosEntre(punto.lat, punto.lng, carrera.lat, carrera.lng))
        }

        // Leída para la pantalla y las etapas; a la oficina, cuando confirme el turno.
        if (!confirmado) return

        val rideId = Sesion.carreraEnCurso
        val cadencia = when {
            rideId != null -> cadenciaCarrera * 1000L
            // En pausa basta una posición cada 30 s. Android ya lee a ese
            // ritmo; el iPhone lee más seguido y aquí se le pone el tope.
            modoActual == ModoGps.PAUSA -> PAUSA_MS
            else -> cadenciaEspera * 1000L
        }
        // Con holgura: la lectura llega al mismo ritmo que el envío, y una
        // que se adelante unos milisegundos no puede saltarse su turno
        // (el taxi se movería a saltos del doble en el mapa).
        // Una resta negativa es que al teléfono le corrigieron la hora hacia
        // atrás (24/12/2026): se envía ya, en vez de callar hasta alcanzarla.
        if (ahoraMs() - ultimoEnvio in 0 until cadencia - HOLGURA_ENVIO_MS) return
        ultimoEnvio = ahoraMs()

        val cuerpo = buildJsonObject {
            put(
                "point",
                buildJsonObject {
                    put("lat", punto.lat)
                    put("lng", punto.lng)
                },
            )
            punto.precisionM?.let { put("accuracyMeters", it.toInt().coerceIn(0, 5000)) }
            punto.velocidadMs?.takeIf { it in 0f..100f }?.let { put("speedMps", it.toDouble()) }
            punto.rumbo?.takeIf { it in 0f..360f }?.let { put("headingDegrees", it.toDouble()) }
            rideId?.let { put("rideId", it) }
        }
        escena.launch {
            // Una posición perdida no se reintenta: la siguiente llega en
            // segundos y vale más (igual que la PWA).
            runCatching { Api.post("/v1/driver/position", cuerpo) }
        }
    }

    private fun modoGps(fase: Fase) = when (fase) {
        Fase.CARRERA, Fase.RESUMEN -> ModoGps.CARRERA
        Fase.PAUSA -> ModoGps.PAUSA
        else -> ModoGps.ESPERA
    }

    /**
     *  - en carrera, alta precisión cada segundo: la distancia a la recogida
     *    y el «Llegué» necesitan el punto fino;
     *  - esperando, alta precisión pero al ritmo de la cadencia de envío:
     *    leer cada segundo para mandar cada dos no aporta;
     *  - en pausa no se le ofrece nada, así que basta una precisión media cada
     *    30 s para que la oficina lo vea en el mapa.
     */
    private fun configurarGps(modo: ModoGps, forzar: Boolean = false) {
        // Nunca después de detener: dejaría el GPS encendido sin turno.
        if (!activo || !puedeLeer()) return
        if (modo == modoActual && !forzar) return
        val intervaloMs = when (modo) {
            ModoGps.CARRERA -> 1_000L
            ModoGps.ESPERA -> (cadenciaEspera * 1000L).coerceAtLeast(1_000L)
            ModoGps.PAUSA -> PAUSA_MS
        }
        if (!anfitrion.gps.configurar(modo, intervaloMs)) {
            Diagnostico.evento("Sin permiso de ubicación: no se envía el GPS")
            return
        }
        modoActual = modo
        lecturasEnModo = 0
        Diagnostico.evento("GPS en modo ${modo.name.lowercase()} (cada ${intervaloMs / 1000} s)")
    }

    private fun conectarSocket() {
        val token = Prefs.token ?: return
        anfitrion.tiempoReal.conectar("${Prefs.apiBase}/rt", token, EVENTOS, this)
    }

    /* ------------------------------------------------- lo que llega del socket */

    /**
     * Reconexión propia del socket (03/12/2026). Si el servidor lo corta sin
     * `session:closed` (por ejemplo, falló la identificación durante un
     * despliegue y el gateway hizo `client.disconnect(true)`), socket.io no
     * vuelve a conectar solo y el turno seguía abierto sin recibir ofertas.
     * Si en unos segundos no reconectó por su cuenta, se pregunta a la API y,
     * con la sesión viva, se vuelve a conectar con espera creciente. Un 401
     * lo resuelve `refrescar` (pasa a ACCESO y el turno se detiene). Igual
     * que la PWA (`socket.ts`).
     */
    private var reconexion: Job? = null
    private var estable: Job? = null
    private var intentoDeReconexion = 0
    private var socketConectado = false

    private fun programarReconexion() {
        if (!activo || reconexion?.isActive == true) return
        reconexion = escena.launch {
            while (isActive && activo && !socketConectado) {
                val espera = ESPERAS_DE_RECONEXION[intentoDeReconexion.coerceAtMost(ESPERAS_DE_RECONEXION.lastIndex)]
                intentoDeReconexion += 1
                delay(espera)
                if (!activo || socketConectado) break
                // Contestó la API (también con 401) o no hubo red.
                val contesto = Sesion.refrescar()
                if (!activo || socketConectado) break
                if (contesto && Sesion.flujo.value.fase != Fase.ACCESO) {
                    Diagnostico.evento("El socket no volvió solo: se vuelve a conectar")
                    // `conectar` desconecta el anterior: nunca quedan dos sockets.
                    conectarSocket()
                }
            }
        }
    }

    private fun cancelarReconexion() {
        reconexion?.cancel()
        reconexion = null
    }

    override fun conectado() {
        Diagnostico.socket(true)
        // Al reconectar: lo que quedó en la cola y el estado real.
        escena.launch {
            socketConectado = true
            cancelarReconexion()
            // La espera vuelve a empezar solo si la conexión aguanta un rato:
            // si el servidor la corta enseguida, no se reintenta sin fin.
            estable?.cancel()
            estable = escena.launch {
                delay(60_000)
                intentoDeReconexion = 0
            }
            Sesion.enLinea(true)
            Cola.vaciar()
            Sesion.refrescar()
            // Lo que la oficina escribió mientras no había conexión.
            Mensajes.cargar()
        }
    }

    override fun desconectado() {
        Diagnostico.socket(false)
        escena.launch {
            socketConectado = false
            estable?.cancel()
            Sesion.enLinea(false)
            programarReconexion()
        }
    }

    override fun evento(nombre: String, json: String?) {
        val datos = json?.let { analizarJson(it) } as? JsonObject
        when (nombre) {
            // La oficina cambió algo de su carrera (la canceló, corrigió la
            // dirección, la reasignó): se pide el estado real.
            "ride:changed" -> escena.launch { Sesion.refrescar() }
            "ride:offer" -> {
                val oferta = datos?.let { runCatching { OfertaDeCarrera.deJson(it) }.getOrNull() } ?: return
                // Solo se le confirma a la API la oferta que de verdad quedó en
                // pantalla (03/12/2026), como la PWA: la que se descarta por
                // haber otra delante o por estar ya contestada no cuenta como
                // entregada, y así el panel puede volver a ofrecerla.
                escena.launch { if (Ofertas.mostrar(oferta)) Ofertas.confirmarRecibida(oferta) }
            }
            "ride:offer_revoked" -> {
                val rideId = datos?.texto("rideId") ?: return
                escena.launch {
                    // El servidor lo manda a todos justo porque esta misma
                    // carrera se está aceptando (03/12/2026): si es la propia,
                    // la retira la respuesta de «aceptar». Como la PWA.
                    if (Ofertas.aceptando.value == rideId) return@launch
                    val enPantalla = Ofertas.flujo.value?.rideId == rideId
                    Ofertas.retirar(rideId, "La oficina retiró la oferta")
                    // Qué pasó, como en la PWA (04/12/2026): «otro la tomó»
                    // solo si fue así; si no, la oficina la canceló o cambió.
                    if (enPantalla) {
                        Sesion.avisoBreve(
                            if (datos?.texto("motivo") == "tomada") "Otro conductor tomó la carrera."
                            else "La carrera ya no está disponible.",
                        )
                    }
                    // Como al rechazar o vencer, y como la PWA (03/12/2026):
                    // otra oferta viva que llegó mientras tanto se trae ahora.
                    if (enPantalla) Sesion.refrescarLuego()
                }
            }
            // Un aviso de su carrera (03/12/2026): cambió el medio de pago o se
            // la soltaron por un cambio. Sin FCM, es el único camino.
            "driver:aviso" -> {
                val rideId = datos?.texto("rideId")
                val texto = datos?.texto("texto")
                val titulo = datos?.texto("titulo") ?: "Tu carrera cambió"
                if (rideId != null && !texto.isNullOrBlank()) escena.launch {
                    Sesion.avisoDeCarrera(rideId, titulo, texto, soltada = datos?.booleano("soltada") == true)
                }
            }
            /*
             * Algo cambió en su turno de la cola (etapa 3): entró, salió,
             * quedó de segundo, no aceptó. Lo que no puede perderse (salió de
             * la cola, quedó suspendido) espera «Entendido»; lo demás es un
             * aviso de un vistazo. Con la app atrás va además como aviso del
             * sistema, que es lo único que ve.
             */
            "turno:changed" -> {
                val aviso = datos?.objeto("aviso")
                val titulo = aviso?.texto("titulo")
                val texto = aviso?.texto("texto")
                escena.launch {
                    Sesion.refrescar()
                    if (texto != null) {
                        val deUnVistazo = titulo in AVISOS_DE_UN_VISTAZO
                        if (deUnVistazo) Sesion.avisoBreve(texto) else Sesion.avisar(texto, titulo ?: "Tu turno")
                        if (!Mensajes.visible.value) plataforma.avisar(Avisos.TURNO, titulo ?: "Tu turno", texto)
                    }
                }
            }
            "shift:closed" -> {
                val motivo = datos?.texto("motivo").orEmpty()
                escena.launch {
                    Diagnostico.evento("Turno cerrado desde el servidor: $motivo")
                    // El motivo tal cual lo dice el servidor, como la PWA: no
                    // siempre fue la oficina (otro conductor tomó el carro,
                    // o se cerró solo por no enviar ubicación).
                    val texto = motivo.trim().ifEmpty { "La oficina cerró tu turno." }
                    Sesion.avisar(texto, if (Sesion.esSuspension(texto)) "Estás suspendido" else "Te cerraron el turno")
                    Sesion.refrescar()
                    detener()
                }
            }
            // Un mensaje de la oficina (02/12/2026). Si hay una oferta en
            // pantalla no la tapa ni suena: eso lo decide `Mensajes`.
            "message:new" -> datos?.let { escena.launch { Mensajes.alLlegar(it) } }
            "session:closed" -> {
                // El motivo del servidor, como la PWA («La oficina te generó
                // un código nuevo…»); el texto fijo solo si no vino ninguno.
                val motivo = datos?.texto("motivo")?.trim().orEmpty()
                escena.launch {
                    Diagnostico.evento("El servidor avisó que la sesión se cerró: se pregunta a la API")
                    // El servidor lo manda al revocar este celular
                    // (`cerrarSesionDe`) o en su revisión periódica de sockets
                    // cuando el token ya no resuelve. Solo se detiene el turno
                    // si la API lo confirma con un 401 (03/12/2026): ver
                    // `Sesion.sesionCerrada`.
                    val cerrada = Sesion.sesionCerrada(
                        motivo.ifEmpty { "Tu sesión se cerró: entraste en otro celular o la oficina la cerró." },
                    )
                    if (cerrada) {
                        detener()
                    } else if (activo) {
                        // `/me` contestó bien o no hubo red: la sesión sigue.
                        // El servidor cortó el socket y socket.io no se
                        // reconecta solo tras un corte del servidor; sin esto
                        // el turno seguía abierto sin recibir ofertas.
                        Diagnostico.evento("La sesión sigue: se vuelve a conectar el socket")
                        conectarSocket()
                    }
                }
            }
        }
    }

    /* ------------------------------------------------------------------ fin */

    /** Cierra el turno en el teléfono. Se puede llamar aunque no esté activo. */
    fun detener() {
        if (activo) Diagnostico.evento("Servicio de turno detenido")
        activo = false
        latido?.cancel()
        latido = null
        vigiaDeFase?.cancel()
        vigiaDeFase = null
        // Sin turno no se vuelve a conectar nada.
        cancelarReconexion()
        estable?.cancel()
        estable = null
        socketConectado = false
        anfitrion.gps.detener()
        modoActual = null
        // El aviso de «No llega tu ubicación» no sobrevive al turno
        // (02/12/2026): quedaba puesto con el turno ya cerrado.
        if (avisoSinGps) plataforma.quitarAviso(Avisos.SIN_GPS)
        avisoSinGps = false
        anfitrion.tiempoReal.desconectar()
        Diagnostico.turnoTerminado()
        anfitrion.alDetener()
    }

    /**
     * El sistema destruye lo que sostenía el turno. Si seguía activo es que
     * lo mató sin que el conductor cerrara: se le avisa. Devuelve si lo estaba.
     */
    fun destruir(): Boolean {
        val estaba = activo
        if (estaba) {
            Diagnostico.evento("El sistema detuvo el servicio")
            anfitrion.tiempoReal.desconectar()
            // Que la app sepa que ya no corre (si el proceso sigue vivo, al
            // volver a primer plano lo reinicia) y que el conductor lo sepa.
            activo = false
            Diagnostico.turnoTerminado()
            if (Prefs.token != null) Avisos.turnoInterrumpido()
        }
        // Siempre, pase lo que pase antes: el GPS no sobrevive al turno.
        runCatching { anfitrion.gps.detener() }
        runCatching { if (avisoSinGps) plataforma.quitarAviso(Avisos.SIN_GPS) }
        escena.cancel()
        return estaba
    }

    companion object {
        private const val HOLGURA_ENVIO_MS = 400L
        private const val SIN_GPS_MS = 120_000L
        private const val PAUSA_MS = 30_000L

        /** Espera antes de cada reintento del socket: 3, 5, 10 y, de ahí en adelante, 30 s. */
        private val ESPERAS_DE_RECONEXION = longArrayOf(3_000L, 5_000L, 10_000L, 30_000L)

        /** Los eventos del socket que le importan al conductor. */
        val EVENTOS = listOf("ride:changed", "ride:offer", "ride:offer_revoked", "shift:closed", "session:closed", "message:new", "driver:aviso", "turno:changed")

        /** Los avisos de turno que no piden «Entendido» (los títulos los pone `turnos.service.ts`). */
        val AVISOS_DE_UN_VISTAZO = setOf("Puesto 2", "Tu turno", "Saliste de tu barrio", "Vas a perder tu puesto")
    }
}
