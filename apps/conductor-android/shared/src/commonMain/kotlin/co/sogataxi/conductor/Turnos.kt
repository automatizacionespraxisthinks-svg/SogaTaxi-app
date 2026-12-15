package co.sogataxi.conductor

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** Un barrio con su cola: cuántos hay enturnados y cuántos servicios han salido hoy. */
data class ColaDeBarrio(val id: String, val nombre: String, val enCola: Int, val serviciosHoy: Int)

/** El puesto del conductor en la cola de un barrio. */
data class MiTurno(
    val colaId: String,
    val cola: String,
    val puesto: Int,
    val de: Int,
    /** Salió del barrio o perdió la señal: conserva el puesto hasta esta hora. */
    val conservaHasta: Long?,
)

/**
 * Lo que la oficina dice de los turnos (`TurnoDelConductor` en `@tax/shared`).
 * `activos` en falso: el despacho por turnos está apagado y la aplicación se
 * comporta como siempre.
 */
data class EstadoDeTurnos(
    val activos: Boolean = false,
    /** El barrio donde está ahora; nulo si no está en ninguno o no se sabe. */
    val aqui: ColaDeBarrio? = null,
    /** La oficina todavía no sabe dónde está (15/12/2026): no es lo mismo que estar fuera de un barrio. */
    val buscando: Boolean = false,
    val turno: MiTurno? = null,
    val colas: List<ColaDeBarrio> = emptyList(),
    val esperaFueraMin: Int = 3,
    val sancionMin: Int = 30,
) {
    companion object {
        fun deJson(j: JsonObject): EstadoDeTurnos {
            val colas = (j["colas"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.mapNotNull { c ->
                val id = c.texto("id") ?: return@mapNotNull null
                ColaDeBarrio(id, c.texto("nombre") ?: id, c.entero("enCola") ?: 0, c.entero("serviciosHoy") ?: 0)
            }
            val aqui = j.objeto("aqui")?.texto("id")?.let { id ->
                colas.firstOrNull { it.id == id } ?: ColaDeBarrio(id, j.objeto("aqui")?.texto("nombre") ?: id, 0, 0)
            }
            val turno = j.objeto("turno")?.let { t ->
                val colaId = t.texto("colaId") ?: return@let null
                MiTurno(
                    colaId = colaId,
                    cola = t.texto("cola") ?: colaId,
                    puesto = t.entero("puesto") ?: 0,
                    de = t.entero("de") ?: 0,
                    conservaHasta = instanteMs(t.texto("conservaHasta")),
                )
            }
            return EstadoDeTurnos(
                activos = j.booleano("activos"),
                aqui = aqui,
                // Una oficina sin actualizar no lo dice: entonces no se afirma.
                buscando = j.containsKey("ubicado") && !j.booleano("ubicado"),
                turno = turno,
                colas = colas,
                esperaFueraMin = j.entero("esperaFueraMin") ?: 3,
                sancionMin = j.entero("sancionMin") ?: 30,
            )
        }
    }
}

/** Un servicio de hoy, para decir cuál estaba mal ubicado (`ServicioDeHoy`). */
data class ServicioDeHoy(val rideId: String, val hora: Long, val direccion: String, val barrio: String?, val avisada: Boolean)

/**
 * Los turnos por barrio (etapa 3, 11/12/2026).
 *
 * Con una oficina que todavía no tiene turnos (la de hoy), `/me` no trae nada
 * y la ruta responde 404: el estado se queda apagado y la pantalla es la de
 * siempre. La aplicación nueva sirve con las dos.
 */
object Turnos {
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val estado = MutableStateFlow(EstadoDeTurnos())
    val flujo: StateFlow<EstadoDeTurnos> = estado

    /** Lo que trajo `/me`. Nulo: sin turno de trabajo, o una oficina sin turnos. */
    fun desdeLaSesion(json: JsonObject?) {
        estado.value = json?.let { runCatching { EstadoDeTurnos.deJson(it) }.getOrNull() } ?: EstadoDeTurnos()
    }

    fun olvidar() {
        estado.value = EstadoDeTurnos()
    }

    /** Vuelve a preguntar. Sin señal o sin turnos en la oficina, deja lo que había. */
    suspend fun cargar() {
        if (Prefs.token == null) return
        val json = runCatching { Api.get("/v1/driver/turno") as? JsonObject }.getOrNull() ?: return
        runCatching { EstadoDeTurnos.deJson(json) }.getOrNull()?.let { estado.value = it }
    }

    fun cargarLuego() {
        escena.launch { cargar() }
    }

    /** Devuelve el error para mostrarlo, o nulo si quedó enturnado. */
    suspend fun entrar(): String? = cambiar("/v1/driver/turno/entrar")

    suspend fun salir(): String? = cambiar("/v1/driver/turno/salir")

    private suspend fun cambiar(ruta: String): String? = try {
        val json = Api.post(ruta) as? JsonObject
        val nuevo = json?.let { runCatching { EstadoDeTurnos.deJson(it) }.getOrNull() }
        // La respuesta trae el estado nuevo; si no, se pide.
        if (nuevo != null && (json.containsKey("activos"))) estado.value = nuevo else cargar()
        null
    } catch (e: Exception) {
        // Lo más probable es que ya no esté en el barrio: se trae lo de ahora.
        if (e is ApiError && !e.pasajero) cargarLuego()
        e.message ?: "No se pudo. Intenta de nuevo."
    }

    /** Los servicios de hoy. Nulo si no se pudo preguntar. */
    suspend fun serviciosDeHoy(): List<ServicioDeHoy>? = runCatching {
        (Api.get("/v1/driver/rides/hoy") as? JsonArray)?.mapNotNull { it as? JsonObject }?.mapNotNull { s ->
            val rideId = s.texto("rideId") ?: return@mapNotNull null
            ServicioDeHoy(
                rideId = rideId,
                hora = instanteMs(s.texto("hora")) ?: ahoraMs(),
                direccion = s.texto("direccion").orEmpty(),
                barrio = s.texto("barrio"),
                avisada = s.booleano("avisada"),
            )
        }
    }.getOrNull()

    /** «Esta dirección estaba mal ubicada». Devuelve el error, o nulo si se envió. */
    suspend fun direccionMal(rideId: String): String? = try {
        Api.post("/v1/driver/rides/$rideId/direccion-mal")
        null
    } catch (e: Exception) {
        if (e is ApiError && !e.pasajero) e.message ?: "No se pudo enviar." else "Sin señal. Intenta de nuevo."
    }
}

/** «a 450 metros», «a 1,2 kilómetros»: para leer y para decir en voz alta. */
fun distanciaEnPalabras(km: Double, corta: Boolean = false): String {
    val metros = (km * 1000).toInt()
    return if (metros < 1000) {
        val redondo = ((metros + 5) / 10 * 10).coerceAtLeast(10)
        if (corta) "$redondo m" else "$redondo metros"
    } else {
        val texto = unDecimal(km).replace('.', ',')
        if (corta) "$texto km" else if (texto == "1,0") "1 kilómetro" else "$texto kilómetros"
    }
}

/** Lo que la voz dice al llegar una oferta: el barrio y la distancia, nunca la dirección. */
fun fraseDeLaOferta(oferta: OfertaDeCarrera): String {
    val donde = oferta.barrio?.let { "en $it" }.orEmpty()
    val inicio = if (oferta.turno != null) "Tu turno. Carrera" else "Carrera"
    return listOf(inicio, donde).filter { it.isNotEmpty() }.joinToString(" ") + ", a ${distanciaEnPalabras(oferta.distanciaKm)}"
}
