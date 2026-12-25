package co.sogataxi.conductor

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.roundToInt

/**
 * La sesión del conductor: en qué pantalla está y con qué carrera.
 *
 * La verdad la tiene la API (`GET /v1/driver/rides/me`); aquí se refleja y se
 * guarda lo último que se supo, para abrir sin señal donde estaba. Las mismas
 * reglas que la PWA (`apps/driver/src/App.tsx` y `state/session.ts`).
 */
/** Así empieza el 401 de una sesión vencida: el mismo texto de la API (`AVISO_SESION_VENCIDA`). */
const val AVISO_SESION_VENCIDA = "Hace más de 15 días que no abres turno"

object Sesion {
    private val estado = MutableStateFlow(EstadoSesion())
    val flujo: StateFlow<EstadoSesion> = estado

    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val refrescando = Mutex()

    /** El aviso de cierre automático que ya se mostró, para no repetirlo (como la PWA). */
    private var cierreMostrado: String? = null

    /** El texto del último 401 que dio aviso, para no repetirlo en la pantalla de acceso. */
    private var avisoDeAccesoMostrado: String? = null

    /** Al abrir la app: lo último que se supo, si hay sesión. */
    fun iniciar() {
        if (Prefs.token == null) {
            estado.value = EstadoSesion(fase = Fase.ACCESO)
            return
        }
        val texto = Prefs.ultimoEstado
        /*
         * Con token y sin nada guardado se arranca en el acceso, como la PWA
         * (03/12/2026). Eso solo pasa tras un 401 (suspendido o desactivado:
         * al salir a la pantalla de acceso se borra lo guardado y el token se
         * conserva). Antes arrancaba en «Fuera de turno» y, sin señal, el
         * suspendido veía «Iniciar turno». Con señal, ON_RESUME pregunta a la
         * API y lo lleva a donde corresponda sin escribir nada.
         */
        if (texto == null) {
            estado.value = EstadoSesion(fase = Fase.ACCESO)
            return
        }
        val guardado = runCatching { EstadoSesion.deJson(analizarJson(texto) as JsonObject) }.getOrNull()
        estado.value = (guardado ?: EstadoSesion(fase = Fase.FUERA_DE_TURNO))
            .copy(enLinea = false, encoladas = Cola.etapasDelConductor())
    }

    private fun cambiar(transformar: (EstadoSesion) -> EstadoSesion) {
        estado.update(transformar)
        val nuevo = estado.value
        // Al salir a la pantalla de acceso no queda nada guardado: si no, al
        // reabrir sin señal volvía la carrera o el turno de un suspendido.
        Prefs.ultimoEstado = if (nuevo.fase != Fase.ACCESO) nuevo.aJson().toString() else null
    }

    fun avisar(texto: String?, titulo: String? = null) = cambiar { it.copy(aviso = texto, tituloDelAviso = titulo) }
    fun avisoBreve(texto: String?) = cambiar { it.copy(avisoBreve = texto) }

    /** El servidor dice «Estás suspendido…» (antes «Está suspendido…»): sirven los dos. */
    fun esSuspension(texto: String) =
        texto.startsWith("Estás suspendido") || texto.startsWith("Está suspendido") || texto.startsWith("Quedaste suspendido")

    /**
     * Al cumplirse la sanción automática, el servidor lo vuelve a poner
     * disponible en menos de un minuto (03/12/2026), y la oficina puede
     * levantarla antes. Mientras dure se pregunta cada minuto, para que la
     * pantalla pase sola de «Suspendido» a «Esperando carrera» sin que el
     * conductor toque nada. Igual que la PWA.
     */
    private var esperaDeSancion: Job? = null
    private var sancionEsperada: Long? = null
    private fun esperarFinDeSancion(hasta: Long?) {
        if (hasta == sancionEsperada) return
        sancionEsperada = hasta
        esperaDeSancion?.cancel()
        esperaDeSancion = hasta?.let {
            escena.launch {
                while (isActive && estado.value.suspendidoHasta != null) {
                    delay(60_000)
                    refrescar()
                }
            }
        }
    }
    fun encoladas(n: Int) = cambiar { it.copy(encoladas = n) }
    fun enLinea(si: Boolean) = cambiar { it.copy(enLinea = si) }

    /** De diez en diez metros: pintar la pantalla por un metro no le dice nada al conductor. */
    fun acercarse(metros: Float) {
        val redondo = (metros.coerceAtLeast(0f) / 10f).roundToInt() * 10
        if (redondo != estado.value.metrosALaRecogida) cambiar { it.copy(metrosALaRecogida = redondo) }
    }

    /** La carrera en curso, para adjuntar su id a cada posición. */
    val carreraEnCurso: String?
        get() = estado.value.takeIf { it.fase == Fase.CARRERA }?.carrera?.rideId

    fun refrescarLuego() {
        escena.launch { refrescar() }
    }

