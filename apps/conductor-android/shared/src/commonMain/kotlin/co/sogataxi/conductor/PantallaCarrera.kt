package co.sogataxi.conductor

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * El color de cada estado vivo, el mismo del panel (`BANDA_DE_ESTADO`):
 * azul en camino, morado en el lugar, azul petróleo en curso. La franja de
 * arriba y el botón principal llevan el mismo.
 */
fun colorDelEstado(estado: EstadoCarrera): Color = when (estado) {
    EstadoCarrera.ASSIGNED -> Marca.enCamino
    EstadoCarrera.DRIVER_ARRIVED -> Marca.enElLugar
    EstadoCarrera.IN_PROGRESS -> Marca.enCurso
}

private fun tituloDe(estado: EstadoCarrera): String = when (estado) {
    EstadoCarrera.ASSIGNED -> "En camino a recoger"
    EstadoCarrera.DRIVER_ARRIVED -> "En el lugar"
    EstadoCarrera.IN_PROGRESS -> "En curso"
}

/** Los motivos de `MOTIVOS_CANCELACION_CONDUCTOR` (packages/shared/src/domain/cancelacion.ts). */
private val MOTIVOS = listOf(
    "falla_mecanica" to "Falla mecánica o pinchazo",
    "accidente" to "Accidente o problema en la vía",
    "emergencia" to "Emergencia personal o de salud",
    "cliente_no_aparece" to "El cliente no aparece o no contesta",
    "otro" to "Otro motivo",
)

/**
 * El letrero del cambio de dirección: dorado («para revisar»; el rojo es
 * solo para alertas), con la dirección nueva en grande y la de antes tachada,
 * o con la indicación nueva. Se queda hasta que el conductor toque «Entendido».
 */
