package co.sogataxi.conductor

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Lo que llega en `ride:offer` (OfferPush en realtime.gateway.ts). */
data class OfertaDeCarrera(
    val rideId: String,
    val codigo: String,
    val recogida: String,
    val referencia: String?,
    val pagoElectronico: Boolean,
    val pasajeros: Int,
    val medioPago: String? = null,
    val servicio: String? = null,
    val distanciaKm: Double,
    val etaMin: Int,
    val venceEn: Long,
    val prueba: Boolean = false,
    /** Para confirmarle a la API que la oferta llegó (30/11/2026); una API vieja no los manda. */
    val offerId: String? = null,
    val firma: String? = null,
    /** Como en la PWA (03/12/2026): la carrera ya dio una vuelta sin taxi. */
    val urgente: Boolean = false,
    /** La etapa del despacho: 1 al lado, 2 el turno, 3 la cercanía, 4 los más cercanos. */
    val ronda: Int = 1,
    /** Solo llegan al recuperar una oferta viva: el aviso de la oferta no las trae. */
    val notas: String? = null,
    /** Del despacho por turnos: el servidor lo manda en todas las ofertas. */
    val porTurnos: Boolean = false,
    /** El barrio del cliente: lo que dice la voz. */
    val barrio: String? = null,
    /** El punto es aproximado: que se guíe por la dirección escrita. */
    val aproximado: Boolean = false,
    /** Le llega por su turno en la cola: si no la acepta, sale de la cola. */
    val turno: TurnoDeLaOferta? = null,
    /** Está enturnado y le llega por cercanía: conserva su puesto. */
    val conservaPuesto: Boolean = false,
) {
    companion object {
        fun deJson(json: JsonObject) = OfertaDeCarrera(
            rideId = json.texto("rideId") ?: error("Oferta sin carrera"),
            codigo = json.texto("code").orEmpty(),
            recogida = json.texto("pickupText").orEmpty(),
            referencia = json.texto("pickupReference"),
            pagoElectronico = json.booleano("pagoElectronico"),
            medioPago = json.texto("medioPago"),
            servicio = json.texto("servicio"),
            pasajeros = json.entero("passengers") ?: 1,
            distanciaKm = json.doble("distanceKm") ?: 0.0,
            etaMin = json.entero("etaMinutes") ?: 0,
            venceEn = Reloj.venceEn(instanteMs(json.texto("expiresAt")), json.largo("restanMs"), siNoSeSabe = 45_000),
            offerId = json.texto("offerId"),
            firma = json.texto("firma"),
            urgente = json.booleano("urgente"),
            ronda = (json.entero("wave") ?: 1).coerceIn(1, 4),
        ).conLoDeTurnos(json)

        /** Una oferta inventada para probar la alerta sin la oficina. */
        fun deMentira() = OfertaDeCarrera(
            rideId = "prueba",
            codigo = "PRUEBA",
            recogida = "Parque principal de Sogamoso",
            referencia = "Prueba de la alerta: no es una carrera real",
            pagoElectronico = false,
            pasajeros = 1,
            distanciaKm = 1.2,
            etaMin = 4,
            venceEn = ahoraMs() + 30_000,
            prueba = true,
            porTurnos = true,
            barrio = "Centro",
        )
    }
}

/** Lo que pierde si no acepta su turno: el puesto y, si la empresa lo fijó, unos minutos en pausa. */
data class TurnoDeLaOferta(val cola: String, val puesto: Int, val sancionMin: Int)

/** Lo que el despacho por turnos añade a la oferta, venga del socket o de `/me`. */
fun OfertaDeCarrera.conLoDeTurnos(json: JsonObject): OfertaDeCarrera {
    if (!json.booleano("porTurnos")) return this
    return copy(
        porTurnos = true,
        barrio = json.texto("barrio"),
        aproximado = json.booleano("aproximado"),
        turno = json.objeto("turno")?.let { t ->
            TurnoDeLaOferta(t.texto("cola").orEmpty(), t.entero("puesto") ?: 1, t.entero("sancionMin") ?: 0)
        },
        conservaPuesto = json.booleano("conservaPuesto"),
    )
}

