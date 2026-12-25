package co.sogataxi.conductor

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.datetime.Instant
import kotlinx.datetime.TimeZone
import kotlinx.datetime.toLocalDateTime

/**
 * Las pantallas del turno por barrio (etapa 3, 11/12/2026): enturnarse, el
 * menú, los otros barrios y corregir una dirección. Son las aprobadas en
 * `dibujo-turnos.html` (1 y 4 del conductor).
 */

/** Qué se ve con el turno abierto y sin carrera: la pantalla principal o algo del menú. */
enum class Vista { PRINCIPAL, MENU, BARRIOS, CORREGIR, DOCUMENTOS, TELEFONO, CARRO, MAPA }

object Navegacion {
    private val actual = MutableStateFlow(Vista.PRINCIPAL)
    val flujo: StateFlow<Vista> = actual

    /** Cada vez que el menú pide abrir los mensajes; los abre `Raiz`. */
    private val mensajes = MutableStateFlow(0)
    val pedirMensajes: StateFlow<Int> = mensajes

    fun ir(vista: Vista) {
        actual.value = vista
    }

    fun abrirMensajes() {
        actual.value = Vista.PRINCIPAL
        mensajes.value++
    }
}

/** «11:15 a. m.»: la hora como se dice en Colombia. */
fun horaConMeridiano(ms: Long): String {
    val t = Instant.fromEpochMilliseconds(ms).toLocalDateTime(TimeZone.currentSystemDefault())
    val hora = if (t.hour % 12 == 0) 12 else t.hour % 12
    return "$hora:${dosDigitos(t.minute.toLong())} ${if (t.hour < 12) "a. m." else "p. m."}"
}

/** El botón de tinta: «hazlo», sin color de estado. */
@Composable
fun BotonTinta(texto: String, habilitado: Boolean = true, alPulsar: () -> Unit) {
    Button(
        onClick = alPulsar,
        enabled = habilitado,
        modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp),
        shape = RoundedCornerShape(12.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = Marca.tinta, contentColor = Marca.sobreTinta,
            disabledContainerColor = Marca.tinta.copy(alpha = 0.5f), disabledContentColor = Marca.sobreTinta,
        ),
    ) { Text(texto, fontSize = 20.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center) }
}

/** El botón de línea: una salida, no la acción principal. */
@Composable
private fun BotonDeLinea(texto: String, habilitado: Boolean = true, modifier: Modifier = Modifier, alto: Int = 54, letra: Int = 16, alPulsar: () -> Unit) {
    OutlinedButton(
        onClick = alPulsar,
        enabled = habilitado,
        modifier = modifier.heightIn(min = alto.dp),
        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 6.dp),
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.5.dp, if (habilitado) Marca.tinta else Marca.linea),
    ) { Text(texto, color = Marca.tinta, fontSize = letra.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, maxLines = 2) }
}

/** «‹ Volver» y «✕ Cerrar» (13/12/2026): una pastilla con borde, siempre arriba. */
@Composable
private fun BotonDeSalida(texto: String, alPulsar: () -> Unit) {
    OutlinedButton(
        onClick = alPulsar,
        modifier = Modifier.heightIn(min = 44.dp),
        shape = RoundedCornerShape(22.dp),
        border = BorderStroke(1.5.dp, Marca.tinta),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
    ) { Text(texto, color = Marca.tinta, fontSize = 17.sp, fontWeight = FontWeight.Bold) }
}

/** El aviso en tinta que va arriba del puesto: «Estás de 2 en la cola». */
@Composable
private fun AvisoEnTinta(titulo: String, texto: String) {
    Column(Modifier.fillMaxWidth().background(Marca.tinta, RoundedCornerShape(14.dp)).padding(14.dp)) {
        Text(titulo, color = Marca.sobreTinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
        Text(texto, color = Marca.sobreTinta, fontSize = 16.sp, lineHeight = 21.sp)
    }
}

/** La barra de las pantallas del menú: «‹ Volver» y el nombre. */
@Composable
internal fun Encabezado(titulo: String, alVolver: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(Marca.superficie).padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BotonDeSalida("‹ Volver", alVolver)
        Spacer(Modifier.width(10.dp))
        Text(titulo, color = Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold)
    }
}

