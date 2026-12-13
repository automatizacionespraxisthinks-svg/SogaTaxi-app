package co.sogataxi.conductor

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * La app se actualiza sola en el APK de la descarga directa (13/12/2026).
 *
 * Antes «Actualizar» abría el APK en el navegador: el conductor tenía que
 * encontrar el archivo descargado y abrirlo, y ahí se perdía. Ahora la app lo
 * baja, lo entrega al instalador de Android y este pregunta «¿Quieres
 * actualizar?». El conductor solo toca «Actualizar».
 *
 * Android no deja instalar nada sin que el conductor lo confirme, y solo
 * acepta la versión nueva si viene firmada con la misma clave que la
 * instalada: un APK cambiado en el camino no se instala.
 */
object Instalador {
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var trabajo: Job? = null

    fun puedeInstalar(app: Context): Boolean = app.packageManager.canRequestPackageInstalls()

    fun instalar(app: Context, enlace: String) {
        if (trabajo?.isActive == true) return
        if (!enlace.startsWith("https://") && !(BuildConfig.DEBUG && enlace.startsWith("http://"))) {
            Actualizacion.marcar(Descarga.Fallo("El enlace de la versión nueva no es válido. Avisa a la oficina."))
            return
        }
        if (!puedeInstalar(app)) {
            // La primera vez: Android pide permitir que SOGATAXI instale
            // actualizaciones. Al volver, `Actualizacion.alVolver` sigue solo.
            Actualizacion.marcar(Descarga.FaltaPermiso)
            runCatching {
                app.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
            return
        }
        trabajo = escena.launch {
            try {
                Actualizacion.marcar(Descarga.Bajando(0))
                val archivo = File(app.cacheDir, "actualizacion.apk")
                withContext(Dispatchers.IO) { descargar(enlace, archivo) }
                // Solo la misma app: un enlace equivocado no instala otra cosa.
                val paquete = app.packageManager.getPackageArchiveInfo(archivo.path, 0)?.packageName
                if (paquete != app.packageName) {
                    archivo.delete()
                    Diagnostico.evento("La descarga no es SOGATAXI: $paquete")
                    Actualizacion.marcar(Descarga.Fallo("Lo que se descargó no es la app de SOGATAXI. Avisa a la oficina."))
                    return@launch
                }
                withContext(Dispatchers.IO) { entregarAlInstalador(app, archivo) }
                Actualizacion.marcar(Descarga.Instalando)
            } catch (e: Exception) {
                Diagnostico.evento("No se pudo actualizar: ${e.javaClass.simpleName} ${e.message}")
                Actualizacion.marcar(Descarga.Fallo("No se pudo descargar la versión nueva. Revisa la señal y toca «Actualizar» otra vez."))
            }
        }
    }

    private fun descargar(enlace: String, destino: File) {
        val conexion = URL(enlace).openConnection() as HttpURLConnection
        conexion.connectTimeout = 20_000
        conexion.readTimeout = 30_000
        try {
            if (conexion.responseCode != 200) error("HTTP ${conexion.responseCode}")
            val total = conexion.contentLengthLong
            var leidos = 0L
            var avisado = -1
            conexion.inputStream.use { entrada ->
                destino.outputStream().use { salida ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = entrada.read(buffer)
                        if (n < 0) break
                        salida.write(buffer, 0, n)
                        leidos += n
                        val porciento = if (total > 0) (leidos * 100 / total).toInt() else null
                        if (porciento == null || porciento != avisado) {
                            avisado = porciento ?: avisado
                            Actualizacion.marcar(Descarga.Bajando(porciento))
                        }
                    }
                }
            }
            if (total > 0 && leidos != total) error("Descarga incompleta")
        } finally {
            conexion.disconnect()
        }
    }

    private fun entregarAlInstalador(app: Context, archivo: File) {
        val instalador = app.packageManager.packageInstaller
        val parametros = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(app.packageName)
            setSize(archivo.length())
        }
        val id = instalador.createSession(parametros)
        instalador.openSession(id).use { sesion ->
            archivo.inputStream().use { entrada ->
                sesion.openWrite("sogataxi.apk", 0, archivo.length()).use { salida ->
                    entrada.copyTo(salida)
                    sesion.fsync(salida)
                }
            }
            // Android llena el resultado en el intent: por eso es mutable.
            val banderas = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val aviso = PendingIntent.getBroadcast(app, id, Intent(app, InstaladorReceiver::class.java), banderas)
            sesion.commit(aviso.intentSender)
        }
        archivo.delete()
    }
}

/** Lo que contesta el instalador de Android. */
class InstaladorReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (val estado = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                // La pantalla «¿Quieres actualizar?» de Android.
                @Suppress("DEPRECATION")
                val confirmar = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirmar == null) {
                    Actualizacion.marcar(Descarga.Fallo("Android no abrió el instalador. Toca «Actualizar» otra vez."))
                    return
                }
                runCatching { context.startActivity(confirmar.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    .onFailure { Actualizacion.marcar(Descarga.Fallo("Android no abrió el instalador. Toca «Actualizar» otra vez.")) }
            }
            // Instalada: Android cierra esta versión y abre la nueva; no hay nada que hacer.
            PackageInstaller.STATUS_SUCCESS -> Actualizacion.marcar(Descarga.Quieta)
            // Tocó «Cancelar» en el instalador: el botón vuelve a servir.
            PackageInstaller.STATUS_FAILURE_ABORTED -> Actualizacion.marcar(Descarga.Quieta)
            else -> {
                val detalle = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
                Diagnostico.evento("El instalador falló ($estado): $detalle")
                Actualizacion.marcar(
                    Descarga.Fallo(
                        if (estado == PackageInstaller.STATUS_FAILURE_CONFLICT || estado == PackageInstaller.STATUS_FAILURE_INCOMPATIBLE) {
                            "Android no dejó instalar encima. Avisa a la oficina."
                        } else {
                            "No se pudo instalar la versión nueva. Toca «Actualizar» otra vez."
                        },
                    ),
                )
            }
        }
    }
}