/**
 * La oferta en pantalla y lo que se hace con ella.
 *
 * Una oferta entra como una llamada: aviso del sistema encima del bloqueo y
 * alarma en bucle. Cómo se ve y cómo suena lo pone cada sistema
 * (`Plataforma.presentarOferta`, `sonarAlarma`); cuándo vence y qué se le
 * dice a la API es lo mismo en Android y en iPhone.
 */
object Ofertas {
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val actual = MutableStateFlow<OfertaDeCarrera?>(null)
    val flujo: StateFlow<OfertaDeCarrera?> = actual

    private var vencimiento: Job? = null

    /**
     * Cuántas veces se puso o se renovó una oferta en pantalla (03/12/2026).
     * `Sesion.refrescar` lo anota antes del GET `/me`: si cambió al contestar,
     * la oferta llegó durante la consulta y la respuesta vieja no la quita.
     * Un contador y no la hora del reloj, que puede saltar.
     */
    var serie = 0L
        private set

    /**
     * «Aceptar» se quedó sin respuesta. Más corto que en la PWA (24/12/2026):
     * Android corta estos avisos en dos renglones, y se perdía el final.
     */
    const val ACEPTAR_SIN_SENAL = "Sin señal. Toca Aceptar otra vez antes de que venza."

    /** La carrera cuyo «aceptar» está en vuelo: los botones se apagan. */
    private val aceptandoFlujo = MutableStateFlow<String?>(null)
    val aceptando: StateFlow<String?> = aceptandoFlujo

    /**
     * Ofertas ya contestadas en esta sesión de la app. `refrescar` puede leer
     * `pendingOffer` antes de que la API procese el rechazo, y sin esto la
     * misma oferta volvía a la pantalla con la alarma sonando otra vez.
     */
    private val contestadas = ArrayDeque<String>()

    private fun marcarContestada(clave: String) {
        if (clave in contestadas) return
        contestadas.addLast(clave)
        while (contestadas.size > 50) contestadas.removeFirst()
    }

    /**
     * La oferta en su ronda e intento de despacho (03/12/2026). La oferta no
     * trae el número de intento, pero sí `urgente`, que se enciende desde el
     * segundo. Un «Aceptar» que falló con un 4xx marca solo esta: si la
     * carrera se vuelve a lanzar (otra ronda u otro intento), se le muestra.
     */
    // Con `offerId`, que cambia en cada intento: «urgente» sigue encendido del
    // segundo intento en adelante, y sin el id un relanzamiento en el tercero
    // se escondía como si ya la hubiera contestado (la PWA sí la mostraba).
    private fun claveDeRonda(oferta: OfertaDeCarrera) =
        "${oferta.rideId}#${oferta.offerId ?: ""}#${oferta.ronda}#${oferta.urgente}"

    private fun contestada(oferta: OfertaDeCarrera) =
        oferta.rideId in contestadas || claveDeRonda(oferta) in contestadas

    /**
     * Le dice a la API que la oferta llegó a este teléfono (30/11/2026), como
     * hace la PWA. Sin esto el panel no tenía prueba de entrega de ningún
     * conductor de la aplicación: los mostraba «Sin avisos activos» aunque
     * les estuviera sonando. Nunca frena la oferta: va aparte, y si la señal
     * falla se intenta tres veces.
     */
    fun confirmarRecibida(oferta: OfertaDeCarrera) {
        val offerId = oferta.offerId ?: return
        val firma = oferta.firma ?: return
        val cuerpo = buildJsonObject {
            put("offerId", offerId)
            put("firma", firma)
        }
        escena.launch {
            for (intento in 1..3) {
                val ok = runCatching { Api.post("/v1/driver/push/recibido", cuerpo) }
                    .recoverCatching { if ((it as? ApiError)?.pasajero == true) throw it }
                    .isSuccess
                if (ok) return@launch
                delay(2_000L * intento)
            }
            Diagnostico.evento("No se pudo confirmar el recibido de la oferta ${oferta.codigo}")
        }
    }

