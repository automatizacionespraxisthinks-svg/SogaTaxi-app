package co.sogataxi.conductor

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonObject

/** Hay una versión más nueva de la app publicada por la oficina. */
data class VersionNueva(
    val nombre: String?,
    /** De dónde se descarga. */
    val enlace: String,
    /** La instalada ya no sirve: no se puede abrir turno hasta actualizar. */
    val obligatoria: Boolean,
)

/** Cómo va la instalación que la app hace sola (descarga directa, 13/12/2026). */
sealed interface Descarga {
    data object Quieta : Descarga
    /** Bajando el APK; de 0 a 100, o nulo si el servidor no dice el tamaño. */
    data class Bajando(val porciento: Int?) : Descarga
    /** Ya se abrió el instalador de Android: falta que el conductor toque «Actualizar». */
    data object Instalando : Descarga
    /** Android pide permitir que SOGATAXI instale actualizaciones. */
    data object FaltaPermiso : Descarga
    data class Fallo(val texto: String) : Descarga
}

/**
 * El aviso de versión nueva.
 *
 * La API dice cuál es la versión publicada (`GET /v1/app/conductor-android`)
 * y la app, si la suya es más vieja, se lo dice al conductor con un botón.
 * El botón lleva por donde se instaló la app (`Plataforma.actualizar`): la
 * ficha de SOGATAXI en Play Store o la descarga directa (13/12/2026).
 *
 * Nunca se interrumpe una carrera por esto: el aviso es una franja, y lo
 * único que una versión obligatoria impide es ABRIR un turno nuevo.
 */
object Actualizacion {
    private val estado = MutableStateFlow<VersionNueva?>(null)
    val flujo: StateFlow<VersionNueva?> = estado

    private val descarga = MutableStateFlow<Descarga>(Descarga.Quieta)
    val flujoDeDescarga: StateFlow<Descarga> = descarga

    /** Lo dice la plataforma mientras baja e instala. */
    fun marcar(nueva: Descarga) {
        descarga.value = nueva
    }

    /**
     * Al volver a la app: si se fue a dar el permiso de instalar y ya lo dio,
     * la instalación sigue sola, sin volver a tocar «Actualizar».
     */
    fun alVolver() {
        val version = estado.value ?: return
        if (descarga.value == Descarga.FaltaPermiso && plataforma.puedeInstalarActualizaciones()) {
            plataforma.actualizar(version.enlace)
        }
        // Si cerró el instalador sin actualizar, el botón vuelve a servir.
        if (descarga.value == Descarga.Instalando) descarga.value = Descarga.Quieta
    }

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
        // Solo se abre un enlace web: lo que venga de la API no puede lanzar
        // otra cosa en el teléfono.
        if (!enlace.startsWith("https://") && !enlace.startsWith("http://")) return null
        return VersionNueva(nombre = nombre, enlace = enlace, obligatoria = minima != null && instalada < minima)
    }
}
