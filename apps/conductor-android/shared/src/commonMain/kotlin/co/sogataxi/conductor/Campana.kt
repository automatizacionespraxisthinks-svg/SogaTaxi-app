package co.sogataxi.conductor

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * La campana (etapa 4, 11/12/2026).
 *
 * Para quien mire el teléfono es el botón de avisos: un toque dice «No tienes
 * avisos nuevos». Dejarla oprimida un segundo le avisa a la oficina que el
 * conductor necesita ayuda. En la pantalla del turno solo vibra una vez y
 * queda un punto pequeño.
 *
 * No es una función oculta (24/12/2026, Google Play no las acepta): cada
 * conductor la lee antes de abrir su primer turno (`ExplicarCampana`), la
 * vuelve a encontrar en «Revisar mi teléfono», el lector de pantalla la dice
 * y está en la política de privacidad.
 *
 * Sin señal no se pierde: queda guardada en el teléfono y se reintenta hasta
 * que la oficina la reciba, aunque el sistema cierre la aplicación.
 */
object Campana {
    /** Cuánto hay que dejarla oprimida. */
    const val OPRIMIDA_MS = 1_000L
    private const val UN_DIA_MS = 86_400_000L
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
        // De hace más de un día ya no le sirve a nadie, y mandaría a buscarlo hoy.
        if (ahoraMs() - cuando > UN_DIA_MS) {
            Prefs.campana = null
            return null
        }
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
                    Posicion.reciente()?.let { (lat, lng) ->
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
                    // Una oficina que todavía no la conoce: insistir no sirve.
                    if (e.status == 404) {
                        Prefs.campana = null
                        _marcada.value = false
                        break
                    }
                    // Sin sesión (24/12/2026): se deja de insistir, pero no se
                    // borra. Sale en cuanto la sesión vuelva a servir; antes se
                    // perdía sin que nadie lo supiera.
                    if (e.status == 401 || e.status == 403) break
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
            .size(48.dp)
            .semantics {
                contentDescription = "Avisos y ayuda"
                role = Role.Button
                onClick("Ver avisos") { plataforma.mensajeBreve(Campana.SIN_AVISOS); true }
                onLongClick("Pedir ayuda a la oficina") { Campana.oprimir(); true }
            }
            .pointerInput(Unit) {
                awaitEachGesture {
                    awaitFirstDown()
                    // Soltar, salirse del botón y cumplir el segundo son tres cosas
                    // distintas (24/12/2026): antes, pasar el dedo por encima y
                    // seguir de largo contaba como haberla dejado oprimida.
                    var soltada = false
                    val cumplioElSegundo = withTimeoutOrNull(Campana.OPRIMIDA_MS) {
                        soltada = waitForUpOrCancellation() != null
                        true
                    } == null
                    if (cumplioElSegundo) {
                        Campana.oprimir()
                        waitForUpOrCancellation()
                    } else if (soltada) {
                        plataforma.mensajeBreve(Campana.SIN_AVISOS)
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(40.dp).background(Marca.sobreTinta.copy(alpha = 0.15f), RoundedCornerShape(10.dp)),
            contentAlignment = Alignment.Center,
        ) {
            DibujoDeCampana(22.dp)
        }
        if (marcada) {
            // El punto: pequeño y blanco, sin color de alarma.
            Box(Modifier.align(Alignment.TopEnd).size(7.dp).background(Marca.sobreTinta, CircleShape))
        }
    }
}

/** Una campana dibujada: la app no trae librería de iconos. */
@Composable
private fun DibujoDeCampana(tamano: Dp) {
    Canvas(Modifier.size(tamano)) {
        val w = size.width
        val h = size.height
        val trazo = Stroke(width = w / 11f, cap = StrokeCap.Round, join = StrokeJoin.Round)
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

private const val CAMPANA_EXPLICADA = "campanaExplicada"

/** Si este conductor todavía no ha leído para qué sirve la campana. */
fun campanaPorExplicar(): Boolean = plataforma.leer(CAMPANA_EXPLICADA) != Prefs.codigo.orEmpty()

/** Lo que hace la campana, dicho completo: el toque, el segundo y lo que se nota. */
@Composable
fun TextoDeLaCampana() {
    Text(
        "Si necesitas ayuda, deja oprimida la campana un segundo. La oficina recibe el aviso con tu ubicación.",
        color = Marca.tinta, fontSize = 18.sp, lineHeight = 24.sp,
    )
    Text(
        "El teléfono vibra una vez y en la campana queda un punto pequeño. Un toque corto no envía nada.",
        color = Marca.apagado, fontSize = 16.sp, lineHeight = 22.sp,
    )
}

/** Una vez por conductor, antes de abrir su primer turno (24/12/2026). */
@Composable
fun ExplicarCampana(alEntender: () -> Unit) {
    Column(
        Modifier.fillMaxSize().background(Marca.fondo).verticalScroll(rememberScrollState())
            .navigationBarsPadding().padding(horizontal = 20.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Box(Modifier.size(72.dp).background(Marca.tinta, RoundedCornerShape(18.dp)), contentAlignment = Alignment.Center) {
                DibujoDeCampana(42.dp)
            }
        }
        Text("La campana pide ayuda", color = Marca.tinta, fontSize = 28.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold)
        Text("Con el turno abierto, está arriba a la derecha.", color = Marca.tinta, fontSize = 18.sp, lineHeight = 24.sp)
        TextoDeLaCampana()
        Text(
            "Puedes volver a leerlo en Menú › Revisar mi teléfono.",
            color = Marca.apagado, fontSize = 16.sp, lineHeight = 22.sp,
        )
        BotonGrande("Entendido") {
            plataforma.guardar(CAMPANA_EXPLICADA, Prefs.codigo.orEmpty())
            alEntender()
        }
    }
}
