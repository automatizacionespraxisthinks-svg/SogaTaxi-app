package co.sogataxi.conductor

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Cola de etapas sin señal, como la de la PWA (`apps/driver/src/api/queue.ts`).
 *
 * El conductor marca "Llegué" en una vereda sin cobertura: la acción no se
 * pierde ni bloquea la pantalla. Se guarda en el teléfono, la pantalla avanza
 * y se reenvía al volver la señal.
 *
 * Solo para las ETAPAS de una carrera que ya es suya (llegué, a bordo,
 * finalicé). Aceptar, cancelar, abrir o cerrar turno van directo: hechos más
 * tarde podrían caer sobre algo que ya cambió.
 *
 * Cada acción lleva su clave de idempotencia desde que se crea: si un envío
 * llegó al servidor y se perdió la respuesta, el reintento no la repite. Y
 * es del conductor que la hizo: no se le reenvía con el token de otro.
 */
object Cola {
    data class Accion(
        val id: String,
        val ruta: String,
        val cuerpo: String?,
        val dueno: String?,
        val en: Long,
        val nombre: String,
    )

    private val candado = Mutex()

    fun pendientes(): List<Accion> {
        val texto = Prefs.cola ?: return emptyList()
        return runCatching {
            (analizarJson(texto) as JsonArray).map { elemento ->
                val j = elemento as JsonObject
                Accion(
                    id = j.texto("id")!!,
                    ruta = j.texto("ruta")!!,
                    cuerpo = j.texto("cuerpo"),
                    dueno = j.texto("dueno"),
                    en = j.largo("en") ?: 0,
                    nombre = j.texto("nombre") ?: "una etapa",
                )
            }
        }.getOrDefault(emptyList())
    }

    private fun guardar(acciones: List<Accion>) {
        Prefs.cola = buildJsonArray {
            acciones.forEach {
                add(
                    buildJsonObject {
                        put("id", it.id)
                        put("ruta", it.ruta)
                        si("cuerpo", it.cuerpo)
                        si("dueno", it.dueno)
                        put("en", it.en)
                        put("nombre", it.nombre)
                    },
                )
            }
        }.toString()
        // Los mensajes a la oficina no son etapas: se ven en su pantalla,
        // no en el letrero de «etapas sin enviar». Y solo las del conductor
        // que tiene la sesión (03/12/2026), como la PWA.
        Sesion.encoladas(etapasDelConductor(acciones))
        Mensajes.colaCambio()
    }

    fun encolar(ruta: String, cuerpo: JsonObject?, nombre: String) {
        guardar(
            pendientes() + Accion(
                id = Api.nuevaClave(),
                ruta = ruta,
                cuerpo = cuerpo?.toString(),
                dueno = Prefs.codigo,
                en = ahoraMs(),
                nombre = nombre,
            ),
        )
    }

    /**
     * Reenvía en orden. Se para ante lo pasajero (sin señal, 5xx, 429) y ante
     * un 401, sin borrar nada; si el servidor rechaza una acción, se descarta
     * y se le dice al conductor. Devuelve si quedó vacía.
     */
    suspend fun vaciar(): Boolean = candado.withLock {
        var huboCambios = false
        while (true) {
            val todas = pendientes()
            val siguiente = todas.firstOrNull { it.dueno == null || it.dueno == Prefs.codigo } ?: break
            try {
                val respuesta = Api.post(
                    siguiente.ruta,
                    cuerpoAlEnviar(siguiente),
                    idempotencia = siguiente.id,
                )
                if (siguiente.ruta == Mensajes.RUTA) Mensajes.enviado(respuesta as? JsonObject) else Sesion.cambioDesdeAqui()
                // «Finalizar» ya entró: un `/me` viejo no la vuelve a poner en curso.
                RUTA_DE_FINALIZAR.find(siguiente.ruta)?.let { Sesion.finalizadaAqui(it.groupValues[1]) }
                Diagnostico.evento("Enviada: ${siguiente.nombre}")
            } catch (e: ApiError) {
                if (e.pasajero || e.status == 401) {
                    Diagnostico.evento("Sigue guardada: ${siguiente.nombre} (${e.message})")
                    if (huboCambios) Sesion.refrescarLuego()
                    return@withLock false
                }
                val motivo = e.message ?: "La oficina no la aceptó."
                // Un mensaje a la oficina rechazado se marca en la conversación
                // (03/12/2026), como la PWA: no abre el aviso que tapa la pantalla.
                if (siguiente.ruta == Mensajes.RUTA) Mensajes.fallido(siguiente, motivo)
                else Sesion.avisar(motivo, "No se registró «${siguiente.nombre}»")
            }
            guardar(pendientes().filterNot { it.id == siguiente.id })
            huboCambios = true
        }
        if (huboCambios) Sesion.refrescarLuego()
        pendientes().none { it.dueno == null || it.dueno == Prefs.codigo }
    }

