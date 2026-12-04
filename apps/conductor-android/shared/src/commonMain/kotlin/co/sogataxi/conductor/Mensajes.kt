package co.sogataxi.conductor

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.datetime.Instant
import kotlinx.datetime.TimeZone
import kotlinx.datetime.toLocalDateTime
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Las respuestas de un toque: las mismas dos de la PWA (`RESPUESTAS_RAPIDAS`). */
enum class RespuestaRapida(val clave: String, val texto: String) {
    ENTENDIDO("entendido", "Entendido"),
    NO_PUEDO("no_puedo", "No puedo"),
}

data class Mensaje(
    val id: String,
    val deLaOficina: Boolean,
    val texto: String,
    val enviadoEn: Long,
    val entregado: Boolean = false,
    val leido: Boolean = false,
    /** Lo puso el teléfono al escribirlo: casa lo guardado sin señal con lo que ya está en la oficina. */
    val clientId: String? = null,
    /** Del conductor, escrito sin señal: sigue en el teléfono. */
    val enCola: Boolean = false,
    /** Del conductor, y la oficina lo rechazó al salir de la cola: por qué (03/12/2026). */
    val fallido: String? = null,
) {
    companion object {
        fun deJson(json: JsonObject): Mensaje? {
            return Mensaje(
                id = json.texto("id") ?: return null,
                deLaOficina = json.texto("de") != "conductor",
                texto = json.texto("texto").orEmpty(),
                enviadoEn = instanteMs(json.texto("enviadoEn")) ?: ahoraMs(),
                entregado = json.texto("entregadoEn") != null,
                leido = json.texto("leidoEn") != null,
                clientId = json.texto("clientId"),
            )
        }
    }
}

data class EstadoMensajes(
    val recibidos: List<Mensaje> = emptyList(),
    val enCola: List<Mensaje> = emptyList(),
    /** Los que la oficina rechazó al salir de la cola, como en la PWA. */
    val fallidos: List<Mensaje> = emptyList(),
    /** Solo con el turno abierto; fuera de turno se lee y nada más. */
    val puedeEscribir: Boolean = false,
) {
    /** Todo en orden: lo que ya está en la oficina, lo que espera señal y lo que no se envió. */
    val lista: List<Mensaje>
        get() {
            val yaEstan = recibidos.mapNotNull { it.clientId }.toSet()
            val fallidosAhora = fallidos.filter { it.clientId !in yaEstan }
            val idsFallidos = fallidosAhora.map { it.id }.toSet()
            // Sin repetir id: la lista de la pantalla va por clave.
            return recibidos + enCola.filter { it.clientId !in yaEstan && it.id !in idsFallidos } + fallidosAhora
        }
    val sinLeer: Int get() = recibidos.count { it.deLaOficina && !it.leido }

    /** El más reciente de la oficina sin leer: el de la franja. */
    val pendiente: Mensaje? get() = recibidos.lastOrNull { it.deLaOficina && !it.leido }
}

/**
 * Los mensajes con la oficina (02/12/2026), iguales a los de la PWA
 * (`apps/driver/src/state/mensajes.ts`).
 *
 *  - «Recibido» se le confirma a la API en cuanto el mensaje llega al
 *    teléfono; «leído», solo cuando se mostró con la app a la vista o el
 *    conductor lo contestó. Que haya llegado no quiere decir que lo vio.
 *  - Lo que el conductor escribe va por la cola sin señal (`Cola`), con un
 *    identificador propio: al volver la red sale una sola vez.
 *  - Con una oferta en pantalla no se avisa nada: el aviso sale cuando la
 *    oferta se va. Un mensaje nunca tapa una carrera.
 *
 * Los mensajes llegan por el socket del turno. Fuera de turno el socket no
 * está: se leen al abrir la app.
 */
object Mensajes {
    const val RUTA = "/v1/driver/messages"
    const val NOMBRE = "tu mensaje a la oficina"

    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val estado = MutableStateFlow(EstadoMensajes())
    val flujo: StateFlow<EstadoMensajes> = estado

    /** La app está en pantalla (no atrás ni con el teléfono bloqueado). */
    private val aLaVista = MutableStateFlow(false)
    val visible: StateFlow<Boolean> = aLaVista

