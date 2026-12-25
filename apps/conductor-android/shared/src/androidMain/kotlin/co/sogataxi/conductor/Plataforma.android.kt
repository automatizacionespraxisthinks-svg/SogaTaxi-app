package co.sogataxi.conductor

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.compose.ui.platform.LocalContext
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import android.graphics.BitmapFactory
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap

/**
 * Primer paso: ubicación precisa y, desde Android 13, las notificaciones.
 * «Todo el tiempo» va aparte (segundo paso): Android 11+ no deja pedirlo en el
 * mismo diálogo, y desde el 10 solo se concede si ya está la de primer plano.
 */
fun permisosDeTurno(): Array<String> = buildList {
    add(Manifest.permission.ACCESS_FINE_LOCATION)
    add(Manifest.permission.ACCESS_COARSE_LOCATION)
    if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
}.toTypedArray()

private fun concedido(contexto: Context, permiso: String) =
    ContextCompat.checkSelfPermission(contexto, permiso) == PackageManager.PERMISSION_GRANTED

/** Tras dos negativas Android ya no muestra el diálogo: solo quedan los ajustes de la app. */
private fun abrirAjustesDeLaApp(contexto: Context, instrucciones: String) {
    runCatching {
        contexto.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${contexto.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        Toast.makeText(contexto, instrucciones, Toast.LENGTH_LONG).show()
    }
}

// Android corta estos avisos en dos renglones, unas 65 letras (24/12/2026).
private const val INSTRUCCIONES =
    "Permisos › Ubicación: «Todo el tiempo» y «Ubicación precisa»."

@Composable
actual fun rememberPedirPermisos(alTerminar: () -> Unit): () -> Unit {
    val contexto = LocalContext.current
    val actividad = contexto as? Activity
    val fina = Manifest.permission.ACCESS_FINE_LOCATION
    // Cuándo se pidió «todo el tiempo»: si Android contesta al instante es que
    // no mostró nada (ya lo habían negado) y solo quedan los ajustes de la app.
    val pedidoEn = remember { longArrayOf(0L) }

    // Segundo paso. En Android 10 sale el diálogo con «Permitir todo el
    // tiempo»; en el 11 o más, Android abre directamente su pantalla de
    // ubicación de la app, donde se elige esa opción.
    val lanzadorSiempre = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { dado ->
        val sinPantalla = System.currentTimeMillis() - pedidoEn[0] < 600
        if (!dado && sinPantalla) {
            abrirAjustesDeLaApp(contexto, INSTRUCCIONES)
        }
        alTerminar()
    }

    val lanzador = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { dados ->
        val conUbicacion = dados[fina] == true || concedido(contexto, fina)
        when {
            !conUbicacion -> {
                if (actividad != null && !ActivityCompat.shouldShowRequestPermissionRationale(actividad, fina)) {
                    abrirAjustesDeLaApp(contexto, INSTRUCCIONES)
                }
                // Dijo que no: la próxima vez se le vuelve a explicar antes del diálogo (24/12/2026).
                plataforma.guardar(AVISO_DE_UBICACION, null, false)
                alTerminar()
            }
            Build.VERSION.SDK_INT >= 29 && !concedido(contexto, Manifest.permission.ACCESS_BACKGROUND_LOCATION) -> {
                Toast.makeText(
                    contexto,
                    "Elige «Permitir todo el tiempo»: el GPS sigue con la app cerrada.",
                    Toast.LENGTH_LONG,
                ).show()
                pedidoEn[0] = System.currentTimeMillis()
                lanzadorSiempre.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
            }
            else -> alTerminar()
        }
    }
    /*
     * El aviso es una ventana de Android y no se va con la pantalla que lo
     * abrió (24/12/2026): si esa pantalla cambiaba mientras el conductor leía,
     * «Continuar» usaba un permiso ya sin dueño y la app se cerraba. Ahora se
     * cierra con ella, y nunca hay dos a la vez.
     */
    val mio = remember { arrayOfNulls<android.app.AlertDialog>(1) }
    DisposableEffect(Unit) {
        onDispose {
            mio[0]?.let { runCatching { it.dismiss() } }
            if (avisoAbierto === mio[0]) avisoAbierto = null
            mio[0] = null
        }
    }
    return pedir@{
        if (avisoAbierto?.isShowing == true) return@pedir
        /*
         * El aviso previo (11/12/2026): Google Play exige decir, antes del
         * diálogo de Android, que la ubicación se recoge también con la app
         * cerrada y para qué. Lo acepta cada conductor (24/12/2026): si otro
         * entra en el mismo teléfono, el permiso ya está dado, pero a él nadie
         * se lo ha dicho.
         */
        if (actividad == null || avisoDeUbicacionAceptado()) {
            lanzador.launch(permisosDeTurno())
        } else {
            mio[0] = android.app.AlertDialog.Builder(actividad)
                .setTitle("SOGATAXI usa tu ubicación")
                .setMessage(
                    "SOGATAXI recoge los datos de tu ubicación para ofrecerte las carreras que te quedan cerca, " +
                        "llevar tu puesto en el turno de tu barrio y mostrar tu taxi en el mapa a la oficina, " +
                        "a los demás conductores y al cliente que vas a recoger, " +
                        "también cuando la aplicación está cerrada o no la estás usando.\n\n" +
                        "Solo se registra mientras tienes el turno abierto. Al cerrarlo deja de enviarse.",
                )
                .setPositiveButton("Continuar") { _, _ ->
                    plataforma.guardar(AVISO_DE_UBICACION, Prefs.codigo ?: "1", false)
                    runCatching { lanzador.launch(permisosDeTurno()) }
                }
                .setNegativeButton("Ahora no") { _, _ ->
                    plataforma.guardar(AVISO_DE_UBICACION, DIJO_QUE_NO + (Prefs.codigo ?: "1"), false)
                    alTerminar()
                }
                .setNeutralButton("Política de privacidad") { _, _ ->
                    plataforma.abrirEnlace(ENLACE_DE_PRIVACIDAD)
                    alTerminar()
                }
                .setOnCancelListener { alTerminar() }
                .show()
            avisoAbierto = mio[0]
        }
    }
}

/** Quién leyó y aceptó el aviso de ubicación: el código del conductor. */
private const val AVISO_DE_UBICACION = "avisoDeUbicacionAceptado"
private const val DIJO_QUE_NO = "no:"

/** El aviso de ubicación que está en pantalla, si hay uno. Solo se toca desde el hilo principal. */
private var avisoAbierto: android.app.AlertDialog? = null

/** Si el conductor que tiene la sesión ya aceptó el aviso de ubicación. */
fun avisoDeUbicacionAceptado(): Boolean =
    plataforma.leer(AVISO_DE_UBICACION).let { it != null && it == (Prefs.codigo ?: "1") }

/** Cierra el aviso si está en pantalla. Desde el hilo principal. */
fun quitarAvisoDeUbicacion() {
    avisoAbierto?.let { runCatching { it.dismiss() } }
    avisoAbierto = null
}

/** Si leyó el aviso y tocó «Ahora no»: distinto de no habérselo mostrado nunca. */
fun avisoDeUbicacionRechazado(): Boolean =
    plataforma.leer(AVISO_DE_UBICACION) == DIJO_QUE_NO + (Prefs.codigo ?: "1")

/** La oficina le cambió el código: lo que contestó sigue valiendo. */
fun cambiarDuenoDelAvisoDeUbicacion(viejo: String, nuevo: String) {
    when (plataforma.leer(AVISO_DE_UBICACION)) {
        viejo -> plataforma.guardar(AVISO_DE_UBICACION, nuevo, false)
        DIJO_QUE_NO + viejo -> plataforma.guardar(AVISO_DE_UBICACION, DIJO_QUE_NO + nuevo, false)
    }
}

actual fun decodificarImagen(bytes: ByteArray): ImageBitmap? =
    runCatching {
        // Una foto de cámara entera ocupa decenas de megas en memoria
        // (24/12/2026): se lee ya reducida, que en el teléfono se ve igual.
        val medidas = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, medidas)
        var reduccion = 1
        while (maxOf(medidas.outWidth, medidas.outHeight) / (reduccion * 2) >= 1_400) reduccion *= 2
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = reduccion })
    }.getOrNull()?.asImageBitmap()

/** Con la pantalla de mensajes abierta, «atrás» vuelve al turno en vez de cerrar la app. */
@Composable
actual fun AlRetroceder(activo: Boolean, accion: () -> Unit) {
    androidx.activity.compose.BackHandler(enabled = activo, onBack = accion)
}
