package co.sogataxi.conductor

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Un error de la API con su mensaje para el conductor (RFC 7807: detail o
 * title). `status` 0 es "sin señal": no hubo respuesta del servidor.
 */
class ApiError(val status: Int, val codigo: String?, message: String) : Exception(message) {
    /**
     * Sin red, tiempo agotado (también el 408 de un proxy), un despliegue en
     * curso (5xx) o demasiadas peticiones (429). Lo mismo que `isRetryable`
     * en la PWA.
     */
    val pasajero: Boolean get() = status == 0 || status == 408 || status == 429 || status >= 500
    val sinSenal: Boolean get() = status == 0

    /** No hubo respuesta, pero no por la señal: la fecha del teléfono está mal y el certificado no vale. */
    val porElReloj: Boolean get() = codigo == Api.RELOJ
}

/**
 * Cliente contra la misma API de la PWA. El transporte lo pone cada sistema
 * (`Plataforma.http`); aquí van las cabeceras, el token y la lectura de los
 * errores, iguales en Android y en iPhone.
 */
object Api {
    /** El mismo tope que la PWA: una petición colgada no deja el botón esperando. */
    private const val TIEMPO_MS = 12_000

    /** El mismo texto que la PWA cuando el servidor no contesta bien. */
    const val SERVIDOR_NO_RESPONDE = "El servidor no responde. Espera un momento y vuelve a intentar."

    /** Código de [ApiError] cuando lo que falla es la fecha del teléfono. */
    const val RELOJ = "RELOJ"

    suspend fun get(ruta: String): JsonElement? = pedir("GET", ruta, null, null)

    suspend fun post(ruta: String, cuerpo: JsonObject? = null, idempotencia: String? = null): JsonElement? =
        pedir("POST", ruta, cuerpo, idempotencia)

    /** Bytes crudos (la foto del lugar), con el token del conductor. */
    suspend fun bytes(ruta: String): ByteArray {
        // Una descarga larga no sirve para medir el reloj.
        val respuesta = enviar("GET", ruta, cabeceras(), null, "Sin señal", conReloj = false)
        if (respuesta.estado !in 200..299) throw ApiError(respuesta.estado, null, "No se pudo cargar la foto.")
        return respuesta.cuerpo
    }

    private fun cabeceras(): MutableMap<String, String> = mutableMapOf("accept" to "application/json").apply {
        Prefs.token?.let { put("authorization", "Bearer $it") }
        // Para que el panel sepa quién ya actualizó (13/12/2026).
        plataforma.versionDeLaApp?.let { put("x-app-version", it.toString()) }
        plataforma.tienda?.let { put("x-app-tienda", it) }
    }

    private suspend fun enviar(
        metodo: String,
        ruta: String,
        cabeceras: Map<String, String>,
        cuerpo: String?,
        sinSenal: String,
        conReloj: Boolean = true,
    ): RespuestaHttp = try {
        val antes = ahoraMs()
        plataforma.http(metodo, Prefs.apiBase + ruta, cabeceras, cuerpo, TIEMPO_MS)
            .also { if (conReloj) Reloj.medir(it.fecha, antes, ahoraMs()) }
    } catch (e: SinSenal) {
        // Con la fecha mal puesta «sin señal» lo dejaba así para siempre: se
        // dice lo que la plataforma averiguó.
        throw ApiError(0, if (e.aviso != null) RELOJ else "SIN_SENAL", e.aviso ?: sinSenal)
    }

    private suspend fun pedir(metodo: String, ruta: String, cuerpo: JsonObject?, idempotencia: String?): JsonElement? {
        val cabeceras = cabeceras().apply {
            // Las etapas llevan clave de idempotencia, como en la PWA: un
            // reintento por mala señal no las aplica dos veces.
            idempotencia?.let { put("idempotency-key", it) }
            if (cuerpo != null) put("content-type", "application/json")
        }
        val respuesta = enviar(
            metodo, ruta, cabeceras, cuerpo?.toString(),
            "Sin señal: no se pudo hablar con la oficina.",
        )
        val estado = respuesta.estado
        val json = analizarJson(respuesta.cuerpo.decodeToString())
        if (estado !in 200..299) {
            val problema = json as? JsonObject
            // Un 502 del proxy en pleno despliegue no trae nada que leer: al
            // conductor no se le muestra «Error 502».
            val mensaje = problema?.texto("detail") ?: problema?.texto("title")
                ?: if (estado == 408 || estado >= 500) SERVIDOR_NO_RESPONDE else "El servidor no respondió bien. Vuelve a intentarlo."
            throw ApiError(estado, problema?.texto("code"), mensaje)
        }
        return json
    }

    fun nuevaClave(): String = plataforma.uuid()
}