    /** Las etapas de una carrera: llegué, a bordo, finalizar y cancelar. Los mensajes no. */
    private val RUTA_DE_ETAPA = Regex("^/v1/driver/rides/[^/]+/(arrived|board|finish|cancel)$")

    /** «Finalizar», con el id de la carrera en el primer grupo. */
    private val RUTA_DE_FINALIZAR = Regex("^/v1/driver/rides/([^/]+)/finish$")

    /** Tope de `haceSeg` en la API (doce horas): más, y rechazaría la etapa entera. */
    private const val HACE_SEG_MAX = 12 * 3600L

    /**
     * `haceSeg` (03/12/2026): los segundos desde que el conductor tocó el
     * botón hasta este envío. La API lo usa como hora real de la etapa. Sin
     * esto, una carrera hecha entera sin señal llegaba con «a bordo» y
     * «finalizar» en el mismo segundo y «finalizar» se rechazaba con 409
     * RIDE_TOO_SHORT. Se calcula en cada intento, no al encolar: lo que
     * cuenta es cuánto lleva guardada. Las rutas del conductor no usan la
     * huella de idempotencia de la API, así que cambiar el cuerpo entre
     * reintentos no choca con la clave.
     */
    private fun cuerpoAlEnviar(accion: Accion): JsonObject? {
        val cuerpo = accion.cuerpo?.let { analizarJson(it) as? JsonObject }
        if (!RUTA_DE_ETAPA.matches(accion.ruta)) return cuerpo
        val haceSeg = ((ahoraMs() - accion.en) / 1000).coerceIn(0L, HACE_SEG_MAX)
        return JsonObject((cuerpo ?: JsonObject(emptyMap())) + ("haceSeg" to JsonPrimitive(haceSeg)))
    }

    /** Al cambiar de conductor: lo de otro no se envía con el token del que entra. */
    fun hayDelConductor(): Boolean = pendientes().any { it.dueno == null || it.dueno == Prefs.codigo }

    /** Si quedan etapas de carrera del conductor; los mensajes a la oficina no cuentan. */
    fun hayEtapasDelConductor(): Boolean = etapasDelConductor() > 0

    /**
     * Cuántas etapas del conductor que tiene la sesión quedan sin enviar: el
     * número del letrero «N etapas sin enviar» (03/12/2026). Antes contaba
     * también las de otro conductor del mismo celular.
     */
    fun etapasDelConductor(acciones: List<Accion> = pendientes()): Int =
        acciones.count { (it.dueno == null || it.dueno == Prefs.codigo) && it.ruta != Mensajes.RUTA }

    /** La oficina le cambió el código al conductor: lo suyo sigue siendo suyo. */
    fun cambiarDueno(viejo: String, nuevo: String) {
        val todas = pendientes()
        if (todas.none { it.dueno == viejo }) return
        guardar(todas.map { if (it.dueno == viejo) it.copy(dueno = nuevo) else it })
    }

    /** Al cambiar de conductor: lo que dejó el que sale, igual que `clearQueueOf` en la PWA. */
    fun olvidarDe(codigo: String) {
        val todas = pendientes()
        val quedan = todas.filterNot { it.dueno == codigo }
        if (quedan.size != todas.size) guardar(quedan)
    }
}