    /** Llegó uno durante una oferta: se avisa cuando la oferta se vaya. */
    private var porAnunciar = false

    init {
        escena.launch {
            Ofertas.flujo.collect { oferta ->
                if (oferta == null && porAnunciar) {
                    porAnunciar = false
                    estado.value.pendiente?.let { anunciar(it) }
                }
            }
        }
    }

    fun enPantalla(si: Boolean) {
        aLaVista.value = si
    }

    private fun anunciar(mensaje: Mensaje) {
        plataforma.avisarMensaje(mensaje.texto)
    }

    fun cargarLuego() {
        escena.launch { cargar() }
    }

    /** Trae la conversación. Al abrir la app, al reconectar y al cambiar de fase. */
    suspend fun cargar() {
        if (Prefs.token == null) return olvidar()
        val respuesta = runCatching { Api.get(RUTA) as? JsonObject }.getOrNull() ?: return
        val recibidos = (respuesta["mensajes"] as? JsonArray).orEmpty()
            .mapNotNull { (it as? JsonObject)?.let(Mensaje::deJson) }
        val yaEstan = recibidos.mapNotNull { it.clientId }.toSet()
        /*
         * Lo que la oficina escribió mientras no había conexión (04/12/2026):
         * nunca llegó a este teléfono y no estaba en la lista. Antes entraba
         * mudo; ahora se avisa una vez, como si hubiera llegado por el socket.
         */
        val conocidos = estado.value.recibidos.map { it.id }.toSet()
        val nuevo = recibidos.lastOrNull { it.deLaOficina && !it.entregado && !it.leido && it.id !in conocidos }
        estado.update {
            it.copy(
                recibidos = recibidos,
                puedeEscribir = respuesta.booleano("puedeEscribir"),
                enCola = deLaCola(),
                // Lo que ya está en la oficina deja de estar «fallido», como en la PWA.
                fallidos = it.fallidos.filter { m -> m.clientId !in yaEstan },
            )
        }
        confirmarRecibidos(recibidos)
        if (nuevo != null) {
            Diagnostico.evento("Mensaje de la oficina (recuperado)")
            if (Ofertas.flujo.value != null) porAnunciar = true else anunciar(nuevo)
        }
        if (estado.value.sinLeer == 0) plataforma.quitarAviso(Avisos.MENSAJE)
    }

    private fun ids(ids: List<String>) = buildJsonObject {
        put("ids", buildJsonArray { ids.forEach { add(JsonPrimitive(it)) } })
    }

    /** Le dice a la API que estos mensajes de la oficina llegaron al teléfono. */
    private fun confirmarRecibidos(mensajes: List<Mensaje>) {
        val pendientes = mensajes.filter { it.deLaOficina && !it.entregado }.map { it.id }
        if (pendientes.isEmpty()) return
        escena.launch {
            // Sin red no pasa nada: se confirma en la próxima carga.
            runCatching { Api.post("$RUTA/recibidos", ids(pendientes)) }.onSuccess {
                estado.update { e ->
                    e.copy(recibidos = e.recibidos.map { if (it.id in pendientes) it.copy(entregado = true) else it })
                }
            }
        }
    }

    /** Llegó uno por el socket del turno. */
    fun alLlegar(json: JsonObject) {
        val mensaje = Mensaje.deJson(json)?.takeIf { it.deLaOficina } ?: return
        val nuevo = estado.value.recibidos.none { it.id == mensaje.id }
        estado.update { e ->
            e.copy(recibidos = if (nuevo) e.recibidos + mensaje else e.recibidos.map { if (it.id == mensaje.id) mensaje else it })
        }
        confirmarRecibidos(listOf(mensaje))
        if (!nuevo) return
        Diagnostico.evento("Mensaje de la oficina")
        if (Ofertas.flujo.value != null) porAnunciar = true else anunciar(mensaje)
    }