    /**
     * La carrera que «Aceptar» dio por suya sin que `refrescar` contestara
     * todavía (03/12/2026). Mientras no conteste, se le vuelve a preguntar.
     */
    private var carreraPorConfirmar: String? = null

    /**
     * La última carrera que se finalizó desde este teléfono y cuándo salió
     * «Finalizar» de la cola (03/12/2026), como `finalizadaAqui` en la PWA. Un
     * `/me` que se pidió antes y contesta después todavía la trae en curso: sin
     * esto la pantalla volvía del resumen a la carrera.
     */
    private var finalizada: Pair<String, Long>? = null

    /** El último aviso de carrera que llegó por el socket (03/12/2026), como la PWA. */
    private var avisoDeCarrera: Pair<String, Long>? = null

    fun avisoDeCarrera(rideId: String, titulo: String, texto: String, soltada: Boolean) {
        // Solo el de «ya no tienes la carrera» calla el genérico, como la PWA.
        if (soltada) avisoDeCarrera = rideId to ahoraMs()
        avisoBreve(texto)
        // También en la barra del teléfono, como el push de la PWA: casi
        // siempre va con el mapa delante o la pantalla apagada, y el aviso
        // breve se borra a los pocos segundos.
        plataforma.avisar(Avisos.CARRERA, titulo, texto)
    }

    private fun yaAvisada(rideId: String): Boolean =
        avisoDeCarrera?.let { (id, en) -> id == rideId && ahoraMs() - en < 60_000 } == true

    fun finalizadaAqui(rideId: String) {
        finalizada = rideId to ahoraMs()
    }

    private fun finalizadaHacePoco(rideId: String): Boolean =
        finalizada?.let { (id, en) -> id == rideId && ahoraMs() - en < 2 * 60_000 } == true

    /**
     * «Aceptar» respondió bien pero `/me` no contestó (03/12/2026): la carrera
     * es suya según el servidor. Antes el conductor se quedaba en «Esperando
     * carrera» con una carrera asignada. Pasa a la carrera con lo que traía la
     * oferta, como la PWA con `offer_accepted`, y se reintenta `refrescar`
     * hasta que conteste para traer el cliente y el punto.
     */
    fun carreraAceptada(oferta: OfertaDeCarrera) {
        val actual = estado.value
        if (actual.fase == Fase.CARRERA && actual.carrera?.rideId == oferta.rideId) return
        carreraPorConfirmar = oferta.rideId
        cambiar {
            it.copy(
                fase = Fase.CARRERA,
                estadoCarrera = EstadoCarrera.ASSIGNED,
                carrera = Carrera(
                    rideId = oferta.rideId,
                    codigo = oferta.codigo,
                    recogida = oferta.recogida,
                    referencia = oferta.referencia,
                    pagoElectronico = oferta.pagoElectronico,
                    medioPago = oferta.medioPago,
                    servicio = oferta.servicio,
                    pasajeros = oferta.pasajeros,
                    notas = oferta.notas,
                ),
                metrosALaRecogida = null,
            )
        }
        escena.launch {
            while (isActive && carreraPorConfirmar == oferta.rideId && Prefs.token != null) {
                delay(15_000)
                refrescar()
            }
        }
    }

    /**
     * Recupera el estado de la API. Sin señal se queda con lo que tenía: la
     * pantalla no puede quedarse en blanco porque no hay cobertura.
     *
     * Devuelve si la API contestó (también con un 401); falso sin señal.
     */
    suspend fun refrescar(): Boolean = refrescando.withLock {
        // Tres intentos bastan: cada uno solo sobra si el conductor tocó algo
        // justo mientras contestaba.
        repeat(3) { preguntar()?.let { return@withLock it } }
        true
    }

    /**
     * Cuántas cosas cambió el conductor desde aquí (24/12/2026): pausar,
     * ocuparse, cerrar el turno, una etapa. Un `/me` que salió antes y contesta
     * después trae el estado viejo: la pantalla volvía de «En pausa» a
     * «Esperando carrera» y se quedaba así hasta la próxima consulta.
     */
    private var cambiosDeAqui = 0L

    fun cambioDesdeAqui() {
        cambiosDeAqui++
    }

