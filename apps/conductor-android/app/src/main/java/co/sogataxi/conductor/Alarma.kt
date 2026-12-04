package co.sogataxi.conductor

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/**
 * El sonido de una oferta: el de SogaTaxi («pi-pi» de bocina y una
 * campanita, `res/raw/oferta_sogataxi.wav`, hecho con
 * `apps/driver/scripts/generar-sonido.mjs`), con vibración, durante tres
 * segundos (28/11/2026; fueron dos desde el 26/11). Si el archivo fallara, suena la alarma del teléfono.
 *
 * Hasta el 26/11/2026 sonaba en bucle hasta que el conductor contestara o la
 * oferta venciera; con tantas carreras llegando, cansaba. La oferta sigue en
 * pantalla después de callarse.
 *
 * Va por el canal de ALARMA (USAGE_ALARM), no el de notificaciones: suena
 * con el teléfono en silencio de notificaciones y respeta solo el volumen de
 * alarma. Es lo que la PWA no podía hacer.
 *
 * Desde el 04/12/2026:
 *  - La vibración va primero y también como ALARMA. Antes salía sin tipo
 *    («desconocida») y Android podía callarla con el teléfono en silencio o
 *    en «No molestar», que deja pasar las alarmas.
 *  - El sonido se prepara sin frenar: antes `prepare()` detenía todo hasta
 *    tener el archivo listo, y la vibración salía 1,2 s tarde (medido en el
 *    emulador).
 */
object Alarma {
    private var reproductor: MediaPlayer? = null
    private var vibrador: Vibrator? = null
    private var sonando = false

    /** Cuánto suena y vibra cada oferta. */
    private const val DURACION_MS = 3_000L
    private val reloj = Handler(Looper.getMainLooper())
    private val alVencer = Runnable { callar() }

    private val comoAlarma: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    fun sonar(context: Context) {
        if (sonando) return
        sonando = true
        reloj.removeCallbacks(alVencer)
        vibrar(context)
        val propio = Uri.parse("android.resource://${context.packageName}/${R.raw.oferta_sogataxi}")
        reproducir(context, propio, enBucle = false) {
            // El propio no sirvió: la alarma del teléfono, en bucle hasta que el reloj la calle.
            val delTelefono = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            delTelefono?.let { reproducir(context, it, enBucle = true) {} }
        }
        reloj.postDelayed(alVencer, DURACION_MS)
    }

    /** Al ritmo del sonido: los dos «pi-pi» de la bocina y un golpe largo. Una sola vez. */
    private fun vibrar(context: Context) {
        val v = if (Build.VERSION.SDK_INT >= 31) {
            context.getSystemService(VibratorManager::class.java).defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Vibrator::class.java)
        }
        vibrador = v
        val patron = VibrationEffect.createWaveform(longArrayOf(0, 160, 100, 300, 320, 160, 100, 300, 220, 900), -1)
        runCatching {
            if (Build.VERSION.SDK_INT >= 33) {
                v?.vibrate(patron, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM))
            } else {
                @Suppress("DEPRECATION")
                v?.vibrate(patron, comoAlarma)
            }
        }.onFailure { Diagnostico.evento("No pudo vibrar: ${it.message}") }
    }

    /** Prepara el sonido sin frenar el hilo; si falla, `siFalla`. */
    private fun reproducir(context: Context, uri: Uri, enBucle: Boolean, siFalla: () -> Unit) {
        val mp = MediaPlayer()
        reproductor = mp
        val fallar = { motivo: String? ->
            Diagnostico.evento("No pudo sonar $uri: $motivo")
            runCatching { mp.release() }
            if (reproductor === mp) reproductor = null
            if (sonando) siFalla()
        }
        runCatching {
            mp.setAudioAttributes(comoAlarma)
            mp.setDataSource(context, uri)
            mp.isLooping = enBucle
            mp.setOnPreparedListener {
                // Ya se calló (la oferta se contestó) mientras se preparaba.
                if (reproductor === mp && sonando) it.start() else runCatching { it.release() }
            }
            mp.setOnErrorListener { _, que, extra ->
                fallar("error $que/$extra")
                true
            }
            mp.prepareAsync()
        }.onFailure { fallar(it.message) }
    }

    fun callar() {
        sonando = false
        reloj.removeCallbacks(alVencer)
        // Por separado: mientras se prepara, `isPlaying` puede fallar y el release no se saltaría.
        reproductor?.let { mp ->
            runCatching { if (mp.isPlaying) mp.stop() }
            runCatching { mp.release() }
        }
        reproductor = null
        vibrador?.cancel()
        vibrador = null
    }
}