@Composable
private fun LetreroDeCambio(cambio: CambioDireccion, carrera: Carrera, alEntender: () -> Unit) {
    Column(
        Modifier.fillMaxWidth()
            .background(Marca.doradoClaro, RoundedCornerShape(14.dp))
            .border(2.dp, Marca.dorado, RoundedCornerShape(14.dp)),
    ) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
            Text(
                if (cambio.esDireccion) "El cliente cambió la dirección" else "Nueva indicación del cliente",
                color = Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold,
            )
            if (cambio.esDireccion) {
                Text(carrera.recogida, color = Marca.tinta, fontSize = 26.sp, fontWeight = FontWeight.Bold, lineHeight = 30.sp)
                carrera.referencia?.let { Text(it, color = Marca.tinta.copy(alpha = 0.8f), fontSize = 18.sp) }
                cambio.antes?.let {
                    Text(
                        "Antes: $it", color = Marca.apagado, fontSize = 15.sp,
                        textDecoration = androidx.compose.ui.text.style.TextDecoration.LineThrough,
                    )
                }
            } else {
                Text(cambio.nuevo, color = Marca.tinta, fontSize = 26.sp, fontWeight = FontWeight.Bold, lineHeight = 30.sp)
            }
        }
        Button(
            onClick = alEntender,
            modifier = Modifier.fillMaxWidth().height(60.dp),
            shape = RoundedCornerShape(bottomStart = 12.dp, bottomEnd = 12.dp),
            colors = ButtonDefaults.buttonColors(containerColor = Marca.dorado, contentColor = Color.White),
        ) {
            Text("Entendido", fontSize = 20.sp, fontWeight = FontWeight.Bold)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PantallaCarrera(sesion: EstadoSesion) {
    val carrera = sesion.carrera ?: return
    val estado = sesion.estadoCarrera
    var cancelando by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize()) {
        // La banda: el estado se reconoce por el color antes de leerlo.
        // Si el código no cabe al lado, baja entero (24/12/2026): se partía en dos.
        FlowRow(
            Modifier.fillMaxWidth().background(colorDelEstado(estado)).padding(horizontal = 20.dp, vertical = 14.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(tituloDe(estado), color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
            Text(
                carrera.codigo, color = Color.White.copy(alpha = 0.85f), fontSize = 14.sp, maxLines = 1, softWrap = false,
                modifier = Modifier.align(Alignment.CenterVertically),
            )
        }

        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // El cliente cambió la dirección o agregó una indicación (30/11/2026).
            // Con el pasajero a bordo ya no importa.
            var leido by remember { mutableStateOf<String?>(null) }
            val cambio = Sesion.cambioPendiente(carrera)?.takeIf { it.id != leido }
            if (cambio != null && estado != EstadoCarrera.IN_PROGRESS) {
                LetreroDeCambio(cambio, carrera) {
                    leido = cambio.id
                    Sesion.cambioLeido(cambio.id)
                }
            }

            // Recoger: la dirección en grande, como la dijo el cliente.
            Column {
                Text(
                    if (estado == EstadoCarrera.IN_PROGRESS) "Recogido en" else "Recoger en",
                    color = Marca.apagado, fontSize = 14.sp,
                )
                Text(carrera.recogida, color = Marca.tinta, fontSize = 30.sp, fontWeight = FontWeight.Bold, lineHeight = 34.sp)
                carrera.referencia?.let { Text(it, color = Marca.tinta.copy(alpha = 0.8f), fontSize = 20.sp) }
                // Qué tan fiable es el punto, con las palabras de la PWA (03/12/2026).
                if (estado != EstadoCarrera.IN_PROGRESS && (!carrera.tienePunto || carrera.aproximado)) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        if (!carrera.tienePunto) "Sin punto en el mapa" else "Punto aproximado",
                        color = Marca.naranja, fontSize = 17.sp, fontWeight = FontWeight.Bold,
                    )
                    Text(
                        if (!carrera.tienePunto) {
                            "El cliente no compartió su ubicación: Maps y Waze buscarán la dirección escrita. Si no la encuentras, llámalo."
                        } else {
                            "Salió de la dirección escrita, no de la ubicación del cliente. Guíate también por la referencia."
                        },
                        color = Marca.tinta, fontSize = 15.sp,
                    )
                }
            }

            if (estado == EstadoCarrera.ASSIGNED && carrera.tienePunto) {
                sesion.metrosALaRecogida?.let { metros ->
                    val texto = if (metros <= sesion.radioLlegada) "Estás en el lugar" else if (metros < 1000) "A $metros m" else "A ${unDecimal(metros / 1000.0)} km"
                    Text(texto, color = Marca.tinta, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                }
            }

            if (estado != EstadoCarrera.IN_PROGRESS) {
                Mapas.enlaces(carrera)?.let { enlaces ->
                    BotonDeMapa("Ir con Maps", Color.White, Color(0xFF202124)) { plataforma.abrirEnlace(enlaces.maps) }
                    BotonDeMapa("Ir con Waze", Color(0xFF33CCFF), Color(0xFF0B1B26)) { plataforma.abrirEnlace(enlaces.waze) }
                }
            }

            Tarjeta {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(carrera.cliente ?: "Cliente", fontSize = 19.sp, fontWeight = FontWeight.Bold, color = Marca.tinta)
                        Text(
                            "${carrera.pasajeros} pasajero${if (carrera.pasajeros == 1) "" else "s"}",
                            color = Marca.apagado, fontSize = 15.sp,
                        )
                    }
                    carrera.telefono?.let { tel ->
                        Button(
                            onClick = { plataforma.llamar(tel) },
                            colors = ButtonDefaults.buttonColors(containerColor = Marca.tinta, contentColor = Color.White),
                            modifier = Modifier.height(52.dp),
                        ) { Text("Llamar", fontWeight = FontWeight.Bold, fontSize = 17.sp) }
                    }
                }
                Spacer(Modifier.height(10.dp))
                // El medio de pago, para no llevarse la sorpresa al cobrar.
                Text(
                    "Paga con " + textoDelPago(carrera.pagoElectronico, carrera.medioPago),
                    color = if (carrera.pagoElectronico) Marca.tinta else Marca.apagado,
                    fontWeight = if (carrera.pagoElectronico) FontWeight.Bold else FontWeight.Normal,
                    fontSize = 16.sp,
                    modifier = Modifier
                        .background(if (carrera.pagoElectronico) Color(0xFFFFF7D1) else Color(0xFFF7F6F2), RoundedCornerShape(8.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                )
                // Mascota, licorera o cables: que lo sepa antes de llegar.
                textoDelServicio(carrera.servicio)?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "Servicio: $it",
                        color = Marca.tinta,
                        fontWeight = FontWeight.Bold,
                        fontSize = 16.sp,
                        modifier = Modifier
                            .background(Color(0xFFFDEFDC), RoundedCornerShape(8.dp))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    )
                }
                carrera.notas?.let {
                    Spacer(Modifier.height(10.dp))
                    Text("Notas", color = Marca.apagado, fontSize = 13.sp)
                    Text(it, color = Marca.tinta, fontSize = 16.sp)
                }
            }

            // La foto solo mientras va a recogerlo, como en la PWA (03/12/2026):
            // después ya no le sirve, y es la puerta de la casa de alguien.
            if (estado != EstadoCarrera.IN_PROGRESS) carrera.fotoEn?.let { FotoDelLugar(carrera.rideId, it) }

        }

        // El botón de la etapa, abajo y grande: es lo único que se toca con prisa.
        Column(Modifier.background(Marca.superficie).navigationBarsPadding().padding(16.dp)) {
            BotonDeEtapa(sesion, carrera)
            // Lejos del punto se puede marcar, pero queda la excepción (§5.3), como en la PWA.
            val metros = sesion.metrosALaRecogida
            if (sesion.estadoCarrera == EstadoCarrera.ASSIGNED && carrera.tienePunto && metros != null && metros > sesion.radioLlegada) {
                Text(
                    "Estás a más de ${sesion.radioLlegada} m; si marcas ahora, queda registrada la excepción.",
                    color = Marca.apagado, fontSize = 14.sp,
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                    textAlign = TextAlign.Center,
                )
            }
            // Pequeño y al final (29/11/2026): es para emergencias y tiene sanción.
            if (estado != EstadoCarrera.IN_PROGRESS) {
                Spacer(Modifier.height(8.dp))
                // Pequeño y gris, pero con borde (13/12/2026): que se encuentre cuando hace falta.
                BotonPequeno(
                    if (estado == EstadoCarrera.DRIVER_ARRIVED) "El cliente no aparece · tengo un problema"
                    else "No puedo ir · tengo un problema",
                    gris = true,
                    modifier = Modifier.fillMaxWidth(),
                    alPulsar = { cancelando = true },
                )
            }
        }
    }

    if (cancelando) {
        DialogoCancelar(carrera.codigo, yaLlego = estado == EstadoCarrera.DRIVER_ARRIVED, alCerrar = { cancelando = false })
    }
}

