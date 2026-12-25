package co.sogataxi.conductor

import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/*
 * Los mensajes con la oficina (02/12/2026), igual que en la PWA
 * (`apps/driver/src/screens/Mensajes.tsx`): el botón de la barra de arriba
 * con su contador, la franja que baja cuando llega uno y la conversación a
 * pantalla completa.
 */

/** El botón de la barra de arriba, con lo que hay sin leer. */
@Composable
fun BotonDeMensajes(sinLeer: Int, alAbrir: () -> Unit) {
    Box(
        Modifier
            .size(44.dp)
            .semantics { contentDescription = if (sinLeer > 0) "Mensajes, $sinLeer sin leer" else "Mensajes" }
            .clickable(onClick = alAbrir),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(40.dp).background(Marca.sobreTinta.copy(alpha = 0.15f), RoundedCornerShape(10.dp)),
            contentAlignment = Alignment.Center,
        ) {
            // Un globo de conversación dibujado: la app no trae librería de iconos.
            Canvas(Modifier.size(22.dp)) {
                val trazo = Stroke(width = 2.dp.toPx())
                val alto = size.height * 0.72f
                drawRoundRect(
                    Marca.sobreTinta, topLeft = Offset(1.dp.toPx(), 1.dp.toPx()),
                    size = Size(size.width - 2.dp.toPx(), alto), cornerRadius = CornerRadius(4.dp.toPx()), style = trazo,
                )
                val cola = Path().apply {
                    moveTo(size.width * 0.22f, alto)
                    lineTo(size.width * 0.22f, size.height)
                    lineTo(size.width * 0.48f, alto)
                }
                drawPath(cola, Marca.sobreTinta, style = trazo)
            }
        }
        if (sinLeer > 0) {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .offset(x = 3.dp, y = (-3).dp)
                    .defaultMinSize(minWidth = 20.dp, minHeight = 20.dp)
                    .background(Marca.amarillo, CircleShape)
                    .padding(horizontal = 5.dp),
                contentAlignment = Alignment.Center,
            ) { Text(if (sinLeer > 99) "99+" else "$sinLeer", color = Marca.tinta, fontSize = 12.sp, fontWeight = FontWeight.Bold) }
        }
    }
}

/** Los dos botones grandes: se contesta de un toque, sin escribir al volante. */
@Composable
fun RespuestasRapidas(alElegir: (RespuestaRapida) -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        RespuestaRapida.entries.forEach { rapida ->
            OutlinedButton(
                onClick = { alElegir(rapida) },
                modifier = Modifier.weight(1f).height(56.dp),
                shape = RoundedCornerShape(14.dp),
                border = androidx.compose.foundation.BorderStroke(2.dp, Marca.tinta),
                colors = ButtonDefaults.outlinedButtonColors(containerColor = Marca.superficie, contentColor = Marca.tinta),
            ) {
                Text(
                    "${if (rapida == RespuestaRapida.ENTENDIDO) "✓" else "✕"}  ${rapida.texto}",
                    fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1,
                )
            }
        }
    }
}

/**
 * La franja que baja cuando llega un mensaje: el texto y los dos botones para
 * contestar sin abrir nada. Va debajo de la barra y empuja la pantalla, no la
 * tapa. Con una oferta en pantalla no se pinta (lo decide quien la llama).
 */
@Composable
fun FranjaDeMensaje(mensaje: Mensaje, puedeResponder: Boolean, compacta: Boolean = false, alAbrir: () -> Unit) {
    // En carrera y con pantalla baja (24/12/2026): completa dejaba la dirección
    // de recogida y «Ir con Maps» en una rendija. Se contesta al abrir.
    if (compacta) {
        Row(
            Modifier.fillMaxWidth().background(Tono.INFO.fondo).border(1.dp, Tono.INFO.borde).padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                mensaje.texto, color = Marca.tinta, fontSize = 17.sp, lineHeight = 21.sp,
                maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
            BotonPequeno(if (puedeResponder) "Contestar" else "Abrir", alPulsar = alAbrir)
        }
        return
    }
    Column(
        Modifier
            .fillMaxWidth()
            .background(Tono.INFO.fondo)
            .border(1.dp, Tono.INFO.borde)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text("Mensaje de la oficina · ${horaDelMensaje(mensaje.enviadoEn)}", color = Marca.tinta.copy(alpha = 0.75f), fontSize = 14.sp, fontWeight = FontWeight.Bold)
        Text(conEnlaces(mensaje.texto), color = Marca.tinta, fontSize = 19.sp, lineHeight = 24.sp, maxLines = 6, overflow = TextOverflow.Ellipsis)
        if (puedeResponder) {
            RespuestasRapidas { rapida ->
                // Contestar es haberlo leído.
                Mensajes.marcarLeidos()
                Mensajes.enviar(rapida = rapida)
            }
        }
        BotonPequeno("Abrir mensajes", modifier = Modifier.fillMaxWidth(), alPulsar = alAbrir)
    }
}