private fun servicios(n: Int) = if (n == 1) "1 servicio" else "$n servicios"

/* ------------------------------------------------------------- enturnarse */

/** Lo mismo que el bloque amarillo, en menos renglones, para una pantalla baja. */
@Composable
private fun BloqueApretado(turnos: EstadoDeTurnos) {
    val turno = turnos.turno
    val aqui = turnos.aqui
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        val nombre = turno?.cola ?: aqui?.nombre ?: return@Column
        val aviso = when {
            turno == null -> null
            turno.conservaHasta != null -> "Saliste del barrio: vuelve antes de las ${horaConMeridiano(turno.conservaHasta)}"
            turno.puesto == 1 -> "Eres el primero de la cola"
            turno.puesto == 2 -> "Estás de 2 en la cola"
            else -> null
        }
        aviso?.let {
            Text(
                it, color = Marca.sobreTinta, fontSize = 16.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().background(Marca.tinta, RoundedCornerShape(10.dp)).padding(horizontal = 10.dp, vertical = 7.dp),
            )
        }
        if (turno == null) Text("Estás en", color = Marca.tinta, fontSize = 16.sp)
        Text(nombre, color = Marca.tinta, fontSize = 26.sp, lineHeight = 30.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        if (turno != null) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Tu puesto", color = Marca.tinta, fontSize = 18.sp)
                Text("${turno.puesto}", color = Marca.tinta, fontSize = 60.sp, lineHeight = 64.sp, fontWeight = FontWeight.Bold)
            }
        }
        val cuantos = turno?.de ?: aqui?.enCola ?: 0
        val hoy = if (turno != null) turnos.colas.firstOrNull { it.id == turno.colaId }?.serviciosHoy else aqui?.serviciosHoy
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                    append((if (turno != null) "de " else "") + if (cuantos == 1) "1 enturnado" else "$cuantos enturnados")
                }
                hoy?.let { append(" · ${servicios(it)} hoy") }
            },
            color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center,
        )
        if (turno == null) {
            Text("Igual puedes recibir carreras cercanas.", color = Marca.tinta, fontSize = 16.sp, lineHeight = 20.sp, textAlign = TextAlign.Center)
        }
    }
}

/**
 * El bloque amarillo de la pantalla principal cuando la empresa trabaja por
 * turnos: dónde está, cuántos hay enturnados y, si ya entró, su puesto.
 */
