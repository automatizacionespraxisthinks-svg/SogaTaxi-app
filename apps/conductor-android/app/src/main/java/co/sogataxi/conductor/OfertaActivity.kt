package co.sogataxi.conductor

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier

/**
 * La oferta a pantalla completa: se enciende sola y queda encima del
 * bloqueo, como una llamada entrante. Lo que se ve dentro es la pantalla
 * común (`PantallaOferta`).
 */
class OfertaActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
            )
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Recreada (al girar o al cambiar el tema) no vuelve a mandar el
        // «aceptar» del botón de la notificación.
        if (savedInstanceState == null) atender(intent)

        setContent {
            TemaSogaTaxi {
                val oferta by Ofertas.flujo.collectAsState()
                val actual = oferta
                if (actual == null) {
                    LaunchedEffect(Unit) { finish() }
                } else {
                    // Android 15 dibuja de borde a borde: sin este margen,
                    // «Rechazar» quedaba bajo la barra de botones del sistema.
                    Box(Modifier.fillMaxSize().background(Marca.tinta).safeDrawingPadding()) {
                        PantallaOferta(
                            oferta = actual,
                            alAceptar = { aceptar(actual.rideId) },
                            alRechazar = {
                                Ofertas.rechazar(actual.rideId)
                                finish()
                            },
                        )
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        OfertaALaVista.volvio(this)
    }

    override fun onPause() {
        super.onPause()
        OfertaALaVista.seFue(this)
    }

    override fun onStop() {
        super.onStop()
        OfertaALaVista.seDetuvo()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        atender(intent)
    }

    /** El botón ACEPTAR de la notificación llega aquí con la acción ACEPTAR. */
    private fun atender(intent: Intent?) {
        if (intent?.action == ACEPTAR) intent.getStringExtra("rideId")?.let { aceptar(it) }
    }

    private fun aceptar(rideId: String) {
        Ofertas.aceptar(rideId) { error ->
            if (error != null) Toast.makeText(this, error, Toast.LENGTH_LONG).show()
            // Sin señal, la oferta sigue viva (24/12/2026): se queda aquí con su
            // botón. Antes se cerraba y, con el teléfono bloqueado, no había
            // dónde volver a tocar «Aceptar».
            if (error != null && Ofertas.flujo.value?.rideId == rideId) return@aceptar
            startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            finish()
        }
    }

    companion object {
        const val ACEPTAR = "co.sogataxi.conductor.oferta.ACEPTAR"
    }
}