/** La conversación con la oficina, a pantalla completa. */
@Composable
fun PantallaMensajes(mensajes: EstadoMensajes, alVolver: () -> Unit) {
    val visible by Mensajes.visible.collectAsState()
    var texto by remember { mutableStateOf("") }
    val lista = mensajes.lista
    val posicion = rememberLazyListState()

    // Con esta pantalla abierta y la app a la vista, lo que llega se está
    // viendo: queda leído. Con el teléfono bloqueado, no.
    LaunchedEffect(mensajes.sinLeer, visible) {
        if (visible && mensajes.sinLeer > 0) Mensajes.marcarLeidos()
    }
    // También al salir el teclado (24/12/2026): achicaba la lista y escondía lo último.
    val alto by remember { derivedStateOf { posicion.layoutInfo.viewportSize.height } }
    LaunchedEffect(lista.size, alto) {
        if (lista.isNotEmpty()) posicion.scrollToItem(lista.size - 1)
    }

    val enviar = {
        if (texto.isNotBlank()) {
            Mensajes.enviar(texto = texto)
            texto = ""
        }
    }

    Column(Modifier.fillMaxSize().background(Marca.fondo).imePadding().navigationBarsPadding()) {
        Row(
            Modifier.fillMaxWidth().background(Marca.superficie).padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier.size(48.dp).clip(RoundedCornerShape(10.dp)).semantics { contentDescription = "Volver" }.clickable(onClick = alVolver),
                contentAlignment = Alignment.Center,
            ) { Text("←", color = Marca.tinta, fontSize = 26.sp, fontWeight = FontWeight.Bold) }
            Text("Mensajes con la oficina", color = Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold)
        }

        if (lista.isEmpty()) {
            Box(Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.TopCenter) {
                Text("Todavía no hay mensajes. Los de la oficina aparecen aquí.", color = Marca.apagado, fontSize = 16.sp)
            }
        } else {
            LazyColumn(
                Modifier.weight(1f).fillMaxWidth(),
                state = posicion,
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(lista, key = { it.id }) { Globo(it) }
            }
        }

        if (mensajes.puedeEscribir) {
            Column(
                Modifier.fillMaxWidth().background(Marca.superficie).padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                RespuestasRapidas { Mensajes.enviar(rapida = it) }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = texto,
                        onValueChange = { texto = it.take(Mensajes.MAXIMO) },
                        placeholder = { Text("Escribir a la oficina", fontSize = 17.sp) },
                        modifier = Modifier.weight(1f),
                        maxLines = 3,
                        colors = coloresDeCampo(),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { enviar() }),
                    )
                    Spacer(Modifier.width(8.dp))
                    Button(
                        onClick = enviar,
                        enabled = texto.isNotBlank(),
                        modifier = Modifier.height(56.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = Marca.tinta, contentColor = Marca.sobreTinta),
                    ) { Text("Enviar", fontSize = 16.sp, fontWeight = FontWeight.Bold) }
                }
            }
        } else {
            Text(
                "Para escribirle a la oficina abre tu turno. Aquí puedes leer lo que te dejaron.",
                color = Marca.apagado, fontSize = 16.sp,
                modifier = Modifier.fillMaxWidth().background(Marca.superficie).padding(16.dp),
            )
        }
    }
}

@Composable
private fun Globo(m: Mensaje) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (m.deLaOficina) Arrangement.Start else Arrangement.End) {
        Column(
            Modifier
                .widthIn(max = 300.dp)
                .background(if (m.deLaOficina) Marca.superficie else Marca.doradoClaro, RoundedCornerShape(14.dp))
                .padding(horizontal = 12.dp, vertical = 8.dp),
        ) {
            Text(conEnlaces(m.texto), color = Marca.tinta, fontSize = 18.sp, lineHeight = 23.sp)
            Text(
                when {
                    m.deLaOficina -> "Oficina · ${horaDelMensaje(m.enviadoEn)}"
                    m.fallido != null -> horaDelMensaje(m.enviadoEn)
                    m.enCola -> "${horaDelMensaje(m.enviadoEn)} · sin señal, sale al reconectar"
                    else -> "${horaDelMensaje(m.enviadoEn)} · enviado"
                },
                color = Marca.apagado, fontSize = 13.sp,
            )
            // La oficina lo rechazó al salir de la cola (03/12/2026), como la PWA.
            m.fallido?.let { motivo ->
                Text(
                    "No se envió: $motivo",
                    color = Marca.rojo, fontSize = 15.sp, fontWeight = FontWeight.Medium,
                )
                BotonPequeno("Quitar", gris = true) { Mensajes.descartarFallido(m.id) }
            }
        }
    }
}

/** Lo que en un mensaje es un enlace: desde http(s):// hasta el primer espacio. */
private val ENLACE = Regex("""https?://[^\s<>"]+""")

/**
 * Los enlaces de un mensaje se pueden tocar (13/12/2026): la oficina mandaba
 * el de la descarga de la app y el conductor lo veía, pero no podía abrirlo.
 * Van subrayados, como los demás enlaces de la app, y abren el navegador.
 */
@Composable
private fun conEnlaces(texto: String): AnnotatedString = remember(texto) {
    buildAnnotatedString {
        var desde = 0
        for (hallado in ENLACE.findAll(texto)) {
            // El punto o la coma que cierran la frase no son parte del enlace.
            val enlace = hallado.value.trimEnd('.', ',', ';', ':', '!', '?', ')', '»')
            val inicio = hallado.range.first
            append(texto.substring(desde, inicio))
            withLink(
                LinkAnnotation.Clickable(
                    tag = "enlace",
                    styles = TextLinkStyles(SpanStyle(fontWeight = FontWeight.Bold, textDecoration = TextDecoration.Underline)),
                ) { plataforma.abrirEnlace(enlace) },
            ) { append(enlace) }
            desde = inicio + enlace.length
        }
        append(texto.substring(desde))
    }
}