@Composable
fun BloqueDeTurno(turnos: EstadoDeTurnos, apretado: Boolean = false) {
    val turno = turnos.turno
    if (apretado && (turno != null || turnos.aqui != null)) return BloqueApretado(turnos)
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (turno != null) {
            val cola = turnos.colas.firstOrNull { it.id == turno.colaId }
            when {
                turno.conservaHasta != null -> AvisoEnTinta(
                    "Saliste del barrio",
                    "Conservas tu puesto si vuelves antes de las ${horaConMeridiano(turno.conservaHasta)}",
                )
                turno.puesto == 1 -> AvisoEnTinta("Eres el primero de la cola", "El próximo servicio de este barrio es tuyo. Ten el celular a la mano.")
                turno.puesto == 2 -> AvisoEnTinta("Estás de 2 en la cola", "Pronto te toca. Ten el celular a la mano.")
            }
            Text(turno.cola, color = Marca.tinta, fontSize = 34.sp, lineHeight = 38.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            Text("Tu puesto", color = Marca.tinta, fontSize = 18.sp)
            Text("${turno.puesto}", color = Marca.tinta, fontSize = 96.sp, lineHeight = 100.sp, fontWeight = FontWeight.Bold)
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                        append(if (turno.de == 1) "de 1 enturnado" else "de ${turno.de} enturnados")
                    }
                    cola?.let { append(" · ${servicios(it.serviciosHoy)} hoy") }
                },
                color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center,
            )
            if (turno.conservaHasta == null && turno.puesto > 2) {
                Text(
                    "Si sales del barrio, tienes ${turnos.esperaFueraMin} minutos para volver.",
                    color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center,
                )
            }
        } else if (turnos.aqui != null) {
            Text("Estás en", color = Marca.tinta, fontSize = 18.sp)
            Text(turnos.aqui.nombre, color = Marca.tinta, fontSize = 34.sp, lineHeight = 38.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            Column(
                Modifier.fillMaxWidth().background(Marca.superficie, RoundedCornerShape(14.dp)).padding(16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text("${turnos.aqui.enCola}", color = Marca.tinta, fontSize = 40.sp, lineHeight = 42.sp, fontWeight = FontWeight.Bold)
                Text(
                    if (turnos.aqui.enCola == 1) "enturnado en este barrio" else "enturnados en este barrio",
                    color = Marca.tinta, fontSize = 17.sp,
                )
                Spacer(Modifier.height(8.dp))
                Text("${servicios(turnos.aqui.serviciosHoy)} hoy", color = Marca.tinta, fontSize = 17.sp, fontWeight = FontWeight.Bold)
            }
            Text("Igual puedes recibir carreras cercanas.", color = Marca.tinta, fontSize = 17.sp, textAlign = TextAlign.Center)
        } else if (turnos.buscando) {
            CircularProgressIndicator(color = Marca.tinta, trackColor = Marca.tinta.copy(alpha = 0.2f), modifier = Modifier.size(32.dp))
            Spacer(Modifier.height(6.dp))
            Text("Buscando tu ubicación…", color = Marca.tinta, fontSize = 30.sp, lineHeight = 36.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            Text(
                "En un momento te decimos en qué barrio estás.",
                color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center,
            )
        } else {
            Text("Esperando carrera", color = Marca.tinta, fontSize = 32.sp, lineHeight = 38.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            Text(
                "Aquí no hay cola: recibes las carreras que te queden cerca. Para enturnarte debes estar en un barrio.",
                color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center,
            )
        }
    }
}

/**
 * Los botones mientras espera (15/12/2026): fijos abajo, al alcance del
 * pulgar. Arriba los de mirar, en medio la cola y abajo «Ocupado» y «Pausa».
 * Sin turnos por barrio (`turnos` nulo) no salen los de la cola.
 */
@Composable
fun PieDeEspera(turnos: EstadoDeTurnos?, enviando: Boolean, hacer: (suspend () -> String?) -> Unit) {
    val turno = turnos?.turno
    var preguntar by remember { mutableStateOf(false) }
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        if (turnos != null) BotonDeLinea("Ver otros barrios", modifier = Modifier.weight(1f)) { Navegacion.ir(Vista.BARRIOS) }
        BotonDeLinea("Taxis en el mapa", modifier = Modifier.weight(1f)) { Navegacion.ir(Vista.MAPA) }
    }
    if (turno != null) {
        BotonDeLinea("Salir de la cola", habilitado = !enviando, modifier = Modifier.fillMaxWidth()) { hacer { Turnos.salir() } }
    } else {
        turnos?.aqui?.let { aqui -> BotonTinta("Enturnarme en ${aqui.nombre}", habilitado = !enviando) { hacer { Turnos.entrar() } } }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Button(
            // Enturnado pierde el puesto: se pregunta, por si lo tocó sin querer.
            onClick = { if (turno != null) preguntar = true else hacer { Sesion.ocupado() } },
            enabled = !enviando,
            modifier = Modifier.weight(1f).heightIn(min = 62.dp),
            shape = RoundedCornerShape(12.dp),
            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
            // Petróleo: con pasajero, igual que una carrera en curso.
            colors = ButtonDefaults.buttonColors(
                containerColor = Marca.enCurso, contentColor = Color.White,
                disabledContainerColor = Marca.enCurso.copy(alpha = 0.5f), disabledContentColor = Color.White,
            ),
        ) { Text("Ocupado", fontSize = 19.sp, fontWeight = FontWeight.Bold) }
        BotonDeLinea("Pausa", habilitado = !enviando, alto = 62, letra = 18, modifier = Modifier.weight(1f)) { hacer { Sesion.pausar() } }
    }

    // Una oferta manda: con ella en pantalla la pregunta se quita.
    val oferta by Ofertas.flujo.collectAsState()
    LaunchedEffect(turno == null, oferta != null) { if (turno == null || oferta != null) preguntar = false }
    if (preguntar && turno != null && oferta == null) {
        Dialog(onDismissRequest = { preguntar = false }) {
            Column(
                Modifier.fillMaxWidth().background(Marca.superficie, RoundedCornerShape(16.dp)).padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("¿Llevas un pasajero?", color = Marca.tinta, fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold)
                Text(
                    "Sales de la cola de ${turno.cola}. Cuando quedes libre, te enturnas otra vez de último.",
                    color = Marca.tinta.copy(alpha = 0.8f), fontSize = 18.sp, lineHeight = 24.sp,
                )
                Spacer(Modifier.height(4.dp))
                BotonTinta("Sí, estoy ocupado") {
                    preguntar = false
                    hacer { Sesion.ocupado() }
                }
                BotonDeLinea("No, sigo en la cola", modifier = Modifier.fillMaxWidth()) { preguntar = false }
            }
        }
    }
}

/** «12 min», «1 h 5 min»: lo que lleva ocupado. */
fun ratoEnPalabras(desde: Long, ahora: Long): String {
    val minutos = ((ahora - desde) / 60_000).coerceAtLeast(0)
    return if (minutos < 60) "$minutos min" else "${minutos / 60} h ${minutos % 60} min"
}

/* ------------------------------------------------------------------- menú */

@Composable
private fun OpcionDelMenu(icono: String, texto: String, rojo: Boolean = false, alPulsar: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = alPulsar).padding(horizontal = 20.dp, vertical = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(icono, fontSize = 22.sp, modifier = Modifier.width(40.dp))
        Text(texto, color = if (rojo) Marca.rojo else Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold)
    }
    Spacer(Modifier.fillMaxWidth().height(1.dp).background(Color(0xFFEDEBE4)))
}