    /**
     * Pone la oferta en pantalla. Devuelve si quedó en pantalla (nueva, o la
     * misma carrera en otra ronda): solo esa se le confirma a la API
     * (03/12/2026). Antes se confirmaban también las que se descartaban, y el
     * panel las daba por entregadas sin que el conductor las viera.
     */
    fun mostrar(oferta: OfertaDeCarrera): Boolean {
        if (contestada(oferta)) return false
        // Una carrera de verdad reemplaza a la de prueba de «Revisar mi teléfono»
        // (13/12/2026): antes se descartaba y el conductor la perdía.
        val antes = actual.value?.takeUnless { it.prueba && !oferta.prueba }
        // Otra carrera mientras hay una en pantalla: se queda la primera, como
        // en la PWA. Antes la segunda la tapaba sin que el conductor la viera irse.
        if (antes != null && antes.rideId != oferta.rideId) return false
        serie++
        if (antes != null) {
            // La misma carrera en la ronda siguiente: se alarga el plazo sin
            // volver a sonar ni a abrir la pantalla, y sin perder las notas,
            // que el aviso de la ronda no trae.
            actual.value = oferta.copy(notas = oferta.notas ?: antes.notas)
            // La notificación se vuelve a presentar con el plazo nuevo
            // (03/12/2026): su tiempo de vida era el de la primera ronda y
            // desaparecía antes de que venciera la oferta. Sin sonar otra vez.
            plataforma.actualizarOferta(oferta)
        } else {
            actual.value = oferta
            Diagnostico.evento("Oferta ${oferta.codigo}: ${oferta.recogida}")
            plataforma.sonarAlarma()
            plataforma.presentarOferta(oferta)
            anunciar(oferta)
        }

        vencimiento?.cancel()
        vencimiento = escena.launch {
            delay(maxOf(1_000, oferta.venceEn - ahoraMs()))
            // Con «aceptar» en vuelo no se quita (03/12/2026), como en la
            // PWA: si la API lo aceptó, la respuesta la retira; si no, se
            // retira en cuanto termine. Antes la pantalla se cerraba en medio
            // y el conductor no sabía si la carrera era suya.
            aceptandoFlujo.first { it != oferta.rideId }
            if (actual.value?.rideId != oferta.rideId) return@launch
            retirar(oferta.rideId, "La oferta venció")
            // Como la PWA al vencer (03/12/2026): puede haber otra oferta viva
            // que llegó mientras esta estaba en pantalla y se descartó.
            if (!oferta.prueba) Sesion.refrescarLuego()
        }
        return true
    }

    private var anuncio: Job? = null

    /**
     * La voz y el segundo aviso (etapa 3, pantalla 3): al llegar dice el
     * barrio y la distancia, para decidir sin mirar; a los 5 segundos el
     * sonido se repite y lo dice otra vez.
     */
    private fun anunciar(oferta: OfertaDeCarrera) {
        anuncio?.cancel()
        val frase = fraseDeLaOferta(oferta)
        anuncio = escena.launch {
            // El sonido propio dura 3 s: la voz entra cuando termina.
            delay(1_200)
            plataforma.decir(frase)
            delay(3_800)
            if (actual.value?.rideId != oferta.rideId || aceptandoFlujo.value == oferta.rideId) return@launch
            if (oferta.venceEn - ahoraMs() < 2_000) return@launch
            plataforma.callarAlarma()
            plataforma.sonarAlarma()
            delay(1_200)
            if (actual.value?.rideId == oferta.rideId) plataforma.decir(frase)
        }
    }

    /** Quita la oferta de la pantalla: la retiró la oficina, venció o ya se contestó. */
    fun retirar(rideId: String, motivo: String) {
        if (actual.value?.rideId != rideId) return
        actual.value = null
        anuncio?.cancel()
        anuncio = null
        plataforma.callarAlarma()
        plataforma.callarVoz()
        plataforma.retirarOferta()
        Diagnostico.evento(motivo)
        // Al final: si quien llama es el propio vencimiento, cancelarlo antes
        // no cambia nada (lo de arriba no suspende), pero así se lee claro.
        vencimiento?.cancel()
        vencimiento = null
    }