@Composable
private fun BotonDeMapa(texto: String, fondo: Color, letra: Color, alPulsar: () -> Unit) {
    Button(
        onClick = alPulsar,
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).border(1.dp, Color(0xFFDADCE0), RoundedCornerShape(28.dp)),
        colors = ButtonDefaults.buttonColors(containerColor = fondo, contentColor = letra),
    ) { Text(texto, fontSize = 18.sp, fontWeight = FontWeight.Bold) }
}

/**
 * Llegué → Pasajero a bordo → Finalizar. "Finalizar" queda bloqueado con una
 * cuenta atrás hasta cumplir el mínimo a bordo que dice la API; el servidor
 * lo rechazaría igual (`RIDE_TOO_SHORT`).
 */
@Composable
private fun BotonDeEtapa(sesion: EstadoSesion, carrera: Carrera) {
    val estado = sesion.estadoCarrera
    val siguiente = when (estado) {
        EstadoCarrera.ASSIGNED -> Etapa.LLEGUE
        EstadoCarrera.DRIVER_ARRIVED -> Etapa.A_BORDO
        EstadoCarrera.IN_PROGRESS -> Etapa.FINALIZAR
    }
    // El botón lleva el color de la franja: el del estado en que está.
    val color = colorDelEstado(estado)

    var ahora by remember { mutableLongStateOf(ahoraMs()) }
    LaunchedEffect(estado) {
        while (estado == EstadoCarrera.IN_PROGRESS) {
            ahora = ahoraMs()
            delay(1_000)
        }
    }
    val minimoMs = (sesion.minutosMinimos ?: 0) * 60_000L
    val faltaMs = if (estado == EstadoCarrera.IN_PROGRESS && carrera.abordoDesde != null) {
        // Nunca más del mínimo entero, diga lo que diga el reloj del teléfono.
        (carrera.abordoDesde + minimoMs - ahora).coerceIn(0, minimoMs)
    } else 0L

    if (faltaMs > 0) {
        val s = faltaMs / 1000
        Text(
            "Una carrera dura al menos ${sesion.minutosMinimos} ${if (sesion.minutosMinimos == 1) "minuto" else "minutos"} desde que sube el pasajero.",
            color = Marca.apagado, fontSize = 14.sp,
        )
        Spacer(Modifier.height(8.dp))
        Button(
            onClick = {},
            enabled = false,
            modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp),
        ) { Text("Finalizar en ${s / 60}:${dosDigitos(s % 60)}", fontSize = 26.sp, fontWeight = FontWeight.Bold) }
    } else {
        // El botón cambia de etapa en el mismo sitio: un doble toque en un
        // bache marcaba «Llegué» y «Pasajero a bordo» a la vez.
        var listo by remember(siguiente) { mutableStateOf(false) }
        LaunchedEffect(siguiente) {
            delay(1_200)
            listo = true
        }
        Button(
            onClick = { if (listo) Sesion.etapa(siguiente) },
            enabled = listo,
            modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp),
            colors = ButtonDefaults.buttonColors(containerColor = color, contentColor = Color.White),
        ) { Text(siguiente.nombre, fontSize = 28.sp, fontWeight = FontWeight.Bold) }
    }
}