/**
 * Lo que aparece más abajo se muestra solo (24/12/2026): en un celular pequeño,
 * o con un mensaje arriba, la pregunta quedaba con los botones por fuera.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Modifier.aLaVista(): Modifier {
    val pedido = remember { BringIntoViewRequester() }
    LaunchedEffect(Unit) { pedido.bringIntoView() }
    return bringIntoViewRequester(pedido)
}

/** El menú del conductor: lo que antes llenaba la pantalla principal y lo nuevo. */
@Composable
fun MenuDelConductor(alCerrarTurno: () -> Unit) {
    val escena = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }
    var cambiarConductor by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().background(Marca.superficie).verticalScroll(rememberScrollState()).navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 16.dp, top = 8.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Menú", color = Marca.tinta, fontSize = 24.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            BotonDeSalida("✕ Cerrar") { Navegacion.ir(Vista.PRINCIPAL) }
        }
        error?.let { Text(it, color = Marca.rojo, fontSize = 16.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp)) }
        OpcionDelMenu("🗺", "Taxis en el mapa") { Navegacion.ir(Vista.MAPA) }
        OpcionDelMenu("📍", "Corregir una dirección") { Navegacion.ir(Vista.CORREGIR) }
        OpcionDelMenu("💬", "Mensajes") { Navegacion.abrirMensajes() }
        OpcionDelMenu("📄", "Mis documentos") { Navegacion.ir(Vista.DOCUMENTOS) }
        OpcionDelMenu("🚕", "Cambiar de carro") { Navegacion.ir(Vista.CARRO) }
        OpcionDelMenu("📱", "Revisar mi teléfono") { Navegacion.ir(Vista.TELEFONO) }
        OpcionDelMenu("👤", "Cambiar de conductor") { cambiarConductor = true }
        if (cambiarConductor) {
            Column(Modifier.aLaVista().fillMaxWidth().background(Marca.fondo).padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("¿Cambiar de conductor?", color = Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                Text("Se cierra tu turno y tu sesión en este celular.", color = Marca.tinta, fontSize = 16.sp)
                BotonTinta("Sí, cambiar", habilitado = !enviando) {
                    enviando = true
                    error = null
                    escena.launch {
                        error = Sesion.cerrarTurno() ?: run {
                            alCerrarTurno()
                            Sesion.salir()
                        }
                        enviando = false
                        if (error != null) cambiarConductor = false
                    }
                }
                BotonSecundario("No, volver") { cambiarConductor = false }
            }
        }
        OpcionDelMenu("🚪", "Cerrar turno", rojo = true) {
            if (enviando) return@OpcionDelMenu
            enviando = true
            error = null
            escena.launch {
                error = Sesion.cerrarTurno().also { if (it == null) alCerrarTurno() }
                enviando = false
            }
        }
    }
}