    fun aceptar(rideId: String, alTerminar: (String?) -> Unit = {}) {
        val oferta = actual.value?.takeIf { it.rideId == rideId } ?: return alTerminar("La oferta ya no está")
        // Un segundo toque (o la pantalla recreada) mientras viaja el primero
        // no manda otro «aceptar»: el segundo respondía «no se pudo» aunque
        // el primero sí hubiera entrado.
        if (aceptandoFlujo.value == rideId) return
        anuncio?.cancel()
        plataforma.callarAlarma()
        plataforma.callarVoz()
        if (oferta.prueba) {
            retirar(rideId, "Prueba aceptada (no se llamó a la API)")
            return alTerminar(null)
        }
        aceptandoFlujo.value = rideId
        escena.launch {
            try {
                Api.post("/v1/driver/rides/$rideId/accept", idempotencia = Api.nuevaClave())
                // La ronda de este intento, no la carrera entera (03/12/2026):
                // si se la sueltan por un cambio y se vuelve a lanzar, se le
                // puede ofrecer otra vez, como en la PWA.
                marcarContestada(claveDeRonda(oferta))
                retirar(rideId, "Aceptó la carrera ${oferta.codigo}")
                // La carrera ya es suya: si `/me` no contesta, se pasa a ella
                // con los datos de la oferta y se sigue preguntando
                // (03/12/2026). Antes se quedaba en «Esperando carrera».
                val contesto = runCatching { Sesion.refrescar() }.getOrDefault(false)
                if (!contesto) Sesion.carreraAceptada(oferta)
                alTerminar(null)
            } catch (e: Exception) {
                /*
                 * Sin señal o el servidor sin contestar (02/12/2026): la
                 * oferta se queda en pantalla y puede tocar «Aceptar» otra
                 * vez mientras no venza, como en la PWA. Antes se quitaba y
                 * la carrera se perdía por un túnel de diez segundos. Aparte
                 * se pregunta a la API: si la petición sí llegó, la carrera
                 * ya es suya y la oferta se retira sola.
                 */
                if ((e as? ApiError)?.pasajero == true && actual.value?.rideId == rideId) {
                    Diagnostico.evento("Aceptar sin respuesta: ${e.message}")
                    aceptandoFlujo.value = null
                    alTerminar(if (e.porElReloj) e.message else ACEPTAR_SIN_SENAL)
                    escena.launch {
                        runCatching { Sesion.refrescar() }
                        if (Sesion.flujo.value.carrera?.rideId == rideId) {
                            marcarContestada(claveDeRonda(oferta))
                            retirar(rideId, "Aceptó la carrera ${oferta.codigo} (la respuesta se había perdido)")
                        }
                    }
                    return@launch
                }
                // Un 4xx (03/12/2026): la oferta ya no existe o la tomó otro.
                // Queda contestada esta ronda de este intento: si no, el
                // siguiente `refrescar` podía leerla todavía en `pendingOffer`
                // y volvía con la alarma. Si la carrera se relanza con otra
                // ronda u otro intento, sí se muestra.
                if (e is ApiError && e.status in 400..499) marcarContestada(claveDeRonda(oferta))
                retirar(rideId, "No se pudo aceptar: ${e.message}")
                // Si se agotó el tiempo pero llegó al servidor, el conductor
                // puede estar asignado: se pregunta a la API en vez de dejar
                // la pantalla en «Esperando carrera».
                runCatching { Sesion.refrescar() }
                val asignada = Sesion.flujo.value.carrera?.rideId == rideId
                alTerminar(if (asignada) null else e.message ?: "No se pudo aceptar")
            } finally {
                aceptandoFlujo.value = null
            }
        }
    }

    fun rechazar(rideId: String) {
        val oferta = actual.value?.takeIf { it.rideId == rideId } ?: return
        if (aceptandoFlujo.value == rideId) return
        marcarContestada(rideId)
        retirar(rideId, "Rechazó la oferta ${oferta.codigo}")
        if (oferta.prueba) return
        escena.launch {
            runCatching { Api.post("/v1/driver/rides/$rideId/reject") }
            // Como la PWA (03/12/2026): otra oferta viva que llegó mientras
            // esta estaba en pantalla se descartó; se trae ahora.
            Sesion.refrescarLuego()
        }
    }

    /** Para el piloto: una oferta de mentira dentro de un rato, a tiempo de bloquear el teléfono. */
    fun probarEn(milisegundos: Long) {
        escena.launch {
            delay(milisegundos)
            mostrar(OfertaDeCarrera.deMentira())
        }
    }
}
