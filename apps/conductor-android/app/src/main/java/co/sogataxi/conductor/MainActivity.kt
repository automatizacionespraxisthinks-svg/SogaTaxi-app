package co.sogataxi.conductor

import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue

/**
 * La única pantalla de Android: pinta la app común (`AppConductor`, en
 * `shared`). Las pantallas, la sesión y el turno son los mismos del iPhone.
 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // En «recientes» no queda la foto de la pantalla, que lleva la dirección
        // y el teléfono del cliente (24/12/2026).
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        // La oferta también dentro de la app: con el teléfono desbloqueado y
        // la app en pantalla, Android no abre OfertaActivity (solo un aviso
        // flotante, que MIUI y ColorOS apagan en apps instaladas por APK), y
        // sin permiso de notificaciones no se veía nada mientras sonaba.
        setContent {
            PantallaEncendidaConOferta()
            AppConductor(ofertaIntegrada = true)
        }
    }

    /** Mientras haya una oferta sin contestar, la pantalla no se apaga sola. */
    @Composable
    private fun PantallaEncendidaConOferta() {
        val oferta by Ofertas.flujo.collectAsState()
        val hay = oferta != null
        LaunchedEffect(hay) {
            if (hay) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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
}
