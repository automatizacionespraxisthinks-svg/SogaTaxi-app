package co.sogataxi.conductor

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Una pantalla por estado, como la PWA: no hay menús ni navegación que
 * perder bajo el sol. `OCUPADO` (15/12/2026): lleva un pasajero que consiguió
 * por su cuenta; no recibe carreras, pero no es una pausa.
 */
enum class Fase { ACCESO, FUERA_DE_TURNO, DISPONIBLE, PAUSA, OCUPADO, CARRERA, RESUMEN }

/** Los estados vivos de una carrera que ya es del conductor. */
enum class EstadoCarrera { ASSIGNED, DRIVER_ARRIVED, IN_PROGRESS }

/**
 * El último cambio que hizo el cliente desde que el conductor aceptó
 * (30/11/2026): `tipo` es "direccion" (otro sitio) o "indicacion" (una
 * indicación nueva del mismo sitio). `antes` es la dirección de antes y
 * `nuevo` la indicación que se agregó.
 */
data class CambioDireccion(val id: String, val tipo: String, val antes: String?, val nuevo: String) {
    val esDireccion: Boolean get() = tipo == "direccion"
}

/** Una carrera aceptada, tal como la devuelve `GET /v1/driver/rides/me` (`activeRide`). */
data class Carrera(
    val rideId: String,
    val codigo: String,
    val recogida: String,
    val referencia: String? = null,
    /**
     * El punto del cliente. Nulo en una carrera sin ubicar: la API le pone el
     * centro del pueblo para despachar, y ahí no se manda al conductor.
     */
    val lat: Double? = null,
    val lng: Double? = null,
    /** El enlace de ubicación que mandó el cliente: "Ir con Maps" abre este. */
    val enlace: String? = null,
    val pagoElectronico: Boolean = false,
    /** El medio exacto ("nequi", "daviplata", "llave") y el servicio, si los hay. */
    val medioPago: String? = null,
    val servicio: String? = null,
    val pasajeros: Int = 1,
    val notas: String? = null,
    val cliente: String? = null,
    val telefono: String? = null,
    /** Cuándo subió el pasajero: de aquí sale la cuenta atrás de "Finalizar". */
    val abordoDesde: Long? = null,
    /** Si el cliente mandó foto del lugar (y su versión, para no recargarla). */
    val fotoEn: String? = null,
    /** El último cambio de la dirección; no se guarda en el teléfono, lo dice la API. */
    val cambio: CambioDireccion? = null,
    /**
     * El punto es aproximado (03/12/2026). Desde el 11/12/2026 lo dice la API
     * con `pickupNivel`, y una dirección escrita bien ubicada ya no lo es; si
     * la API no lo manda, vale la regla de antes: toda dirección escrita.
     */
    val aproximado: Boolean = false,
) {
    val tienePunto: Boolean get() = lat != null && lng != null

    fun aJson(): JsonObject = buildJsonObject {
        put("id", rideId)
        put("code", codigo)
        put("pickupText", recogida)
        si("pickupReference", referencia)
        si("pickupLat", lat)
        si("pickupLng", lng)
        si("pickupLink", enlace)
        put("pagoElectronico", pagoElectronico)
        si("medioPago", medioPago)
        si("servicio", servicio)
        put("passengers", pasajeros)
        si("notes", notas)
        si("customerName", cliente)
        si("customerPhone", telefono)
        si("startedAtMs", abordoDesde)
        si("pickupPhotoAt", fotoEn)
        if (aproximado) put("pickupSource", "geocodificada")
        if (!tienePunto) put("pickupSource", "sin_ubicar")
    }

    companion object {
        /** Desde `activeRide` de la API o desde lo guardado en el teléfono. */
        fun deJson(j: JsonObject): Carrera {
            val sinUbicar = j.texto("pickupSource") == "sin_ubicar"
            return Carrera(
                rideId = j.texto("id") ?: error("Carrera sin id"),
                codigo = j.texto("code").orEmpty(),
                recogida = j.texto("pickupText").orEmpty(),
                referencia = j.texto("pickupReference"),
                lat = if (sinUbicar) null else j.doble("pickupLat"),
                lng = if (sinUbicar) null else j.doble("pickupLng"),
                enlace = j.texto("pickupLink"),
                pagoElectronico = j.booleano("pagoElectronico"),
                medioPago = j.texto("medioPago"),
                servicio = j.texto("servicio"),
                pasajeros = j.entero("passengers") ?: 1,
                notas = j.texto("notes"),
                cliente = j.texto("customerName"),
                telefono = j.texto("customerPhone"),
                abordoDesde = instanteMs(j.texto("startedAt")) ?: j.largo("startedAtMs"),
                fotoEn = j.texto("pickupPhotoAt"),
                aproximado = j.texto("pickupNivel")?.let { it == "aproximada" } ?: (j.texto("pickupSource") == "geocodificada"),
                cambio = j.objeto("cambioDeDireccion")?.let { c ->
                    val id = c.texto("id") ?: return@let null
                    CambioDireccion(id, c.texto("tipo").orEmpty(), c.texto("antes"), c.texto("nuevo").orEmpty())
                },
            )
        }
    }
}

