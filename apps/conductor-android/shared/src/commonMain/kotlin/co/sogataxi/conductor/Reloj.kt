package co.sogataxi.conductor

import kotlin.concurrent.Volatile
import kotlin.math.abs

/**
 * Cuánto se aparta el reloj del teléfono del de la oficina (24/12/2026).
 *
 * Con el reloj del teléfono adelantado diez segundos, la oferta por turno
 * —que dura diez— llegaba ya vencida: no se veía, el conductor salía de la
 * cola y quedaba en pausa sin haber tocado nada. Con el reloj atrasado,
 * «Finalizar» seguía contando mucho después de cumplido el mínimo.
 *
 * Cada respuesta de la API trae su hora (cabecera `Date`), y con ella se mide
 * la diferencia. Toda hora que manda el servidor se pasa a la del teléfono en
 * `instanteMs`, así lo demás sigue comparando contra `ahoraMs()`.
 */
object Reloj {
    /** Menos de esto no se corrige: es lo que la propia medida puede fallar. */
    private const val DESPRECIABLE_MS = 2_000L
    /** Una respuesta que tardó más dice la hora con demasiada holgura. */
    private const val DEMORA_MAXIMA_MS = 3_000L

    /** Lo que hay que sumarle al reloj del teléfono para tener el del servidor. */
    @Volatile
    var desfaseMs: Long = 0L
        private set

    @Volatile
    var medido: Boolean = false
        private set

    /** `fecha`: la hora del servidor; `antes` y `despues`: la del teléfono al pedir y al recibir. */
    fun medir(fecha: Long?, antes: Long, despues: Long) {
        if (fecha == null || fecha <= 0) return
        val demora = despues - antes
        if (demora < 0 || demora > DEMORA_MAXIMA_MS) return
        // `Date` viene en segundos enteros: en promedio se queda medio segundo corta.
        val desfase = fecha + 500 - (antes + demora / 2)
        medido = true
        // La hora se pudo sellar al principio o al final de la espera: una
        // medida lenta no corrige lo que está dentro de su propio error.
        val margen = maxOf(DESPRECIABLE_MS, demora / 2 + 1_000)
        if (abs(desfase - desfaseMs) < margen) return
        desfaseMs = if (abs(desfase) < margen) 0L else desfase
    }

    /** Una hora del servidor, dicha con el reloj de este teléfono. */
    fun aLaDelTelefono(delServidor: Long): Long = delServidor - desfaseMs

    /**
     * Hasta cuándo dura algo que el servidor dice con hora y con cuánto le
     * queda. Lo que le queda no depende de ningún reloj y manda, salvo que el
     * mensaje haya llegado tarde: entonces la hora, ya medida, dice menos.
     */
    fun venceEn(hora: Long?, restanMs: Long?, siNoSeSabe: Long): Long {
        if (restanMs == null) return hora ?: (ahoraMs() + siNoSeSabe)
        val segunLoQueQueda = ahoraMs() + restanMs
        return if (hora != null && medido && hora < segunLoQueQueda - DEMORA_MAXIMA_MS) hora else segunLoQueQueda
    }

    internal fun olvidar() {
        desfaseMs = 0L
        medido = false
    }
}
