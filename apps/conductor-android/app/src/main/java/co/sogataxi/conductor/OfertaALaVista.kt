package co.sogataxi.conductor

import android.app.Activity
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Si el conductor tiene la oferta delante (24/12/2026).
 *
 * Con la aplicación abierta, el aviso flotante de Android tapaba los segundos
 * que quedan para aceptar: ahí va callado. En cuanto deja de verla (sale de la
 * aplicación, se apaga la pantalla o le cae encima un diálogo del sistema) el
 * aviso vuelve a saltar, porque perder una oferta le cuesta la sanción.
 *
 * Cuenta desde `onPause` y no desde `onStop`: en teléfonos viejos `onStop`
 * puede tardar segundos, y una oferta dura diez. Todo corre en el hilo
 * principal.
 */
object OfertaALaVista {
    private const val ESPERA_MS = 500L

    private val reloj = Handler(Looper.getMainLooper())
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private var principal = false
    private var completa = false

    /** Lo que falta por hacer desde la última pausa; nulo si ya se hizo o volvió. */
    private var pendiente: Runnable? = null

    /** La oferta que se avisó sin que nadie la viera: al volver, se calla. */
    private var avisada: String? = null

    val si: Boolean get() = principal || completa

    /** Un «Aceptar» que falló sin señal cuando ya no miraba: se le avisa otra vez. */
    fun iniciar() {
        escena.launch {
            Ofertas.aceptando.collect { if (it == null && !si && pendiente == null) avisar(conSonido = true) }
        }
    }

    fun volvio(pantalla: Activity) {
        if (pantalla is OfertaActivity) completa = true else principal = true
        olvidarPendiente()
        val viva = Ofertas.flujo.value
        if (pantalla is MainActivity && viva != null && avisada == viva.rideId && Ofertas.aceptando.value == null) {
            presentar(viva)
        }
        avisada = null
    }

    fun seFue(pantalla: Activity) {
        if (pantalla is OfertaActivity) completa = false else principal = false
        // Al girar vuelve enseguida: no hay nada que avisar.
        if (pantalla.isChangingConfigurations) return
        olvidarPendiente()
        // La espera es por si lo que se abre es la otra pantalla de la oferta.
        pendiente = Runnable { pendiente = null; avisar() }.also { reloj.postDelayed(it, ESPERA_MS) }
    }

    /** Android confirma que ya no se ve: no hace falta esperar más. */
    fun seDetuvo() {
        val falta = pendiente ?: return
        reloj.removeCallbacks(falta)
        falta.run()
    }

    private fun olvidarPendiente() {
        pendiente?.let { reloj.removeCallbacks(it) }
        pendiente = null
    }

    private fun avisar(conSonido: Boolean = false) {
        if (si) return
        val viva = Ofertas.flujo.value ?: return
        if (Ofertas.aceptando.value == viva.rideId) return
        avisada = viva.rideId
        if (conSonido) plataforma.sonarAlarma()
        presentar(viva)
    }

    /** De cero: solo cambiarla no la hace saltar ni la calla. */
    private fun presentar(oferta: OfertaDeCarrera) {
        plataforma.retirarOferta()
        plataforma.presentarOferta(oferta)
    }
}