data class EstadoSesion(
    val fase: Fase = Fase.ACCESO,
    val estadoCarrera: EstadoCarrera = EstadoCarrera.ASSIGNED,
    val carrera: Carrera? = null,
    val turnoDesde: Long? = null,
    /** Desde cuándo va ocupado por su cuenta; solo con `Fase.OCUPADO`. */
    val ocupadoDesde: Long? = null,
    val placa: String? = null,
    val carrerasHoy: Int = 0,
    /** Minutos a bordo antes de poder finalizar; los dice la API (`rules.minRideMinutes`). */
    val minutosMinimos: Int? = null,
    /** El radio de "Llegué", en metros, como lo dice la API. */
    val radioLlegada: Int = 150,
    /** A los cuántos minutos sin ubicación se cierra solo el turno; lo dice la API. */
    val minutosSinUbicacion: Int? = null,
    /** Optimista no: decir "conectado" sin estarlo esconde justo el fallo que importa. */
    val enLinea: Boolean = false,
    val encoladas: Int = 0,
    val metrosALaRecogida: Int? = null,
    /**
     * Lo que no puede perderse (03/12/2026): una etapa rechazada, la oficina
     * cerró el turno o la sesión, una suspensión. Espera «Entendido».
     */
    val aviso: String? = null,
    val tituloDelAviso: String? = null,
    /** Un aviso de un vistazo («Listo: ahora vas en el…»): se va solo a los 4 s. */
    val avisoBreve: String? = null,
    /**
     * Hasta cuándo va la sanción automática, con el turno en pausa (03/12/2026).
     * Al cumplirse, el servidor lo vuelve a poner disponible solo.
     */
    val suspendidoHasta: Long? = null,
    /**
     * Licencia, SOAT o técnico-mecánica vencidos o por vencer (27/11/2026).
     * Los dice la API al entrar; no se guardan: sin señal no se inventan.
     */
    val documentos: List<AvisoDeDocumento> = emptyList(),
    val excepciones: List<ExcepcionDeDocumentos> = emptyList(),
) {
    /**
     * La fase para saber si el turno sigue abierto (24/12/2026): el resumen se
     * queda en pantalla aunque la oficina ya haya cerrado el turno. Sin mirar
     * si hay señal: la hora de inicio solo la borra la oficina al cerrarlo.
     */
    val faseDelTurno: Fase
        get() = if (fase == Fase.RESUMEN && turnoDesde == null) Fase.FUERA_DE_TURNO else fase

    /** Lo que se guarda para abrir sin señal donde estaba. Una oferta no: sin señal no se acepta. */
    fun aJson(): JsonObject = buildJsonObject {
        put("fase", (if (faseDelTurno == Fase.RESUMEN) Fase.DISPONIBLE else faseDelTurno).name)
        put("estadoCarrera", estadoCarrera.name)
        si("carrera", carrera?.aJson())
        si("turnoDesde", turnoDesde)
        si("ocupadoDesde", ocupadoDesde)
        si("placa", placa)
        put("carrerasHoy", carrerasHoy)
        si("minutosMinimos", minutosMinimos)
        put("radioLlegada", radioLlegada)
    }

    companion object {
        fun deJson(j: JsonObject) = EstadoSesion(
            fase = runCatching { Fase.valueOf(j.texto("fase")!!) }.getOrDefault(Fase.FUERA_DE_TURNO),
            estadoCarrera = runCatching { EstadoCarrera.valueOf(j.texto("estadoCarrera")!!) }
                .getOrDefault(EstadoCarrera.ASSIGNED),
            carrera = j.objeto("carrera")?.let { Carrera.deJson(it) },
            turnoDesde = j.largo("turnoDesde"),
            ocupadoDesde = j.largo("ocupadoDesde"),
            placa = j.texto("placa"),
            carrerasHoy = j.entero("carrerasHoy") ?: 0,
            minutosMinimos = j.entero("minutosMinimos"),
            radioLlegada = j.entero("radioLlegada") ?: 150,
        )
    }
}