/* ---------------------------------------------------------- otros barrios */

@Composable
fun OtrosBarrios() {
    val turnos by Turnos.flujo.collectAsState()
    LaunchedEffect(Unit) { Turnos.cargar() }
    val aqui = turnos.turno?.colaId ?: turnos.aqui?.id
    val filas = turnos.colas.sortedWith(compareByDescending<ColaDeBarrio> { it.id == aqui }.thenByDescending { it.enCola }.thenByDescending { it.serviciosHoy })

    Column(Modifier.fillMaxSize().background(Marca.superficie).navigationBarsPadding()) {
        Encabezado("Enturnados por barrio") { Navegacion.ir(Vista.PRINCIPAL) }
        Row(Modifier.fillMaxWidth().background(Marca.fondo).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Barrio", color = Marca.apagado, fontSize = 14.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            Text("En turno", color = Marca.apagado, fontSize = 14.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, modifier = Modifier.width(72.dp))
            Text("Servicios hoy", color = Marca.apagado, fontSize = 14.sp, lineHeight = 16.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, modifier = Modifier.width(80.dp))
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
            filas.forEach { cola ->
                val mio = cola.id == aqui
                Row(
                    Modifier.fillMaxWidth().background(if (mio) Marca.doradoClaro else Marca.superficie).padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(cola.nombre, color = Marca.tinta, fontSize = 18.sp, fontWeight = if (mio) FontWeight.Bold else FontWeight.Normal)
                        if (mio) Text("Estás aquí", color = Marca.apagado, fontSize = 13.sp)
                    }
                    Text("${cola.enCola}", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, modifier = Modifier.width(72.dp))
                    Text("${cola.serviciosHoy}", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, modifier = Modifier.width(80.dp))
                }
                Spacer(Modifier.fillMaxWidth().height(1.dp).background(Color(0xFFEDEBE4)))
            }
        }
        Text(
            "Los servicios se cuentan desde las 5 a. m. Para enturnarte debes estar en el barrio.",
            color = Marca.apagado, fontSize = 14.sp, lineHeight = 19.sp, modifier = Modifier.padding(16.dp),
        )
    }
}

/* -------------------------------------------------- corregir una dirección */

/**
 * «Corregir una dirección» (pantalla 4): elige un servicio de hoy, confirma
 * y listo. No escribe nada: la oficina ve dónde recogió al cliente.
 */
