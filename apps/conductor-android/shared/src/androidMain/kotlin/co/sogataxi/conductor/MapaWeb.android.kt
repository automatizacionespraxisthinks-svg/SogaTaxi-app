package co.sogataxi.conductor

import android.annotation.SuppressLint
import android.content.Context
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import org.json.JSONObject
import java.io.ByteArrayInputStream

/**
 * El mapa de taxis en un WebView (12/12/2026). Los archivos viven en
 * `assets/mapa` (los arma `pnpm --filter @tax/driver build:mapa-android`) y
 * se sirven desde una dirección inventada, `https://mapa.sogataxi.local/`,
 * que nunca sale a internet: así el mapa funciona como en un sitio web
 * normal (módulos y trabajador) sin librerías nuevas en la aplicación. Las
 * teselas no se piden por trozos: este WebView no acepta respuestas
 * parciales servidas así, y el mapa lee el archivo entero una vez.
 */
private const val ORIGEN = "mapa.sogataxi.local"

private val TIPOS = mapOf(
    "html" to "text/html",
    "js" to "text/javascript",
    "mjs" to "text/javascript",
    "css" to "text/css",
    "pbf" to "application/x-protobuf",
    "pmtiles" to "application/octet-stream",
)

private class Archivos(private val contexto: Context) : WebViewClient() {
    var alCargar: (() -> Unit)? = null
    var alCaerse: (() -> Unit)? = null

    override fun shouldInterceptRequest(vista: WebView, pedido: WebResourceRequest): WebResourceResponse? {
        val url = pedido.url
        if (url.host != ORIGEN) return WebResourceResponse("text/plain", "utf-8", 403, "Prohibido", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        val ruta = android.net.Uri.decode(url.path.orEmpty()).trimStart('/')
        // Con null el WebView la buscaba en la red (13/12/2026): se niega aquí.
        if (ruta.contains("..")) return WebResourceResponse("text/plain", "utf-8", 403, "Prohibido", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        val tipo = TIPOS[ruta.substringAfterLast('.', "")] ?: "application/octet-stream"
        val archivo = "mapa/$ruta"
        return try {
            WebResourceResponse(tipo, null, 200, "OK", emptyMap(), contexto.assets.open(archivo))
        } catch (_: Exception) {
            WebResourceResponse("text/plain", "utf-8", 404, "No existe", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }
    }

    override fun shouldOverrideUrlLoading(vista: WebView, pedido: WebResourceRequest): Boolean = true

    /**
     * El motor del mapa se cayó, casi siempre por falta de memoria
     * (24/12/2026). Si no se atiende, Android cierra la aplicación entera, con
     * el turno abierto.
     */
    override fun onRenderProcessGone(vista: WebView, detalle: RenderProcessGoneDetail): Boolean {
        alCaerse?.invoke()
        return true
    }

    override fun onPageFinished(vista: WebView, url: String?) {
        alCargar?.invoke()
    }
}

private class EstadoDelMapa {
    var vista: WebView? = null
    var cargado = false
    var ultimo: String? = null

    fun poner(datos: String?) {
        ultimo = datos
        val v = vista ?: return
        if (!cargado || datos == null) return
        v.evaluateJavascript("window.mapaSogataxi && window.mapaSogataxi.poner(${JSONObject.quote(datos)})", null)
    }
}

@Composable
actual fun MapaWeb(datos: String?, centrar: Int, modifier: Modifier) {
    var intento by remember { mutableIntStateOf(0) }
    var caido by remember { mutableStateOf(false) }
    if (caido) {
        Column(
            modifier.background(Marca.superficie).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        ) {
            Text("El mapa no se pudo abrir", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
            Text("Tu turno sigue igual y recibes carreras como siempre.", color = Marca.tinta, fontSize = 17.sp)
            BotonSecundario("Intentar de nuevo") {
                intento++
                caido = false
            }
        }
        return
    }
    key(intento) { VistaDelMapa(datos, centrar, modifier, alCaerse = { caido = true }) }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun VistaDelMapa(datos: String?, centrar: Int, modifier: Modifier, alCaerse: () -> Unit) {
    val estado = remember { EstadoDelMapa() }
    val contextoDeAqui = LocalContext.current
    // El teléfono puede no tener WebView, o estarlo actualizando: crear uno lanza una excepción.
    val creado = remember { runCatching { WebView(contextoDeAqui) }.getOrNull() }
    if (creado == null) {
        LaunchedEffect(Unit) { alCaerse() }
        return
    }
    AndroidView(
        modifier = modifier,
        factory = { contexto ->
            creado.apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                val archivos = Archivos(contexto)
                archivos.alCargar = {
                    estado.cargado = true
                    estado.poner(estado.ultimo)
                }
                archivos.alCaerse = {
                    estado.vista = null
                    alCaerse()
                }
                webViewClient = archivos
                estado.vista = this
                loadUrl("https://$ORIGEN/mapa.html")
            }
        },
        onRelease = { it.destroy() },
    )
    LaunchedEffect(datos) { estado.poner(datos) }
    LaunchedEffect(centrar) {
        if (centrar > 0) estado.vista?.evaluateJavascript("window.mapaSogataxi && window.mapaSogataxi.centrar()", null)
    }
}