enum class Etapa(val ruta: String, val nombre: String) {
    LLEGUE("arrived", "Llegué"),
    A_BORDO("board", "Pasajero a bordo"),
    FINALIZAR("finish", "Finalizar"),
}

/** La última posición leída, para las etapas de la carrera (`at`). */
object Posicion {
    private class Leida(val punto: Pair<Double, Double>, val en: Long)

    @kotlin.concurrent.Volatile
    private var ultima: Leida? = null

    fun poner(lat: Double, lng: Double) {
        ultima = Leida(lat to lng, ahoraMs())
    }

    fun olvidar() {
        ultima = null
    }

    /**
     * Dónde está ahora, o nulo si la última lectura ya no lo dice
     * (24/12/2026): antes un «Llegué» en un sótano salía con el sitio donde
     * se perdió la señal, como si fuera el de la recogida.
     */
    fun reciente(): Pair<Double, Double>? = ultima?.takeIf { ahoraMs() - it.en in 0..VALE_MS }?.punto

    private const val VALE_MS = 60_000L
}

/**
 * Con qué paga el cliente, en palabras (27/11/2026). Con el medio exacto
 * cuando la API lo manda; de una API sin actualizar solo llega la marca de
 * antes, "pago electrónico" sin decir cuál.
 */
fun textoDelPago(electronico: Boolean, medio: String?): String = when (medio) {
    "efectivo" -> "Efectivo"
    "nequi" -> "Nequi"
    "daviplata" -> "Daviplata"
    "llave" -> "Llave"
    else -> if (electronico) "Pago electrónico" else "Efectivo"
}

/** El servicio de la carrera, si no es una carrera corriente. */
fun textoDelServicio(servicio: String?): String? = when (servicio) {
    "mascotas" -> "Lleva mascota"
    "licorera" -> "Domicilio de licorera"
    "cables" -> "Cables de inicio"
    else -> null
}

/** Un documento vencido o por vencer, como lo manda `/v1/driver/rides/me` en `avisos`. */
data class AvisoDeDocumento(
    val texto: String,
    val vencido: Boolean,
    val bloquea: Boolean,
    /** El recordatorio, para decirle a la oficina que lo leyó. Vacío si no se anotó. */
    val id: String = "",
    /** Ya lo cerró con la X en este plazo. */
    val visto: Boolean = false,
    val dias: Int = 0,
    /** La placa si es un papel del carro; nula si es del conductor (la licencia). */
    val placa: String? = null,
)

/** La oficina lo dejó trabajar con algo vencido, hasta una fecha (`excepciones` de `/me`). */
data class ExcepcionDeDocumentos(val deVehiculo: Boolean, val placa: String?, val hasta: String)
