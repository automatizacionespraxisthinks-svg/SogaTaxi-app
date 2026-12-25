package co.sogataxi.conductor

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonObject

/** Hay una versión más nueva de la app publicada por la oficina. */
data class VersionNueva(
    val nombre: String?,
    /** La ficha en la tienda. */
    val enlace: String,
    /** La instalada ya no sirve: no se puede abrir turno hasta actualizar. */
    val obligatoria: Boolean,
)

/**
 * El aviso de versión nueva.
 *
 * La API dice cuál es la versión publicada (`GET /v1/app/conductor-android`)
 * y la app, si la suya es más vieja, se lo dice al conductor con un botón.
 * El botón lleva a la ficha de SOGATAXI en Play Store (`Plataforma.actualizar`).
 *
 * Nunca se interrumpe una carrera por esto: el aviso es una franja, y lo
 * único que una versión obligatoria impide es ABRIR un turno nuevo.
 */
object Actualizacion {
    private val estado = MutableStateFlow<VersionNueva?>(null)
    val flujo: StateFlow<VersionNueva?> = estado

    /**
     * Se pregunta cada vez que el conductor vuelve a la app y cada pocos minutos
     * con ella en pantalla (13/12/2026): antes era una vez cada media hora y el
     * aviso de una versión obligatoria tardaba en salir. El minuto de espera
     * solo evita preguntar dos veces seguidas al entrar y salir rápido.
     */
    private const val CADA_MS = 60_000L
    const val CON_LA_APP_ABIERTA_MS = 5 * 60_000L
    private var revisadoEn = 0L

    suspend fun revisar() {
        val instalada = plataforma.versionDeLaApp ?: return
        if (revisadoEn != 0L && ahoraMs() - revisadoEn < CADA_MS) return
        // Sin señal o con la API caída no pasa nada: se pregunta en la próxima.
        val publicada = runCatching { Api.get("/v1/app/conductor-android") as? JsonObject }.getOrNull() ?: return
        revisadoEn = ahoraMs()
        estado.value = decidir(
            instalada = instalada,
            publicada = publicada.entero("versionCode"),
            minima = publicada.entero("minVersionCode"),
            nombre = publicada.texto("versionName"),
            enlace = publicada.texto("url"),
        )
    }

    /** Nulo: no hay nada que avisar. */
    internal fun decidir(instalada: Int, publicada: Int?, minima: Int?, nombre: String?, enlace: String?): VersionNueva? {
        if (publicada == null || enlace == null) return null
        if (publicada <= instalada) return null
        // Solo se abre un enlace web seguro: lo que venga de la API no puede lanzar
        // otra cosa en el teléfono.
        if (!enlace.startsWith("https://")) return null
        return VersionNueva(nombre = nombre, enlace = enlace, obligatoria = minima != null && instalada < minima)
    }
}
