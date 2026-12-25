package co.sogataxi.conductor

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** Cada cuánto se piden los taxis con el mapa abierto. */
private const val CADA_MS = 10_000L

/** Los colores de los carros, los mismos de `apps/driver/src/mapa/MapaDeTaxis.ts`. */
private val LEYENDA = listOf(
    Marca.disponible to "Libre",
    Marca.enCamino to "En camino",
    Marca.enElLugar to "En el lugar",
    Marca.enCurso to "En carrera",
)

/**
 * «Taxis conectados» (12/12/2026, dibujo `dibujo-mapa-taxis.html`): todos los
 * taxis con turno abierto, libres y ocupados, como carros en el mapa de
 * Sogamoso. El mapa es el mismo de la PWA, dentro de un WebView con sus
 * archivos en la aplicación (`assets/mapa`); esta pantalla pide los datos
 * con la sesión del conductor y se los pasa. Solo pide mientras está abierta.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PantallaMapaDeTaxis(alVolver: () -> Unit) {
    var datos by remember { mutableStateOf<String?>(null) }
    var libres by remember { mutableIntStateOf(-1) }
    var ocupados by remember { mutableIntStateOf(0) }
    var sinDatos by remember { mutableStateOf(false) }
    var centrar by remember { mutableIntStateOf(0) }

    val ciclo = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(Unit) {
        while (true) {
            // Con la pantalla apagada o en otra app no se pide (24/12/2026).
            if (!ciclo.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                delay(1_000)
                continue
            }
            val json = runCatching { Api.get("/v1/driver/mapa") as? JsonObject }.getOrNull()
            if (json != null) {
                val taxis = (json["taxis"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
                libres = taxis.count { it.texto("estado") == "libre" }
                ocupados = taxis.size - libres
                datos = json.toString()
                sinDatos = false
            } else {
                sinDatos = true
            }
            delay(CADA_MS)
        }
    }

    Column(Modifier.fillMaxSize().background(Marca.superficie).navigationBarsPadding()) {
        Encabezado("Taxis conectados", alVolver)
        Text(
            when {
                libres >= 0 -> buildAnnotatedString {
                    withStyle(SpanStyle(color = Marca.disponible, fontWeight = FontWeight.Bold, fontSize = 20.sp)) {
                        append(if (libres == 1) "1 libre" else "$libres libres")
                    }
                    append(" · ${if (ocupados == 1) "1 ocupado" else "$ocupados ocupados"}")
                }
                sinDatos -> buildAnnotatedString { append("Sin conexión: se vuelve a intentar sola.") }
                else -> buildAnnotatedString { append("Buscando taxis…") }
            },
            color = Marca.tinta, fontSize = 18.sp,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        )
        Box(Modifier.weight(1f).fillMaxWidth()) {
            MapaWeb(datos, centrar, Modifier.fillMaxSize())
            Surface(
                onClick = { centrar++ },
                shape = CircleShape,
                color = Marca.superficie,
                shadowElevation = 4.dp,
                modifier = Modifier.align(Alignment.BottomEnd).padding(end = 12.dp, bottom = 64.dp).size(52.dp),
            ) {
                Box(contentAlignment = Alignment.Center) { Text("◎", color = Marca.tinta, fontSize = 26.sp, modifier = Modifier.semantics { contentDescription = "Centrar en mi taxi" }) }
            }
            FlowRow(
                Modifier.align(Alignment.BottomCenter).fillMaxWidth().background(Color.White.copy(alpha = 0.92f))
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                LEYENDA.forEach { (color, texto) ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(12.dp).background(color, CircleShape))
                        Spacer(Modifier.width(6.dp))
                        Text(texto, color = Marca.tinta, fontSize = 14.sp)
                    }
                }
            }
        }
    }
}

/**
 * El mapa en sí: en Android, un WebView con `assets/mapa/mapa.html`. Cada
 * `datos` nuevo se le pasa tal cual; cada vez que sube `centrar`, se centra
 * en el propio taxi.
 */
@Composable
expect fun MapaWeb(datos: String?, centrar: Int, modifier: Modifier)