    /** Se mostraron en pantalla o el conductor contestó: quedan leídos. */
    fun marcarLeidos() {
        val pendientes = estado.value.recibidos.filter { it.deLaOficina && !it.leido }.map { it.id }
        porAnunciar = false
        plataforma.quitarAviso(Avisos.MENSAJE)
        if (pendientes.isEmpty()) return
        estado.update { e ->
            e.copy(recibidos = e.recibidos.map { if (it.id in pendientes) it.copy(leido = true, entregado = true) else it })
        }
        // Si no sale ahora, la próxima carga los trae sin leer y se vuelve a intentar.
        escena.launch { runCatching { Api.post("$RUTA/leidos", ids(pendientes)) } }
    }

    /** Un texto o una respuesta de un toque. Sin señal espera en la cola y sale sola. */
    fun enviar(texto: String? = null, rapida: RespuestaRapida? = null) {
        val limpio = texto?.trim()?.take(MAXIMO)
        if (rapida == null && limpio.isNullOrEmpty()) return
        val cuerpo = buildJsonObject {
            if (rapida != null) put("rapida", rapida.clave) else put("texto", limpio)
            put("clientId", Api.nuevaClave())
        }
        Cola.encolar(RUTA, cuerpo, NOMBRE)
        escena.launch { Cola.vaciar() }
    }

    /** La cola cambió: lo que sigue guardado en el teléfono. */
    fun colaCambio() {
        estado.update { it.copy(enCola = deLaCola()) }
    }

    /** La cola lo entregó: entra a la conversación con lo que contestó la API. */
    fun enviado(respuesta: JsonObject?) {
        val mensaje = respuesta?.let(Mensaje::deJson) ?: return cargarLuego()
        estado.update { e ->
            if (e.recibidos.any { it.id == mensaje.id }) e else e.copy(recibidos = e.recibidos + mensaje)
        }
    }

    /**
     * La oficina rechazó el mensaje al salir de la cola (03/12/2026): queda en
     * la conversación como «No se envió», igual que la PWA, en vez de abrir el
     * aviso que tapa la pantalla.
     */
    fun fallido(accion: Cola.Accion, motivo: String) {
        val mensaje = deAccion(accion)?.copy(enCola = false, fallido = motivo) ?: return
        estado.update { e -> e.copy(fallidos = e.fallidos.filterNot { it.id == mensaje.id } + mensaje) }
    }

    /** El conductor quitó de la conversación un mensaje que no se envió. */
    fun descartarFallido(id: String) {
        estado.update { e -> e.copy(fallidos = e.fallidos.filterNot { it.id == id }) }
    }

    private fun deAccion(accion: Cola.Accion): Mensaje? {
        val cuerpo = accion.cuerpo?.let { analizarJson(it) as? JsonObject } ?: return null
        val rapida = RespuestaRapida.entries.firstOrNull { it.clave == cuerpo.texto("rapida") }
        return Mensaje(
            id = accion.id,
            deLaOficina = false,
            texto = rapida?.texto ?: cuerpo.texto("texto").orEmpty(),
            enviadoEn = accion.en,
            clientId = cuerpo.texto("clientId"),
            enCola = true,
        )
    }

    private fun deLaCola(): List<Mensaje> = Cola.pendientes()
        .filter { it.ruta == RUTA && (it.dueno == null || it.dueno == Prefs.codigo) }
        .mapNotNull { deAccion(it) }

    /** Al salir del celular: lo de un conductor no se le queda al siguiente. */
    fun olvidar() {
        porAnunciar = false
        plataforma.quitarAviso(Avisos.MENSAJE)
        estado.value = EstadoMensajes()
    }

    /** El mismo tope de la API (`MENSAJE_MAX`). */
    const val MAXIMO = 500
}

/** «14:05» si es de hoy; «01/12 14:05» si no. */
fun horaDelMensaje(ms: Long): String {
    val zona = TimeZone.currentSystemDefault()
    val t = Instant.fromEpochMilliseconds(ms).toLocalDateTime(zona)
    val hoy = Instant.fromEpochMilliseconds(ahoraMs()).toLocalDateTime(zona).date
    val hora = "${dosDigitos(t.hour.toLong())}:${dosDigitos(t.minute.toLong())}"
    return if (t.date == hoy) hora else "${dosDigitos(t.dayOfMonth.toLong())}/${dosDigitos(t.monthNumber.toLong())} $hora"
}