    /** Un `/me`. Nulo si mientras contestaba cambió algo aquí: hay que volver a preguntar. */
    private suspend fun preguntar(): Boolean? {
        val token = Prefs.token ?: return false
        val cambiosAntes = cambiosDeAqui
        fun yaEsVieja() = cambiosDeAqui != cambiosAntes || Prefs.token != token
        // La oferta que ya estaba en pantalla antes de preguntar: solo esa
        // puede retirarse con lo que conteste `/me` (ver más abajo).
        val ofertaAntes = Ofertas.flujo.value?.rideId
        val serieAntes = Ofertas.serie
        val yo = try {
            // `as?`: un 200 con el cuerpo vacío o que no es JSON (un proxy a
            // medio desplegar) se trata como sin señal, no tumba la app.
            Api.get("/v1/driver/rides/me") as? JsonObject ?: run {
                enLinea(false)
                return false
            }
        } catch (e: ApiError) {
            if (yaEsVieja()) return null
            if (e.status == 401) {
                carreraPorConfirmar = null
                /*
                 * El token NO se borra (igual que la PWA): un 401 casi siempre
                 * es una suspensión de la oficina, y el token vuelve a servir
                 * cuando lo habiliten. Si revocaron el celular, el servidor
                 * no lo acepta nunca más y se ve esta misma pantalla.
                 */
                // Suspendido: el servidor dice hasta cuándo, y eso es lo que importa.
                // Y si la sesión venció por quince días sin turno, también lo dice.
                val mensaje = e.message.orEmpty()
                // Ya en la pantalla de acceso (03/12/2026): cada ON_RESUME pregunta
                // `/me` y daba otro 401; el aviso salía otra vez igual. Se compara
                // el texto del 401, no el del aviso, que `sesionCerrada` cambia.
                val repetido = estado.value.fase == Fase.ACCESO && avisoDeAccesoMostrado == mensaje
                avisoDeAccesoMostrado = mensaje
                cambiar { antes ->
                    // Las etapas suyas que siguen guardadas no desaparecen del
                    // letrero (03/12/2026): el token se conserva y salen al volver.
                    val etapas = Cola.etapasDelConductor()
                    val nuevo = when {
                        esSuspension(mensaje) -> EstadoSesion(fase = Fase.ACCESO, aviso = mensaje, tituloDelAviso = "Estás suspendido")
                        mensaje.startsWith(AVISO_SESION_VENCIDA) ->
                            EstadoSesion(fase = Fase.ACCESO, aviso = mensaje, tituloDelAviso = "Tu sesión venció")
                        else -> EstadoSesion(
                            fase = Fase.ACCESO,
                            tituloDelAviso = "Tu sesión no está activa",
                            aviso = "Puede que hayas entrado en otro celular, o que la oficina pausara tu acceso. Entra de nuevo o llama a la oficina.",
                        )
                    }.copy(encoladas = etapas)
                    // Repetido: se queda el aviso que había (o ninguno, si ya dio «Entendido»).
                    if (repetido) nuevo.copy(aviso = antes.aviso, tituloDelAviso = antes.tituloDelAviso) else nuevo
                }
                esperarFinDeSancion(null)
                // Los mensajes —también los que no se enviaron— no se quedan
                // al pasar al acceso (03/12/2026), como en la PWA.
                Mensajes.olvidar()
                return true
            }
            enLinea(false)
            return false
        }
        if (yaEsVieja()) return null
        // La API contestó: lo que diga manda sobre la carrera provisional de «Aceptar».
        carreraPorConfirmar = null

        val reglas = yo.objeto("rules")
        val turno = yo.objeto("shift")
        val totales = yo.objeto("totals")
        val activa = yo.objeto("activeRide")
        val pendiente = yo.objeto("pendingOffer")
        // Su turno en la cola (etapa 3). Una oficina sin turnos no lo manda.
        Turnos.desdeLaSesion(yo.objeto("turno"))
        Campana.desdeLaSesion(yo.booleano("campana"))
        val documentos = (yo["avisos"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.mapNotNull { d ->
            d.texto("texto")?.let {
                AvisoDeDocumento(
                    texto = it,
                    vencido = d.booleano("vencido"),
                    bloquea = d.booleano("bloquea"),
                    id = d.texto("id").orEmpty(),
                    visto = d.booleano("visto"),
                    dias = d.entero("dias") ?: 0,
                    placa = d.texto("placa"),
                )
            }
        }
        val excepciones = (yo["excepciones"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.mapNotNull { e ->
            e.texto("hasta")?.let { ExcepcionDeDocumentos(e.texto("de") == "vehiculo", e.texto("placa"), it) }
        }
        val turnoDesde = instanteMs(turno?.texto("startedAt"))
        val suspendidoHasta = instanteMs(yo.texto("suspendidoHasta"))
        // El turno se le cerró solo con la aplicación cerrada: se le dice por
        // qué al volver, una vez, en vez de un «Fuera de turno» mudo.
        val cierre = yo.texto("turnoCerrado")?.takeIf { turno == null && it.isNotBlank() && it != cierreMostrado }
        if (turno != null) cierreMostrado = null
        if (cierre != null) cierreMostrado = cierre
        turno?.texto("plate")?.let { Prefs.placa = it }
        yo.objeto("driver")?.let { conductor ->
            conductor.texto("name")?.let { Prefs.conductor = it }
            conductor.texto("code")?.let { nuevo ->
                // La oficina le cambió el código (13/12/2026): lo guardado sin
                // enviar pasa al código nuevo; si no, quedaba huérfano para siempre.
                val viejo = Prefs.codigo
                if (viejo != null && viejo != nuevo) {
                    Cola.cambiarDueno(viejo, nuevo)
                    Campana.cambiarDueno(viejo, nuevo)
                    plataforma.cambiarDuenoDelAviso(viejo, nuevo)
                }
                Prefs.codigo = nuevo
            }
        }

        val fase = when {
            activa != null -> Fase.CARRERA
            turno != null -> when {
                turno.texto("ocupadoDesde") != null -> Fase.OCUPADO
                turno.booleano("paused") -> Fase.PAUSA
                else -> Fase.DISPONIBLE
            }
            else -> Fase.FUERA_DE_TURNO
        }

        esperarFinDeSancion(suspendidoHasta)
        cambiar { antes ->
            val base = antes.copy(
                turnoDesde = turnoDesde,
                ocupadoDesde = instanteMs(turno?.texto("ocupadoDesde")),
                placa = turno?.texto("plate") ?: antes.placa,
                carrerasHoy = totales?.entero("rides") ?: antes.carrerasHoy,
                minutosMinimos = reglas?.entero("minRideMinutes") ?: antes.minutosMinimos,
                radioLlegada = reglas?.entero("arrivalRadiusMeters") ?: antes.radioLlegada,
                minutosSinUbicacion = reglas?.entero("posicionMaximaMin") ?: antes.minutosSinUbicacion,
                enLinea = true,
                documentos = documentos,
                excepciones = excepciones,
                // Un aviso de "sin sesión" ya no aplica si la API contestó.
                aviso = cierre ?: antes.aviso?.takeUnless { antes.fase == Fase.ACCESO },
                tituloDelAviso = if (cierre != null) "Tu turno se cerró" else antes.tituloDelAviso?.takeUnless { antes.fase == Fase.ACCESO },
                suspendidoHasta = suspendidoHasta,
            )
            /*
             * El resumen lo cierra el conductor, no el servidor: al finalizar
             * llega un `ride:changed` que dispara esta recuperación, y sin esta
             * guarda el resumen se borraría en el instante en que aparece.
             */
            if (antes.fase == Fase.RESUMEN && fase != Fase.CARRERA) return@cambiar base
            /*
             * Con etapas de esta carrera todavía en la cola, la API va por
             * detrás del teléfono: sin esta guarda la pantalla volvía de «En el
             * lugar» a «Llegué» (o la carrera ya finalizada reaparecía), el
             * conductor repetía la etapa y la oficina rechazaba el duplicado.
             */
            val idActiva = activa?.texto("id")
            if (idActiva != null &&
                (Cola.pendientes().any { it.ruta.startsWith("/v1/driver/rides/$idActiva/") } || finalizadaHacePoco(idActiva))
            ) {
                return@cambiar base.copy(fase = antes.fase, carrera = antes.carrera, estadoCarrera = antes.estadoCarrera)
            }
            if (activa != null) {
                val carrera = Carrera.deJson(activa)
                val estadoCarrera = runCatching { EstadoCarrera.valueOf(activa.texto("status")!!) }
                    .getOrDefault(EstadoCarrera.ASSIGNED)
                base.copy(
                    fase = Fase.CARRERA,
                    carrera = carrera.copy(
                        // La hora de subida del teléfono vale hasta que la API diga la suya.
                        abordoDesde = carrera.abordoDesde ?: antes.carrera?.takeIf { it.rideId == carrera.rideId }?.abordoDesde,
                    ),
                    estadoCarrera = estadoCarrera,
                    metrosALaRecogida = base.metrosALaRecogida.takeIf { antes.carrera?.rideId == carrera.rideId },
                )
            } else {
                /*
                 * La carrera se fue sin que él la cerrara (03/12/2026): la
                 * canceló el cliente, la oficina o se le soltó por un cambio
                 * de dirección o de pago. En Android no llega el aviso del
                 * navegador que sí ve la PWA: sin esto, desaparecía muda.
                 */
                // Con etapas suyas todavía en la cola, o recién finalizada desde
                // aquí, la API va por detrás del teléfono: no se avisa, igual
                // que en la PWA.
                val perdida = antes.carrera?.takeIf { c ->
                    antes.fase == Fase.CARRERA &&
                        Cola.pendientes().none { it.ruta.startsWith("/v1/driver/rides/${c.rideId}/") } &&
                        !finalizadaHacePoco(c.rideId) &&
                        !yaAvisada(c.rideId)
                }
                base.copy(
                    fase = fase,
                    carrera = null,
                    metrosALaRecogida = null,
                    avisoBreve = perdida?.let { "La carrera ${it.codigo} ya no está a tu nombre. Si tienes dudas, llama a la oficina." }
                        ?: base.avisoBreve,
                )
            }
        }

        if (estado.value.carrera == null) plataforma.quitarAviso(Avisos.CAMBIO_DE_DIRECCION)
        anunciarCambio(estado.value.carrera)

        /*
         * La oferta en pantalla ya no está viva en la oficina (03/12/2026): el
         * `ride:offer_revoked` se perdió con el socket caído y la alarma seguía
         * sonando. Se retira solo si `/me` no trae ninguna oferta pendiente
         * (con otra distinta no se sabe: la API devuelve solo la última), no
         * es la de prueba, no se está aceptando y ya estaba en pantalla antes
         * de preguntar; una que llegó durante la consulta no la conoce esta
         * respuesta. Igual que la PWA, que en ese caso vuelve a la espera.
         */
        val enPantalla = Ofertas.flujo.value
        if (enPantalla != null && pendiente == null && !enPantalla.prueba &&
            Ofertas.aceptando.value != enPantalla.rideId &&
            enPantalla.rideId == ofertaAntes && Ofertas.serie == serieAntes
        ) {
            Ofertas.retirar(enPantalla.rideId, "La oferta ya no está viva en la oficina")
        }

        // Una oferta viva que el conductor no vio porque estaba sin cobertura.
        // Si ya venció en el reloj del teléfono, o le queda menos de un
        // segundo, no se vuelve a poner (03/12/2026), con el mismo margen de
        // la PWA: al vencer se recupera la sesión, y el servidor puede tardar
        // un segundo en retirarla; sin esto volvía la misma oferta en cero.
        val venceEn = Reloj.venceEn(
            instanteMs(pendiente?.texto("expiresAt")), pendiente?.largo("restanMs"), siNoSeSabe = 30_000,
        )
        if (activa == null && pendiente != null && Ofertas.flujo.value == null && venceEn > ahoraMs() + 1_000) {
            val carrera = pendiente.objeto("ride")
            val rideId = carrera?.texto("id")
            if (carrera != null && rideId != null) {
                Ofertas.mostrar(
                    OfertaDeCarrera(
                        rideId = rideId,
                        // La misma clave que la que llega por el socket: sin el
                        // id, una oferta ya contestada volvía a sonar.
                        offerId = pendiente.texto("offerId"),
                        codigo = carrera.texto("code").orEmpty(),
                        recogida = carrera.texto("pickupText").orEmpty(),
                        referencia = carrera.texto("pickupReference"),
                        pagoElectronico = carrera.booleano("pagoElectronico"),
                        medioPago = carrera.texto("medioPago"),
                        servicio = carrera.texto("servicio"),
                        pasajeros = carrera.entero("passengers") ?: 1,
                        distanciaKm = pendiente.doble("distanceKm") ?: 0.0,
                        etaMin = pendiente.entero("etaMinutes") ?: 0,
                        venceEn = venceEn,
                        urgente = (carrera.entero("intentoDespacho") ?: 1) >= 2,
                        // La ronda actual es la de la carrera; la de la oferta es en la que se creó.
                        ronda = (carrera.entero("wave") ?: pendiente.entero("wave") ?: 1).coerceIn(1, 4),
                        notas = carrera.texto("notes"),
                    ).conLoDeTurnos(pendiente),
                )
            }
        }
        return true
    }

    /* --------------------------------------------- cambio de dirección */

    private const val CLAVE_CAMBIOS_LEIDOS = "cambiosLeidos"
    private var cambioAnunciado: String? = null

    private fun cambiosLeidos(): List<String> =
        plataforma.leer(CLAVE_CAMBIOS_LEIDOS)?.split(',')?.filter { it.isNotBlank() } ?: emptyList()

    /** El cambio que todavía no cerró con «Entendido»; nulo si no hay. */
    fun cambioPendiente(carrera: Carrera?): CambioDireccion? =
        carrera?.cambio?.takeIf { it.id !in cambiosLeidos() }

    /**
     * Un cambio nuevo de la dirección suena y vibra una sola vez, con el aviso
     * del sistema (canal de avisos, prioridad alta): así lo nota aunque vaya
     * manejando con la pantalla apagada. El letrero de la pantalla sigue hasta
     * que toque «Entendido».
     */
    private fun anunciarCambio(carrera: Carrera?) {
        val cambio = cambioPendiente(carrera) ?: return
        if (cambio.id == cambioAnunciado) return
        cambioAnunciado = cambio.id
        if (cambio.esDireccion) {
            plataforma.avisar(Avisos.CAMBIO_DE_DIRECCION, "El cliente cambió la dirección", carrera!!.recogida)
        } else {
            plataforma.avisar(Avisos.CAMBIO_DE_DIRECCION, "Nueva indicación del cliente", cambio.nuevo)
        }
    }

    /** El conductor tocó «Entendido»: no vuelve a salir, ni al reabrir la app. */
    fun cambioLeido(id: String) {
        plataforma.guardar(CLAVE_CAMBIOS_LEIDOS, (cambiosLeidos() + id).takeLast(30).joinToString(","))
        plataforma.quitarAviso(Avisos.CAMBIO_DE_DIRECCION)
        cambiar { it.copy() }
    }

    /* ------------------------------------------------------------ acciones */

    /**
     * El conductor cerró un recordatorio con la X (29/11/2026): se quita de
     * la pantalla y se le avisa a la oficina que lo leyó. Sin señal vuelve a
     * salir la próxima vez; no se pierde nada.
     */
    fun avisoLeido(id: String) {
        if (id.isEmpty()) return
        cambiar { it.copy(documentos = it.documentos.map { d -> if (d.id == id) d.copy(visto = true) else d }) }
        // En la escena de la sesión y no en la de la pantalla: si llega una
        // oferta y la pantalla cambia, el aviso a la oficina no se corta.
        escena.launch { runCatching { Api.post("/v1/driver/rides/avisos/$id/visto") } }
    }

    /** `codigo` es la cédula (o el código de conductor de quien no la tiene cargada); `pin`, el código de acceso. */
    suspend fun entrar(codigo: String, pin: String, dispositivo: String): String? = try {
        val cuerpo = buildJsonObject {
            put("code", codigo)
            put("pin", pin)
            put("device", dispositivo.take(120))
            put("install", Prefs.installId)
            // Con esto la oficina sabe cuántos tienen la versión nueva.
            plataforma.versionDeLaApp?.let { put("appVersion", it) }
        }
        val respuesta = Api.post("/v1/auth/driver", cuerpo) as JsonObject
        Prefs.token = respuesta.texto("token") ?: error("La oficina no devolvió la sesión")
        // Lo que se escribe ahora es la cédula: el código de conductor lo dice la oficina.
        Prefs.codigo = respuesta.objeto("driver")?.texto("code") ?: codigo
        Prefs.conductor = respuesta.objeto("driver")?.texto("name").orEmpty()
        // Con las etapas que el mismo conductor dejó guardadas (03/12/2026):
        // antes el letrero quedaba en cero aunque siguieran en la cola.
        cambiar { EstadoSesion(fase = Fase.FUERA_DE_TURNO, placa = Prefs.placa, encoladas = Cola.etapasDelConductor()) }
        /*
         * En la escena de la sesión, no en la de la pantalla (29/11/2026): el
         * cambio de arriba saca de pantalla el formulario de acceso, y eso
         * cancelaba esta consulta a medias. Recién entrado no se veían el
         * turno abierto, los documentos ni las carreras del día.
         */
        escena.launch { refrescar() }
        null
    } catch (e: ApiError) {
        // Los mismos textos que la PWA (`login` en `App.tsx`).
        when {
            // Con el código correcto la API dice hasta cuándo.
            e.codigo == "DRIVER_SUSPENDED" -> e.message
            e.status == 429 -> "Demasiados intentos. Espera unos minutos y vuelve a probar."
            e.porElReloj -> e.message
            // Sin red o el servidor reiniciándose: no es culpa de la cédula ni del código.
            e.pasajero -> Api.SERVIDOR_NO_RESPONDE
            // Solo el 401 habla de la cédula y el código, con el texto de la API.
            e.status == 401 -> e.message
            else -> null
        } ?: NO_SE_PUDO_ENTRAR
    } catch (e: Exception) {
        NO_SE_PUDO_ENTRAR
    }

    private const val NO_SE_PUDO_ENTRAR = "No se pudo entrar. Vuelve a intentar o llama a la oficina."

    /** Abrir turno va directo: sin señal se le dice y lo intenta de nuevo. */
    suspend fun abrirTurno(placa: String): String? = try {
        Api.post("/v1/driver/shift/open", buildJsonObject { put("plate", placa) })
        cambioDesdeAqui()
        Prefs.placa = placa
        // El turno ya está abierto en la oficina: la fase se adelanta aquí
        // para que, si `refrescar` falla por señal, un ON_RESUME con la fase
        // vieja no detenga el servicio recién iniciado. `turnoIniciado` lo
        // marca el propio motor cuando el servicio arranca de verdad.
        cambiar { it.copy(fase = Fase.DISPONIBLE, placa = placa) }
        // Aparte de la pantalla: el cambio de fase la desmonta y cancelaba la consulta.
        escena.launch { refrescar() }
        null
    } catch (e: Exception) {
        alFallarElTurno(e)
    }

    /**
     * Abrir, cerrar, pausar o reanudar falló (02/12/2026). Si la petición
     * llegó y se perdió la respuesta, el servidor ya cambió el turno: se le
     * pregunta, para que la pantalla no se quede en «Fuera de turno» con el
     * turno abierto en la oficina. La PWA hace lo mismo (`restore`).
     */
    private fun alFallarElTurno(e: Exception): String? {
        refrescarLuego()
        return e.message
    }

    suspend fun cerrarTurno(): String? = try {
        Api.post("/v1/driver/shift/close")
        cambioDesdeAqui()
        cambiar { it.copy(fase = Fase.FUERA_DE_TURNO, turnoDesde = null, carrera = null) }
        null
    } catch (e: Exception) {
        alFallarElTurno(e)
    }

    suspend fun pausar(): String? = try {
        Api.post("/v1/driver/shift/pause")
        cambioDesdeAqui()
        cambiar { it.copy(fase = Fase.PAUSA) }
        null
    } catch (e: Exception) {
        alFallarElTurno(e)
    }

    /** «Ocupado» (15/12/2026): lleva un pasajero por su cuenta. Se sale con `reanudar`. */
    suspend fun ocupado(): String? = try {
        Api.post("/v1/driver/shift/ocupado")
        cambioDesdeAqui()
        cambiar { it.copy(fase = Fase.OCUPADO, ocupadoDesde = ahoraMs()) }
        null
    } catch (e: Exception) {
        alFallarElTurno(e)
    }

    suspend fun reanudar(): String? = try {
        Api.post("/v1/driver/shift/resume")
        cambioDesdeAqui()
        cambiar { it.copy(fase = Fase.DISPONIBLE) }
        null
    } catch (e: Exception) {
        alFallarElTurno(e)
    }

    private fun dondeEstoy(): JsonObject? = Posicion.reciente()?.let { (lat, lng) ->
        buildJsonObject {
            put("lat", lat)
            put("lng", lng)
        }
    }

    /** Una etapa de la carrera: la pantalla avanza ya y la acción va por la cola. */
    fun etapa(cual: Etapa) {
        val actual = estado.value
        val carrera = actual.carrera ?: return
        cambioDesdeAqui()
        val cuerpo = buildJsonObject { si("at", dondeEstoy()) }
        Cola.encolar("/v1/driver/rides/${carrera.rideId}/${cual.ruta}", cuerpo, cual.nombre)
        Diagnostico.evento("Etapa: ${cual.nombre}${if (actual.enLinea) "" else " (guardada sin señal)"}")
        cambiar {
            when (cual) {
                Etapa.LLEGUE -> it.copy(estadoCarrera = EstadoCarrera.DRIVER_ARRIVED)
                Etapa.A_BORDO -> it.copy(
                    estadoCarrera = EstadoCarrera.IN_PROGRESS,
                    carrera = carrera.copy(abordoDesde = carrera.abordoDesde ?: ahoraMs()),
                )
                Etapa.FINALIZAR -> it.copy(fase = Fase.RESUMEN, carrerasHoy = it.carrerasHoy + 1)
            }
        }
        escena.launch { Cola.vaciar() }
    }

    /** Del resumen a esperar la siguiente. */
    fun volverADisponible() {
        // Si la oficina cerró el turno mientras veía el resumen, no hay turno
        // al que volver (24/12/2026): antes arrancaba el GPS por un momento.
        cambiar {
            it.copy(
                fase = if (it.turnoDesde == null) Fase.FUERA_DE_TURNO else Fase.DISPONIBLE,
                carrera = null, estadoCarrera = EstadoCarrera.ASSIGNED,
            )
        }
        refrescarLuego()
    }

    /** Cancelar por causa mayor: directo, con motivo de la lista. */
    suspend fun cancelar(motivo: String, detalle: String?): String? {
        val carrera = estado.value.carrera ?: return "No hay carrera"
        /*
         * Cancelar va directo, pero nunca delante de las etapas de esta
         * carrera que siguen en la cola (03/12/2026). Si «Llegué» quedó
         * guardado sin señal y cancelar se adelantaba, la API veía la carrera
         * sin llegada: «el cliente no aparece» se rechazaba, y el «Llegué»
         * que salía después chocaba con una carrera ya cancelada.
         */
        Cola.vaciar()
        val delConductor = { a: Cola.Accion -> a.dueno == null || a.dueno == Prefs.codigo }
        if (Cola.pendientes().any { delConductor(it) && it.ruta.startsWith("/v1/driver/rides/${carrera.rideId}/") }) {
            return "Hay etapas de esta carrera guardadas sin enviar. Espera a tener señal y vuelve a intentarlo."
        }
        return try {
            val cuerpo = buildJsonObject {
                put("motivo", motivo)
                si("detalle", detalle?.takeIf { it.isNotBlank() }?.trim())
                si("at", dondeEstoy())
            }
            val respuesta = Api.post("/v1/driver/rides/${carrera.rideId}/cancel", cuerpo, idempotencia = Api.nuevaClave())
            cambioDesdeAqui()
            Diagnostico.evento("Canceló la carrera ${carrera.codigo}")
            /*
             * Sancionado (03/12/2026): el turno sigue abierto, en pausa. Al
             * cumplirse la sanción el servidor lo vuelve a poner disponible
             * solo; aquí se espera y se pregunta.
             */
            val sancion = (respuesta as? JsonObject)?.objeto("sancion")
            if (sancion != null) {
                val minutos = sancion.entero("minutos") ?: 30
                val hasta = instanteMs(sancion.texto("hasta")) ?: (ahoraMs() + minutos * 60_000L)
                Diagnostico.evento("Suspendido $minutos min por cancelar")
                cambiar {
                    it.copy(
                        fase = Fase.PAUSA,
                        carrera = null,
                        estadoCarrera = EstadoCarrera.ASSIGNED,
                        suspendidoHasta = hasta,
                        tituloDelAviso = "Estás suspendido",
                        aviso = "Quedaste suspendido $minutos ${if (minutos == 1) "minuto" else "minutos"} por cancelar la carrera ${carrera.codigo} que ya habías aceptado. " +
                            "A las ${horaDelMensaje(hasta)} vuelves a recibir carreras solo.",
                    )
                }
                esperarFinDeSancion(hasta)
                // Con el cambio de fase se desmonta la pantalla de la carrera y
                // se cancelaba esta consulta: corre en la escena de la sesión.
                refrescarLuego()
                return null
            }
            cambiar { it.copy(fase = Fase.DISPONIBLE, carrera = null, estadoCarrera = EstadoCarrera.ASSIGNED) }
            // Qué pasó con la carrera, como en la PWA (03/12/2026).
            avisoBreve(
                if (motivo == "cliente_no_aparece") "Cancelaste la carrera ${carrera.codigo}. La oficina ya tiene el motivo."
                else "Soltaste la carrera ${carrera.codigo}. Al cliente ya le estamos buscando otro taxi.",
            )
            refrescarLuego()
            null
        } catch (e: Exception) {
            e.message
        }
    }

    /** Cambiar de carro: directo, cierra el turno del de antes y abre el nuevo. */
    suspend fun cambiarCarro(placa: String): String? = try {
        val turno = Api.post("/v1/driver/shift/switch", buildJsonObject { put("plate", placa) }) as? JsonObject
        Prefs.placa = turno?.texto("plate") ?: placa
        // La placa nueva va al estado ya (03/12/2026), aunque `refrescar` se
        // quede sin señal: de ahí la toma la notificación fija del turno.
        cambiar { it.copy(placa = Prefs.placa) }
        refrescar()
        avisoBreve("Listo: ahora vas en el ${Prefs.placa}.")
        null
    } catch (e: Exception) {
        e.message
    }

    /**
     * Cambiar de conductor: no se puede con etapas sin enviar, porque
     * quedarían a nombre de quien sale.
     */
    suspend fun salir(): String? =
        // Corre en la escena de la sesión (13/12/2026): desde el Menú, cerrar el
        // turno desmonta la pantalla y cancelaba el cierre de sesión a medias.
        escena.async { salirYa() }.await()

    private suspend fun salirYa(): String? {
        Cola.vaciar()
        // Solo las etapas frenan el cambio (03/12/2026), como en la PWA: los
        // mensajes que el que sale no pudo enviar se borran más abajo.
        if (Cola.hayEtapasDelConductor()) return "Hay etapas guardadas sin enviar. Espera a tener señal y vuelve a intentarlo."
        try {
            Api.post("/v1/driver/logout")
        } catch (e: ApiError) {
            if (e.sinSenal) return "Sin señal: no se pudo cerrar la sesión."
            if (e.status != 401) return e.message
        }
        // Lo que quedó del que sale no se le envía al que entra (como `clearQueueOf` en la PWA).
        Prefs.codigo?.let { Cola.olvidarDe(it) }
        Prefs.salir()
        Mensajes.olvidar()
        Turnos.olvidar()
        Campana.olvidar()
        // Lo del que sale no se queda para el que entra (24/12/2026): dónde
        // estaba y los avisos con la dirección de su última carrera.
        Posicion.olvidar()
        Avisos.quitar()
        plataforma.quitarAviso(Avisos.CAMBIO_DE_DIRECCION)
        cambiar { EstadoSesion(fase = Fase.ACCESO) }
        return null
    }

    /**
     * El socket dice que la sesión se cerró (`session:closed`).
     *
     * La credencial NO se borra aquí (03/12/2026), igual que la PWA. El
     * servidor manda este aviso en dos casos (`realtime.gateway.ts`): al
     * revocar este celular (`cerrarSesionDe`: código nuevo, la oficina cerró
     * la sesión del celular, baja de la cuenta o entró en otro celular) y en
     * la revisión periódica de sockets, cada cinco minutos, cuando el token
     * ya no resuelve. Eso último también pasa con un conductor que la oficina
     * suspendió o desactivó, y su token vuelve a servir cuando lo habiliten:
     * borrándolo, tenía que volver a entrar con cédula y código. Al conectar
     * con un token que no vale el servidor solo corta el socket, sin este
     * aviso. Se pregunta a `/me`: solo un 401 de verdad lo saca a la pantalla de
     * acceso (lo hace `refrescar`, que tampoco borra el token), y si la API
     * contesta bien, sigue donde estaba. Devuelve si la sesión quedó cerrada.
     */
    suspend fun sesionCerrada(motivo: String): Boolean {
        refrescar()
        val ahora = estado.value
        if (ahora.fase != Fase.ACCESO) return false
        // El motivo del servidor dice más que el texto genérico del 401
        // («La oficina te generó un código nuevo…»); la suspensión y la
        // sesión vencida ya traen el suyo.
        val propio = ahora.aviso?.let { esSuspension(it) || it.startsWith(AVISO_SESION_VENCIDA) } == true
        if (!propio) cambiar { it.copy(aviso = motivo, tituloDelAviso = "Se cerró tu sesión") }
        return true
    }
}