@Composable
fun CorregirDireccion() {
    val escena = rememberCoroutineScope()
    var servicios by remember { mutableStateOf<List<ServicioDeHoy>?>(null) }
    var cargando by remember { mutableStateOf(true) }
    var intento by remember { mutableIntStateOf(0) }
    var elegido by remember { mutableStateOf<ServicioDeHoy?>(null) }
    var enviado by remember { mutableStateOf(false) }
    var enviando by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(intento) {
        cargando = true
        servicios = Turnos.serviciosDeHoy()
        cargando = false
    }
    val volver = {
        when {
            enviado || elegido == null -> Navegacion.ir(Vista.PRINCIPAL)
            else -> {
                elegido = null
                error = null
            }
        }
    }
    AlRetroceder(true) { volver() }

    Column(Modifier.fillMaxSize().background(Marca.fondo).navigationBarsPadding()) {
        Encabezado("Corregir dirección", volver)
        val uno = elegido
        when {
            enviado -> {
                Column(
                    Modifier.weight(1f).fillMaxWidth().background(Marca.superficie).padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
                ) {
                    Text("✓", color = Marca.verdeRelleno, fontSize = 64.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.height(12.dp))
                    Text("Gracias", color = Marca.tinta, fontSize = 26.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.height(8.dp))
                    Text("La oficina va a revisar la dirección.", color = Marca.tinta, fontSize = 18.sp, textAlign = TextAlign.Center)
                }
                Box(Modifier.background(Marca.superficie).padding(16.dp)) { BotonTinta("Listo") { Navegacion.ir(Vista.PRINCIPAL) } }
            }
            uno != null -> {
                Column(
                    Modifier.weight(1f).fillMaxWidth().background(Marca.superficie).verticalScroll(rememberScrollState()).padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
                ) {
                    Text(
                        "¿Esta dirección estaba mal ubicada?",
                        color = Marca.tinta, fontSize = 24.sp, lineHeight = 29.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center,
                    )
                    Column(
                        Modifier.fillMaxWidth().background(Marca.fondo, RoundedCornerShape(14.dp)).padding(16.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(uno.direccion, color = Marca.tinta, fontSize = 21.sp, lineHeight = 26.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                        uno.barrio?.let { Text("Barrio $it", color = Marca.tinta, fontSize = 17.sp) }
                    }
                    Text("La oficina verá dónde recogiste al cliente.", color = Marca.tinta, fontSize = 18.sp, textAlign = TextAlign.Center)
                    error?.let { Text(it, color = Marca.rojo, fontSize = 16.sp, textAlign = TextAlign.Center) }
                }
                Column(Modifier.background(Marca.superficie).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    BotonGrande(if (enviando) "Enviando…" else "Sí, enviar", habilitado = !enviando) {
                        enviando = true
                        error = null
                        escena.launch {
                            error = Turnos.direccionMal(uno.rideId)
                            enviando = false
                            if (error == null) enviado = true
                        }
                    }
                    BotonSecundario("No, volver", habilitado = !enviando) { volver() }
                }
            }
            else -> {
                val lista = servicios
                Column(
                    Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    when {
                        lista == null && cargando -> Text("Buscando tus servicios de hoy…", color = Marca.apagado, fontSize = 17.sp)
                        lista == null -> {
                            Text("No se pudieron traer tus servicios", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                            Text("Revisa la señal e intenta de nuevo.", color = Marca.apagado, fontSize = 17.sp)
                            BotonSecundario("Intentar de nuevo") { intento++ }
                        }
                        lista.isEmpty() -> {
                            Spacer(Modifier.height(40.dp))
                            Text(
                                "Hoy no has hecho servicios", color = Marca.tinta, fontSize = 22.sp, fontWeight = FontWeight.Bold,
                                textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth(),
                            )
                            Text(
                                "Aquí aparecerán cuando termines el primero.", color = Marca.apagado, fontSize = 17.sp,
                                textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        else -> {
                            Text("¿Cuál estaba mal ubicada?", color = Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                            lista.forEach { s ->
                                Column(
                                    Modifier.fillMaxWidth()
                                        .background(Marca.superficie, RoundedCornerShape(14.dp))
                                        .border(1.dp, Color(0xFFE0DED6), RoundedCornerShape(14.dp))
                                        .clickable(enabled = !s.avisada) { elegido = s }
                                        .padding(14.dp),
                                ) {
                                    Text(horaConMeridiano(s.hora), color = Marca.apagado, fontSize = 14.sp)
                                    Text(s.direccion, color = Marca.tinta.copy(alpha = if (s.avisada) 0.5f else 1f), fontSize = 19.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold)
                                    s.barrio?.let { Text("Barrio $it", color = Marca.apagado, fontSize = 15.sp) }
                                    if (s.avisada) Text("Ya avisaste de esta", color = Marca.verdeRelleno, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/* ------------------------------------------------------- el resto del menú */

@Composable
fun MisDocumentos(sesion: EstadoSesion) {
    val placa = sesion.placa
    val documentos = sesion.documentos.filter { it.placa == null || placa == null || it.placa.equals(placa, ignoreCase = true) }
    Column(Modifier.fillMaxSize().background(Marca.fondo).navigationBarsPadding()) {
        Encabezado("Mis documentos") { Navegacion.ir(Vista.MENU) }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (documentos.isEmpty() && sesion.excepciones.isEmpty()) {
                Tarjeta {
                    Text("Tus documentos están al día", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    Text("Te avisamos aquí cuando alguno esté por vencer.", color = Marca.apagado, fontSize = 16.sp)
                }
            } else {
                // Todos, también los que ya cerró con la X: aquí vuelve a verlos.
                LetreroDeDocumentos(documentos.map { it.copy(visto = false, id = "") }, sesion.excepciones)
            }
            Text("Para actualizar una fecha, lleva el documento renovado a la oficina.", color = Marca.apagado, fontSize = 15.sp, lineHeight = 20.sp)
        }
    }
}

/** «Revisar mi teléfono»: todo lo que el teléfono debe permitir, esté listo o no. */
@Composable
fun RevisarTelefono() {
    var refresco by remember { mutableIntStateOf(0) }
    val pedirPermisos = rememberPedirPermisos { refresco++ }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { refresco++ }
    val requisitos = remember(refresco) { plataforma.requisitos() }
    Column(Modifier.fillMaxSize().background(Marca.fondo).navigationBarsPadding()) {
        Encabezado("Revisar mi teléfono") { Navegacion.ir(Vista.MENU) }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (requisitos.all { it.listo }) {
                Tarjeta {
                    Text("Tu teléfono está listo", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    Text("No falta ningún permiso para recibir carreras.", color = Marca.apagado, fontSize = 16.sp)
                }
            }
            Chequeo(refresco, alPedirPermisos = pedirPermisos)
            Tarjeta {
                requisitos.filter { it.listo }.forEach { requisito ->
                    Row(Modifier.padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                        Distintivo(Tono.EXITO, tamano = 20)
                        Spacer(Modifier.width(10.dp))
                        Text(requisito.nombre, color = Marca.tinta, fontSize = 16.sp)
                    }
                }
            }
            BotonSecundario("Probar el sonido de la oferta") {
                plataforma.mensajeBreve("La oferta de prueba llega en 5 segundos")
                Ofertas.probarEn(5_000)
            }
            Tarjeta {
                Text("La campana pide ayuda", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(6.dp))
                TextoDeLaCampana()
            }
        }
    }
}

@Composable
fun CambiarDeCarro(sesion: EstadoSesion) {
    val escena = rememberCoroutineScope()
    var placaNueva by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(Marca.fondo).navigationBarsPadding()) {
        Encabezado("Cambiar de carro") { Navegacion.ir(Vista.MENU) }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("¿A qué carro te cambias?", color = Marca.tinta, fontWeight = FontWeight.Bold, fontSize = 20.sp)
            sesion.placa?.let { Text("Ahora vas en el $it.", color = Marca.apagado, fontSize = 16.sp) }
            PlacasPermitidas(elegida = placaNueva, avisar = true, actual = sesion.placa, alElegir = { placaNueva = it })
            error?.let { Text(it, color = Marca.rojo, fontSize = 16.sp) }
            // Sale al escoger otro carro (24/12/2026): sin escoger era un botón gris que no hacía nada.
            if (placaNueva.isNotEmpty() && placaNueva != sesion.placa) BotonGrande("Cambiar al $placaNueva", habilitado = !enviando) {
                enviando = true
                error = null
                escena.launch {
                    error = Sesion.cambiarCarro(placaNueva)
                    enviando = false
                    if (error == null) Navegacion.ir(Vista.PRINCIPAL)
                }
            }
        }
    }
}