/** La foto que mandó el cliente del lugar; tocarla la abre en grande. */
@Composable
private fun FotoDelLugar(rideId: String, version: String) {
    var imagen by remember(rideId, version) { mutableStateOf<ImageBitmap?>(null) }
    var grande by remember { mutableStateOf(false) }
    LaunchedEffect(rideId, version) {
        // Sin señal en ese momento, la foto no salía en toda la carrera (24/12/2026).
        for (espera in listOf(0L, 5_000L, 15_000L, 30_000L, 60_000L)) {
            delay(espera)
            val pedida = runCatching { Api.bytes("/v1/driver/rides/$rideId/photo") }
            if ((pedida.exceptionOrNull() as? ApiError)?.pasajero == true) continue
            imagen = pedida.getOrNull()?.let { bytes -> withContext(Dispatchers.Default) { decodificarImagen(bytes) } }
            break
        }
    }
    val foto = imagen ?: return
    Tarjeta {
        Text("Foto que envió el cliente", color = Marca.apagado, fontSize = 14.sp)
        Spacer(Modifier.height(8.dp))
        Image(
            bitmap = foto,
            contentDescription = "Foto del lugar de recogida",
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxWidth().heightIn(max = 220.dp).clickable { grande = true },
        )
    }
    if (grande) {
        Dialog(onDismissRequest = { grande = false }) {
            Box(Modifier.fillMaxWidth().background(Color.Black).clickable { grande = false }) {
                Image(foto, "Foto del lugar de recogida", contentScale = ContentScale.Fit, modifier = Modifier.fillMaxWidth())
            }
        }
    }
}

/** Cancelar por causa mayor: motivo de la lista, y con "Otro", explicarlo. */
@Composable
private fun DialogoCancelar(codigo: String, yaLlego: Boolean, alCerrar: () -> Unit) {
    val escena = rememberCoroutineScope()
    var motivo by remember { mutableStateOf<String?>(null) }
    var detalle by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }
    val listo = motivo != null && (motivo != "otro" || detalle.trim().length >= 5)

    AlertDialog(
        onDismissRequest = { if (!enviando) alCerrar() },
        title = { Text("Cancelar la carrera $codigo", fontWeight = FontWeight.Bold) },
        text = {
            // Se desliza (24/12/2026): en un celular pequeño los últimos motivos quedaban por fuera.
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("La carrera vuelve a buscar otro taxi. Queda registrado el motivo.", color = Marca.apagado)
                Text(
                    "Cancelar una carrera ya aceptada sin una causa mayor te suspende 30 minutos. También la segunda cancelación del día.",
                    color = Marca.tinta,
                    fontWeight = FontWeight.Bold,
                    fontSize = 15.sp,
                    modifier = Modifier.fillMaxWidth().background(Color(0xFFFDEFDC), RoundedCornerShape(8.dp)).padding(10.dp),
                )
                // «El cliente no aparece» solo vale con el taxi ya en el punto.
                MOTIVOS.filter { yaLlego || it.first != "cliente_no_aparece" }.forEach { (clave, texto) ->
                    val elegido = motivo == clave
                    Text(
                        texto,
                        fontSize = 16.sp,
                        fontWeight = if (elegido) FontWeight.Bold else FontWeight.Normal,
                        color = Marca.tinta,
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(if (elegido) Color(0xFFFDE8E2) else Color.Transparent, RoundedCornerShape(8.dp))
                            .border(1.dp, if (elegido) Marca.rojoRelleno else Color(0xFFDDDBD2), RoundedCornerShape(8.dp))
                            .clickable { motivo = clave }
                            .padding(12.dp),
                    )
                }
                if (motivo == "otro") {
                    // «Listo» esconde el teclado (24/12/2026): en un celular pequeño tapaba «Cancelar carrera».
                    OutlinedTextField(
                        value = detalle, onValueChange = { detalle = it.take(200) },
                        label = { Text("¿Qué pasó?") }, modifier = Modifier.fillMaxWidth(), colors = coloresDeCampo(),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
                    )
                }
                error?.let { Text(it, color = Marca.rojo) }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    enviando = true
                    error = null
                    escena.launch {
                        error = Sesion.cancelar(motivo!!, detalle)
                        enviando = false
                        if (error == null) alCerrar()
                    }
                },
                enabled = listo && !enviando,
                colors = ButtonDefaults.buttonColors(containerColor = Marca.rojoRelleno, contentColor = Color.White),
            ) { Text(if (enviando) "Enviando…" else "Cancelar carrera", fontWeight = FontWeight.Bold) }
        },
        dismissButton = {
            TextButton(onClick = alCerrar, enabled = !enviando) { Text("Volver", color = Marca.tinta) }
        },
    )
}
