package co.sogataxi.conductor

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

/**
 * El estado del turno que leen las pantallas y el botón flotante: desde
 * cuándo está abierto, si el socket está conectado y cuándo llegó la última
 * lectura de GPS. Los eventos van al registro del sistema.
 *
 * Vive en memoria: si el sistema mata el proceso, se reinicia en cero.
 */
object Diagnostico {
    data class Estado(
        val turnoDesde: Long? = null,
        val socket: Boolean = false,
        val ultimaLectura: Long? = null,
    )

    private val estado = MutableStateFlow(Estado())
    val flujo: StateFlow<Estado> = estado

    fun evento(texto: String) {
        // Al registro del sistema, solo en la versión de depuración
        // (en Android: adb logcat -s SogaTaxi). En la final no, porque los
        // eventos llevan la dirección de recogida.
        plataforma.registrar(texto)
    }

    fun turnoIniciado() = estado.update { Estado(turnoDesde = ahoraMs()) }

    fun turnoTerminado() = estado.update { it.copy(turnoDesde = null, socket = false) }

    fun socket(conectado: Boolean) {
        if (estado.value.socket != conectado) evento(if (conectado) "Socket conectado" else "Socket desconectado")
        estado.update { it.copy(socket = conectado) }
    }

    fun lectura(contarHueco: Boolean = true) {
        val ahora = ahoraMs()
        val hueco = if (!contarHueco) 0 else estado.value.ultimaLectura?.let { antes -> (ahora - antes) / 1000 } ?: 0
        if (hueco >= 30) evento("Hueco de GPS: $hueco s sin lecturas")
        estado.update { it.copy(ultimaLectura = ahora) }
    }
}
