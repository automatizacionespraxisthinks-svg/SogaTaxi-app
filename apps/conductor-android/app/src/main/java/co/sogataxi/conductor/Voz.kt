package co.sogataxi.conductor

import android.content.Context
import android.media.AudioAttributes
import android.os.Bundle
import android.speech.tts.TextToSpeech
import java.util.Locale

/**
 * La voz de la oferta (etapa 3, 11/12/2026): dice el barrio y la distancia
 * («Carrera en El Sol, a 450 metros») para que el conductor decida sin mirar
 * el teléfono. Usa la voz que trae Android, sin internet.
 *
 * Va por el canal de ALARMA, como el sonido de la oferta: se oye con el
 * teléfono en silencio de notificaciones y respeta el volumen de alarma.
 *
 * Nunca frena la oferta: si el teléfono no tiene voz en español, o el motor
 * de voz tarda en arrancar, la oferta se ve y suena igual, solo que sin voz.
 * La dirección no se dice nunca: va en altavoz y la oye quien esté cerca.
 */
object Voz {
    private var motor: TextToSpeech? = null
    private var lista = false
    private var pendiente: String? = null

    private val comoAlarma: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    /** Al abrir el turno: el motor de voz tarda uno o dos segundos en estar listo. */
    fun preparar(context: Context) {
        if (motor != null) return
        val app = context.applicationContext
        runCatching {
            // Algunos teléfonos avisan el resultado dentro del mismo constructor,
            // cuando `motor` todavía no tiene la instancia (13/12/2026): antes eso
            // dejaba guardado un motor muerto y la voz no volvía en todo el turno.
            var enEspera: Int? = null
            var creado: TextToSpeech? = null
            creado = TextToSpeech(app) { estado ->
                val tts = creado
                if (tts == null) enEspera = estado else alIniciar(tts, estado)
            }
            motor = creado
            enEspera?.let { alIniciar(creado, it) }
        }.onFailure {
            Diagnostico.evento("No arrancó la voz: ${it.javaClass.simpleName}")
            soltar()
        }
    }

    private fun alIniciar(tts: TextToSpeech, estado: Int) {
        if (motor !== tts) return
        if (estado != TextToSpeech.SUCCESS) {
            Diagnostico.evento("El teléfono no tiene voz para las ofertas")
            soltar()
            return
        }
        // Español de Colombia; si no está, el de Estados Unidos o el que haya.
        val idioma = listOf("es-CO", "es-US", "es-MX", "es-ES", "es").map(Locale::forLanguageTag)
            .firstOrNull { tts.isLanguageAvailable(it) >= TextToSpeech.LANG_AVAILABLE }
        if (idioma == null) {
            Diagnostico.evento("El teléfono no tiene voz en español")
            soltar()
            return
        }
        tts.language = idioma
        tts.setAudioAttributes(comoAlarma)
        tts.setSpeechRate(0.95f)
        lista = true
        pendiente?.let { decirAhora(it) }
        pendiente = null
    }

    fun decir(context: Context, frase: String) {
        if (!lista) {
            // Todavía arrancando: se dice en cuanto esté lista.
            pendiente = frase
            preparar(context)
            return
        }
        if (decirAhora(frase)) return
        // El motor de voz se murió (Android lo cierra para ahorrar memoria,
        // 24/12/2026): se arma otro y la frase se dice al estar listo. Antes la
        // voz se quedaba muda hasta cerrar el turno.
        soltar()
        pendiente = frase
        preparar(context)
    }

    /** Devuelve si el motor de voz aceptó la frase. */
    private fun decirAhora(frase: String): Boolean =
        runCatching { motor?.speak(frase, TextToSpeech.QUEUE_FLUSH, Bundle(), "oferta") }
            .onFailure { Diagnostico.evento("No pudo hablar: ${it.message}") }
            .getOrNull() == TextToSpeech.SUCCESS

    fun callar() {
        pendiente = null
        runCatching { motor?.stop() }
    }

    /** Al cerrar el turno. */
    fun soltar() {
        lista = false
        pendiente = null
        runCatching { motor?.shutdown() }
        motor = null
    }
}
