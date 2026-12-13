package co.sogataxi.conductor

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * La campana (etapa 4, 11/12/2026).
 *
 * Para quien mire el teléfono es el botón de avisos: un toque dice «No tienes
 * avisos nuevos». Dejarla oprimida un segundo le avisa a la oficina que el
 * conductor necesita ayuda. Nada en la pantalla lo dice: solo vibra una vez y
 * queda un punto pequeño. Por eso aquí no hay textos, sonidos ni registros
 * que nombren otra cosa que «avisos».
 *
 * Sin señal no se pierde: queda guardada en el teléfono y se reintenta hasta
 * que la oficina la reciba, aunque el sistema cierre la aplicación.
 */
object Campana {
    /** Cuánto hay que dejarla oprimida. */
    const val OPRIMIDA_MS = 1_000L
    const val SIN_AVISOS = "No tienes avisos nuevos"

    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var envio: Job? = null

    /** El punto: hay un aviso por enviar, o la oficina ya lo tiene y sigue abierto. */
    private val _marcada = MutableStateFlow(pendiente() != null)
    val marcada: StateFlow<Boolean> = _marcada

    /** La dejó oprimida: vibra, se guarda y sale hacia la oficina. */
    fun oprimir() {
        plataforma.vibrar()
        if (pendiente() == null) {
            Prefs.campana = listOf(plataforma.uuid(), ahoraMs().toString(), Prefs.codigo.orEmpty()).joinToString("|")
        }
        _marcada.value = true
        enviar()
    }

    /** Lo que dice la oficina al refrescar la sesión: si su aviso sigue abierto. */
    fun desdeLaSesion(abierta: Boolean) {
        _marcada.value = abierta || pendiente() != null
        if (pendiente() != null) enviar()
    }

    /** Al arrancar el turno o la aplicación: lo que quedó guardado sin enviar sigue saliendo. */
    fun reanudar() {
        if (pendiente() == null) return
        _marcada.value = true
        enviar()
    }

    /** La oficina le cambió el código al conductor: el aviso guardado sigue siendo suyo. */
    fun cambiarDueno(viejo: String, nuevo: String) {
        val partes = Prefs.campana?.split("|") ?: return
        if (partes.getOrNull(2) != viejo) return
        Prefs.campana = listOf(partes[0], partes[1], nuevo).joinToString("|")
    }

    /** Al cerrar la sesión deja de verse; lo pendiente sale cuando su dueño vuelva a entrar. */
    fun olvidar() {
        envio?.cancel()
        envio = null
        _marcada.value = false
    }

    /** Lo que hay guardado sin enviar, si es de quien tiene la sesión. */
    private fun pendiente(): Triple<String, Long, String>? {
        val partes = Prefs.campana?.split("|") ?: return null
        val cuando = partes.getOrNull(1)?.toLongOrNull() ?: return null
        val dueno = partes.getOrNull(2).orEmpty()
        if (dueno.isNotEmpty() && Prefs.codigo != null && dueno != Prefs.codigo) return null
        return Triple(partes[0], cuando, dueno)
    }

    private fun enviar() {
        if (envio?.isActive == true) return
        envio = escena.launch {
            var espera = 3_000L
            while (true) {
                val (clave, cuando, _) = pendiente() ?: break
                if (Prefs.token == null) break
                val cuerpo = buildJsonObject {
                    put("clave", clave)
                    put("haceSeg", ((ahoraMs() - cuando) / 1000).coerceIn(0, 86_400))
                    Posicion.ultima?.let { (lat, lng) ->
                        putJsonObject("point") {
                            put("lat", lat)
                            put("lng", lng)
                        }
                    }
                }
                val llego = try {
                    Api.post("/v1/driver/avisos/campana", cuerpo)
                    true
                } catch (e: ApiError) {
                    // Sin sesión o una oficina que todavía no la conoce: insistir no sirve.
                    if (e.status == 401 || e.status == 403 || e.status == 404) {
                        Prefs.campana = null
                        _marcada.value = false
                        break
                    }
                    false
                } catch (_: Exception) {
                    false
                }
                if (llego) {
                    Prefs.campana = null
                    break
                }
                delay(espera)
                espera = (espera * 2).coerceAtMost(15_000L)
            }
        }
    }
}

/** El botón de la barra de arriba: una campana, igual de discreta que el de mensajes. */
@Composable
fun BotonDeCampana() {
    val marcada by Campana.marcada.collectAsState()
    Box(
        Modifier
            .size(44.dp)
            .semantics { contentDescription = "Avisos" }
            .pointerInput(Unit) {
                awaitEachGesture {
                    awaitFirstDown()
                    val soltada = withTimeoutOrNull(Campana.OPRIMIDA_MS) { waitForUpOrCancellation() }
                    when {
                        // Pasó el segundo con el dedo puesto.
                        soltada == null && currentEvent.changes.any { it.pressed } -> {
                            Campana.oprimir()
                            waitForUpOrCancellation()
                        }
                        soltada != null -> plataforma.mensajeBreve(Campana.SIN_AVISOS)
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(40.dp).background(Marca.sobreTinta.copy(alpha = 0.15f), RoundedCornerShape(10.dp)),
            contentAlignment = Alignment.Center,
        ) {
            // Una campana dibujada: la app no trae librería de iconos.
            Canvas(Modifier.size(22.dp)) {
                val w = size.width
                val h = size.height
                val trazo = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
                val cuerpo = Path().apply {
                    moveTo(w * 0.10f, h * 0.74f)
                    lineTo(w * 0.22f, h * 0.60f)
                    lineTo(w * 0.22f, h * 0.40f)
                    cubicTo(w * 0.22f, h * 0.04f, w * 0.78f, h * 0.04f, w * 0.78f, h * 0.40f)
                    lineTo(w * 0.78f, h * 0.60f)
                    lineTo(w * 0.90f, h * 0.74f)
                    close()
                }
                drawPath(cuerpo, Marca.sobreTinta, style = trazo)
                drawArc(
                    Marca.sobreTinta, startAngle = 20f, sweepAngle = 140f, useCenter = false,
                    topLeft = Offset(w * 0.38f, h * 0.70f), size = Size(w * 0.24f, h * 0.24f), style = trazo,
                )
            }
        }
        if (marcada) {
            // El punto: pequeño y blanco, sin color de alarma.
            Box(Modifier.align(Alignment.TopEnd).size(7.dp).background(Marca.sobreTinta, CircleShape))
        }
    }
}
