package co.sogataxi.conductor

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/* ------------------------------------------------------------------ acceso */

/** El largo del código de acceso: el mismo de la API (`CODIGO_DE_ACCESO_LARGO`). */
const val CODIGO_DE_ACCESO_LARGO = 6

/** Como lo deja la API: sin espacios ni guiones, en mayúscula, solo letras y números. */
fun normalizarCodigoDeAcceso(texto: String): String =
    texto.uppercase().filter { it in 'A'..'Z' || it in '0'..'9' }.take(CODIGO_DE_ACCESO_LARGO)

/**
 * Seis casillas dibujadas sobre un solo campo de texto: el teclado y el
 * pegado tratan con un campo normal. Igual que la PWA (`Acceso.tsx`).
 */
@Composable
private fun CasillasDelCodigo(valor: String, alCambiar: (String) -> Unit) {
    var enfocado by remember { mutableStateOf(false) }
    BasicTextField(
        value = valor,
        onValueChange = { alCambiar(normalizarCodigoDeAcceso(it)) },
        singleLine = true,
        modifier = Modifier.fillMaxWidth().onFocusChanged { enfocado = it.isFocused },
        textStyle = TextStyle(color = Color.Transparent),
        cursorBrush = androidx.compose.ui.graphics.SolidColor(Color.Transparent),
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.Characters,
            keyboardType = KeyboardType.Ascii,
            imeAction = ImeAction.Done,
        ),
        decorationBox = { _ ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                repeat(CODIGO_DE_ACCESO_LARGO) { i ->
                    val activa = enfocado && i == minOf(valor.length, CODIGO_DE_ACCESO_LARGO - 1)
                    Row(
                        Modifier.weight(1f).height(56.dp)
                            .background(Marca.superficie, RoundedCornerShape(10.dp))
                            .border(if (activa) 2.dp else 1.dp, if (activa) Marca.tinta else Marca.apagado.copy(alpha = 0.45f), RoundedCornerShape(10.dp)),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            valor.getOrNull(i)?.toString().orEmpty(),
                            fontSize = 24.sp, fontWeight = FontWeight.SemiBold, fontFamily = FontFamily.Monospace, color = Marca.tinta,
                        )
                    }
                }
            }
        },
    )
}

/**
 * Acceso (02/12/2026): cédula y código de seis caracteres que entrega la
 * oficina. Quien no tiene la cédula cargada entra con su código de conductor
 * en el mismo campo. No se deja nada escrito de la vez anterior, como la PWA.
 */
@Composable
fun PantallaAcceso() {
    val escena = rememberCoroutineScope()
    var api by remember { mutableStateOf(Prefs.apiBase) }
    var codigo by remember { mutableStateOf("") }
    var pin by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }

    Columna {
        Text("Entrar", fontSize = 30.sp, fontWeight = FontWeight.Bold, color = Marca.tinta)
        Text("SOGATAXI S.A. · aplicación de conductores", color = Marca.apagado)
        if (plataforma.apiEditable) {
            OutlinedTextField(
                value = api, onValueChange = { api = it }, label = { Text("Dirección de la API (pruebas)") },
                singleLine = true, modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), colors = coloresDeCampo(),
            )
        }
        OutlinedTextField(
            value = codigo, onValueChange = { codigo = it.trim() }, label = { Text("Cédula") },
            singleLine = true, modifier = Modifier.fillMaxWidth(),
            // «Siguiente» pasa a las casillas del código, que el teclado tapa en un celular pequeño (24/12/2026).
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Next),
            colors = coloresDeCampo(),
        )
        Text("Código de acceso", color = Marca.tinta, fontWeight = FontWeight.Medium)
        CasillasDelCodigo(pin) { pin = it }
        Text(
            "6 caracteres: números y letras. Las letras se ponen solas en mayúscula.",
            color = Marca.apagado, fontSize = 14.sp,
        )
        error?.let { Text(it, color = Marca.rojo) }
        BotonGrande("Entrar", habilitado = !enviando && codigo.isNotBlank() && pin.length == CODIGO_DE_ACCESO_LARGO) {
            enviando = true
            error = null
            Prefs.apiBase = api
            escena.launch {
                error = Sesion.entrar(codigo, pin, "${plataforma.dispositivo} (app nativa)")
                enviando = false
            }
        }
        Text("¿No tienes tu código? Pídelo en la oficina.", color = Marca.tinta, modifier = Modifier.fillMaxWidth(), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        Text(
            "Este celular queda registrado en tu cuenta. Si lo pierdes, avisa a la oficina para que lo revoquen.",
            color = Marca.apagado, fontSize = 14.sp,
        )
    }
}

/* ---------------------------------------------------------- fuera de turno */

@Composable
fun PantallaFueraDeTurno(sesion: EstadoSesion, alAbrir: () -> Unit) {
    val escena = rememberCoroutineScope()
    var placa by remember { mutableStateOf(Prefs.placa.orEmpty()) }
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }
    var refresco by remember { mutableIntStateOf(0) }
    fun abrir() {
        enviando = true
        error = null
        escena.launch {
            error = Sesion.abrirTurno(placa)
            if (error == null) alAbrir()
            enviando = false
        }
    }
    // Tocó «Iniciar turno» y salió el aviso de ubicación: al aceptarlo, sigue solo.
    var abrirDespues by remember { mutableStateOf(false) }
    val pedirPermisos = rememberPedirPermisos {
        refresco++
        val seguir = abrirDespues && !plataforma.faltaElAvisoDeUbicacion() && plataforma.tieneUbicacionSiempre()
        abrirDespues = false
        if (seguir && !enviando) abrir()
    }
    // Al volver de Ajustes, el chequeo muestra lo que se acaba de conceder.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { refresco++ }
    // Una versión que ya no se entiende con la oficina no abre turno.
    val versionNueva by Actualizacion.flujo.collectAsState()
    val hayQueActualizar = versionNueva?.obligatoria == true

    // La primera vez, los permisos uno por uno a pantalla completa (13/12/2026).
    var conAsistente by remember { mutableStateOf(asistentePendiente()) }
    if (conAsistente) {
        AsistenteDePermisos {
            conAsistente = false
            refresco++
        }
        return
    }
    // Para qué sirve la campana, una vez por conductor (24/12/2026).
    var porExplicar by remember { mutableStateOf(campanaPorExplicar()) }
    if (porExplicar) {
        ExplicarCampana { porExplicar = false }
        return
    }

    Columna {
        Text("Fuera de turno", fontSize = 30.sp, fontWeight = FontWeight.Bold, color = Marca.tinta)
        Text("Abre el turno para empezar a recibir carreras.", color = Marca.apagado, fontSize = 18.sp)

        Chequeo(refresco, alPedirPermisos = pedirPermisos)

        PlacasPermitidas(elegida = placa, alElegir = { placa = it })
        OutlinedTextField(
            value = placa, onValueChange = { placa = it.uppercase().filter(Char::isLetterOrDigit).take(10) },
            label = { Text("Placa del vehículo de hoy") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, imeAction = ImeAction.Done),
            colors = coloresDeCampo(),
        )
        error?.let { Text(it, color = Marca.rojo) }
        if (hayQueActualizar) {
            Text("Esta versión de la app ya no sirve. Toca «Actualizar» arriba, instala la versión nueva y vuelve a entrar.", color = Marca.rojo)
        }
        // Fuera de turno llegan los papeles de todos sus carros; el servidor solo mira el elegido.
        val bloqueado = sesion.documentos.any { it.bloquea && (it.placa == null || it.placa.equals(placa, ignoreCase = true)) }
        if (placa.length < 5) Text("Escoge o escribe la placa para iniciar turno.", color = Marca.tinta, fontSize = 16.sp)
        BotonGrande("Iniciar turno", habilitado = !enviando && placa.length >= 5 && !hayQueActualizar && !bloqueado, verde = true) {
            if (!plataforma.tienePermisoDeUbicacion()) {
                error = "Primero permite la ubicación (arriba)."
                return@BotonGrande
            }
            if (!plataforma.tieneUbicacionSiempre()) {
                error = "Permite la ubicación «Todo el tiempo»: si no, el GPS se corta con la app cerrada."
                pedirPermisos()
                return@BotonGrande
            }
            if (plataforma.faltaElAvisoDeUbicacion()) {
                error = null
                abrirDespues = true
                pedirPermisos()
                return@BotonGrande
            }
            abrir()
        }
        Text(
            "El GPS solo se registra con el turno abierto. Al cerrarlo deja de enviarse tu posición.",
            color = Marca.apagado, fontSize = 14.sp,
        )
        // Lo que se toca y no es la acción principal va con borde (13/12/2026).
        Column(
            Modifier.fillMaxWidth().padding(top = 6.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("OTRAS OPCIONES", color = Marca.apagado, fontSize = 13.sp, fontWeight = FontWeight.Bold)
            CambiarConductor()
        }
        EnlaceSubrayado("Política de privacidad") { plataforma.abrirEnlace(ENLACE_DE_PRIVACIDAD) }
    }
}

/**
 * Los vehículos que este conductor puede manejar (`GET /v1/driver/vehicles`),
 * para tocar la placa en vez de escribirla.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PlacasPermitidas(elegida: String, avisar: Boolean = false, actual: String? = null, alElegir: (String) -> Unit) {
    var placas by remember { mutableStateOf<List<Pair<String, String?>>>(emptyList()) }
    var intento by remember { mutableIntStateOf(0) }
    var cargando by remember { mutableStateOf(true) }
    var fallo by remember { mutableStateOf(false) }
    // La de ahora: pudo escribirla mientras llegaba la lista.
    val yaElegida by rememberUpdatedState(elegida)
    LaunchedEffect(intento) {
        cargando = true
        fallo = runCatching {
            val lista = Api.get("/v1/driver/vehicles") as JsonArray
            placas = lista.mapNotNull { elemento ->
                val v = elemento as? JsonObject ?: return@mapNotNull null
                val placa = v.texto("plate") ?: return@mapNotNull null
                placa to v.texto("interno")
            }
        }.isFailure
        // Con un solo carro no hay nada que escoger (24/12/2026): antes «Iniciar turno» salía gris sin decir por qué.
        if (!avisar && placas.size == 1 && yaElegida.isEmpty()) alElegir(placas[0].first)
        cargando = false
    }
    if (placas.isEmpty()) {
        // Donde no hay otra forma de escribir la placa (24/12/2026): antes, sin
        // señal, «Cambiar de carro» salía vacía y sin decir por qué.
        if (avisar && !cargando) {
            Text(
                if (fallo) "No se pudieron traer tus carros. Revisa la señal." else "No tienes carros asignados. Llama a la oficina.",
                color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp,
            )
            BotonSecundario("Intentar de nuevo") { intento++ }
        }
        return
    }
    // Cambiando de carro, sin otro al cual pasarse (24/12/2026): se dice, en vez de un botón gris.
    if (actual != null && placas.all { it.first == actual }) {
        Text("No tienes otro carro asignado. Si vas a manejar otro, llama a la oficina.", color = Marca.tinta, fontSize = 17.sp, lineHeight = 22.sp)
        return
    }
    Text("Tus vehículos", color = Marca.apagado, fontSize = 14.sp)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        placas.forEach { (placa, interno) ->
            val activa = placa == elegida
            Text(
                text = interno?.let { "$placa · $it" } ?: placa,
                color = Marca.tinta,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                fontSize = 18.sp,
                modifier = Modifier
                    .background(if (activa) Marca.amarillo else Marca.superficie, RoundedCornerShape(10.dp))
                    .border(2.dp, if (activa) Marca.tinta else Color(0xFFBDBAAE), RoundedCornerShape(10.dp))
                    .clickable { alElegir(placa) }
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }
    }
}

@Composable
private fun CambiarConductor() {
    val escena = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var preguntando by remember { mutableStateOf(false) }
    var enviando by remember { mutableStateOf(false) }
    error?.let { Text(it, color = Marca.rojo) }
    if (!preguntando) {
        BotonSecundario("👤  Cambiar de conductor") { preguntando = true }
        return
    }
    // Antes cerraba la sesión de una vez; ahora pregunta, como en el menú ☰.
    Column(
        Modifier.aLaVista().fillMaxWidth().background(Marca.superficie, RoundedCornerShape(14.dp)).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text("¿Cambiar de conductor?", color = Marca.tinta, fontSize = 19.sp, fontWeight = FontWeight.Bold)
        Text(
            "Se cierra tu sesión en este celular. El otro conductor entra con su cédula y su código de acceso.",
            color = Marca.tinta, fontSize = 16.sp,
        )
        BotonTinta("Sí, cambiar", habilitado = !enviando) {
            enviando = true
            error = null
            escena.launch {
                error = Sesion.salir()
                enviando = false
                if (error != null) preguntando = false
            }
        }
        BotonSecundario("No, volver", habilitado = !enviando) { preguntando = false }
    }
}

/* ---------------------------------------------------------------- en turno */

/** Cuándo arrancó la app: antes de eso no hay lecturas que echar de menos. */
private val arranqueEn = ahoraMs()

/** Cuánto sin una sola lectura, con la app a la vista, es «no llega tu ubicación». */
private const val SIN_SENAL_MS = 60_000L

/** La «x» de un aviso: lo quita de la pantalla, no arregla el problema. */
@Composable
private fun Cerrar(color: Color, alCerrar: () -> Unit) {
    Text(
        "✕", color = color, fontSize = 20.sp, fontWeight = FontWeight.Bold,
        modifier = Modifier.clickable(onClickLabel = "Quitar este aviso", onClick = alCerrar)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

/**
 * Con el turno abierto y sin carrera (etapa 3, 11/12/2026): la pantalla
 * principal o lo que se abrió desde el menú. Lo que antes llenaba la pantalla
 * (cambiar de carro, cerrar turno) vive ahora en «☰ Menú».
 */
@Composable
fun PantallaEnTurno(sesion: EstadoSesion, alCerrar: () -> Unit) {
    val vista by Navegacion.flujo.collectAsState()
    AlRetroceder(vista != Vista.PRINCIPAL && vista != Vista.CORREGIR) {
        Navegacion.ir(if (vista == Vista.MENU || vista == Vista.BARRIOS || vista == Vista.MAPA) Vista.PRINCIPAL else Vista.MENU)
    }
    when (vista) {
        Vista.PRINCIPAL -> PrincipalEnTurno(sesion)
        Vista.MENU -> MenuDelConductor(alCerrarTurno = {
            Navegacion.ir(Vista.PRINCIPAL)
            alCerrar()
        })
        Vista.BARRIOS -> OtrosBarrios()
        Vista.CORREGIR -> CorregirDireccion()
        Vista.DOCUMENTOS -> MisDocumentos(sesion)
        Vista.TELEFONO -> RevisarTelefono()
        Vista.CARRO -> CambiarDeCarro(sesion)
        Vista.MAPA -> PantallaMapaDeTaxis { Navegacion.ir(Vista.PRINCIPAL) }
    }
}

@Composable
private fun PrincipalEnTurno(sesion: EstadoSesion) {
    val escena = rememberCoroutineScope()
    val enPausa = sesion.fase == Fase.PAUSA
    val ocupado = sesion.fase == Fase.OCUPADO
    val esperando = !enPausa && !ocupado
    // Sanción automática en curso (03/12/2026): la pausa no se puede quitar
    // y, al cumplirse, vuelve a recibir carreras solo.
    val suspendido = enPausa && sesion.suspendidoHasta != null
    val horaDeVuelta = sesion.suspendidoHasta?.let { horaConMeridiano(it) }.orEmpty()
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }
    var refresco by remember { mutableIntStateOf(0) }
    val pedirPermisos = rememberPedirPermisos {
        refresco++
        // Dado el permiso, el GPS arranca ya, sin tener que salir y volver.
        alinearTurno(Sesion.flujo.value.faseDelTurno, Diagnostico.flujo.value.turnoDesde != null)
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { refresco++ }

    /*
     * Los turnos por barrio (etapa 3). Con la empresa trabajando por turnos
     * la pantalla dice dónde está y su puesto; con una oficina sin turnos
     * (`activos` en falso) se ve «Esperando carrera», como siempre. El puesto
     * cambia cuando otros salen de la cola: se vuelve a preguntar cada 15 s
     * mientras la pantalla esté a la vista.
     */
    val turnos by Turnos.flujo.collectAsState()
    LaunchedEffect(turnos.activos, esperando, turnos.buscando) {
        while (turnos.activos && esperando) {
            // Recién abierto el turno falta la primera ubicación: se mira seguido.
            delay(if (turnos.buscando) 3_000 else 15_000)
            Turnos.cargar()
        }
    }

    /*
     * Los avisos de ubicación (02/12/2026). Antes la pantalla seguía diciendo
     * «Esperando carrera» con el permiso quitado, aunque sin ubicación no
     * llega ninguna. Rojo: no hay permiso. Amarillo: hay permiso, pero lleva
     * un minuto sin llegar una lectura. La «x» quita el aviso; con el permiso
     * quitado el título sigue diciendo «Sin ubicación», que es la verdad.
     */
    val diag by Diagnostico.flujo.collectAsState()
    var ahora by remember { mutableStateOf(ahoraMs()) }
    LaunchedEffect(Unit) {
        while (true) {
            ahora = ahoraMs()
            delay(5_000)
        }
    }
    val sinPermiso = remember(refresco, diag.turnoDesde) {
        !plataforma.tienePermisoDeUbicacion() || (plataforma.faltaElAvisoDeUbicacion() && diag.turnoDesde == null)
    } && esperando
    val ultimaSenal = maxOf(diag.ultimaLectura ?: 0L, sesion.turnoDesde ?: 0L, arranqueEn)
    val sinSenal = !sinPermiso && esperando && ahora - ultimaSenal > SIN_SENAL_MS
    var rojoCerrado by remember { mutableStateOf(false) }
    var amarilloCerrado by remember { mutableStateOf(false) }
    // Arreglado el problema, si vuelve se avisa otra vez.
    if (!sinPermiso && rojoCerrado) rojoCerrado = false
    if (!sinSenal && amarilloCerrado) amarilloCerrado = false
    val porTurnos = turnos.activos && esperando && !sinPermiso

    fun hacer(accion: suspend () -> String?) {
        enviando = true
        error = null
        escena.launch {
            error = accion()
            enviando = false
        }
    }

    /*
     * Dos partes (15/12/2026): arriba el estado, que llena la pantalla con su
     * color y se desliza si no cabe; abajo los botones, siempre en el mismo
     * sitio, al alcance del pulgar.
     */
    Column(Modifier.fillMaxSize()) {
        BoxWithConstraints(
            Modifier.fillMaxWidth().weight(1f).background(
                when {
                    ocupado -> Marca.enCurso
                    enPausa -> Marca.pausaClaro
                    sinPermiso -> Tono.CRITICO.fondo
                    else -> Marca.amarillo
                },
            ),
        ) {
            val alto = maxHeight
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).heightIn(min = alto).padding(vertical = 12.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    if (sinSenal && !amarilloCerrado) {
                        Row(
                            Modifier.fillMaxWidth()
                                .background(Tono.ALERTA.fondo, RoundedCornerShape(14.dp))
                                .border(1.dp, Tono.ALERTA.borde, RoundedCornerShape(14.dp))
                                .padding(start = 16.dp, top = 12.dp, bottom = 12.dp, end = 6.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text("No llega tu ubicación", color = Marca.tinta, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                                Text(
                                    "Revisa que el GPS esté encendido y que tengas señal. " +
                                        (sesion.minutosSinUbicacion?.let { "Si sigue así $it minutos, el turno se cierra solo." } ?: "Si sigue así, el turno se cierra solo."),
                                    color = Marca.tinta, fontSize = 15.sp, lineHeight = 20.sp,
                                )
                            }
                            Cerrar(Marca.tinta) { amarilloCerrado = true }
                        }
                    }
                    Chequeo(refresco, alPedirPermisos = pedirPermisos)
                }
                if (ocupado) {
                    BloqueOcupado(sesion.ocupadoDesde ?: ahora, ahora)
                } else if (porTurnos) {
                    // En un celular pequeño lo importante, el puesto, se ve sin deslizar.
                    BloqueDeTurno(turnos, apretado = alto < 360.dp)
                } else {
                    Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.Top) {
                            Text(
                                when {
                                    suspendido -> "Suspendido hasta las $horaDeVuelta"
                                    enPausa -> "En pausa"
                                    sinPermiso && !rojoCerrado -> "No estás recibiendo carreras"
                                    sinPermiso -> "Sin ubicación"
                                    else -> "Esperando carrera"
                                },
                                fontSize = 32.sp, lineHeight = 38.sp, fontWeight = FontWeight.Bold,
                                color = if (sinPermiso) Marca.rojo else Marca.tinta,
                                modifier = Modifier.weight(1f),
                            )
                            if (sinPermiso && !rojoCerrado) Cerrar(Marca.rojo) { rojoCerrado = true }
                        }
                        Text(
                            when {
                                suspendido && turnos.activos ->
                                    "A las $horaDeVuelta vuelves a recibir carreras solo, sin tocar nada. Para enturnarte, quedarás de último."
                                suspendido -> "A las $horaDeVuelta vuelves a recibir carreras solo, sin tocar nada."
                                enPausa -> "No recibirás ofertas hasta que vuelvas a estar disponible."
                                sinPermiso -> "El teléfono no nos deja ver dónde estás, y sin eso no te podemos ofrecer carreras."
                                else -> "Te avisamos con alarma aunque el teléfono esté bloqueado."
                            },
                            fontSize = 17.sp, color = Marca.tinta.copy(alpha = 0.8f),
                        )
                        if (sinPermiso && !rojoCerrado) {
                            BotonGrande("Permitir ubicación") { pedirPermisos() }
                        } else if (sinPermiso) {
                            BotonSecundario("Ver cómo activarla") { rojoCerrado = false }
                        }
                        DuracionDelTurno(sesion.turnoDesde)
                        Tarjeta {
                            Dato("Carreras de hoy", "${sesion.carrerasHoy}")
                            Dato("Vehículo", sesion.placa ?: "—")
                        }
                    }
                }
                if (plataforma.depuracion) {
                    TextButton(
                        onClick = {
                            plataforma.mensajeBreve("Bloquea el teléfono: la alerta llega en 10 s")
                            Ofertas.probarEn(10_000)
                        },
                        modifier = Modifier.align(Alignment.CenterHorizontally),
                    ) { Text("Probar la alerta de oferta (en 10 s)", color = if (ocupado) Color.White else Marca.tinta) }
                }
            }
        }

        Column(
            Modifier.fillMaxWidth().background(Marca.fondo).navigationBarsPadding().padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            error?.let { Text(it, color = Marca.rojo, fontSize = 16.sp, lineHeight = 21.sp, fontWeight = FontWeight.Bold) }
            when {
                ocupado -> BotonGrande("Ya estoy libre", habilitado = !enviando, verde = true) { hacer { Sesion.reanudar() } }
                enPausa -> {
                    BotonSecundario("Taxis en el mapa") { Navegacion.ir(Vista.MAPA) }
                    // Suspendido no lleva botón: el servidor lo vuelve a poner disponible solo.
                    if (!suspendido) {
                        BotonGrande("Volver a estar disponible", habilitado = !enviando, verde = true) { hacer { Sesion.reanudar() } }
                    }
                }
                else -> PieDeEspera(turnos.takeIf { porTurnos }, enviando) { hacer(it) }
            }
        }
    }
}

/** «Ocupado» (15/12/2026): lleva un pasajero por su cuenta y cuánto hace. */
@Composable
private fun BloqueOcupado(desde: Long, ahora: Long) {
    Column(
        Modifier.fillMaxWidth().padding(20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("Ocupado", color = Color.White, fontSize = 40.sp, lineHeight = 46.sp, fontWeight = FontWeight.Bold)
        Text("Llevas un pasajero por tu cuenta", color = Color.White, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center)
        Text(ratoEnPalabras(desde, ahora), color = Color.White, fontSize = 52.sp, lineHeight = 66.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        Text("No te llegan carreras hasta que quedes libre.", color = Color.White, fontSize = 17.sp, lineHeight = 22.sp, textAlign = TextAlign.Center)
    }
}

@Composable
private fun DuracionDelTurno(desde: Long?) {
    if (desde == null) return
    var ahora by remember { mutableStateOf(ahoraMs()) }
    LaunchedEffect(Unit) {
        while (true) {
            ahora = ahoraMs()
            delay(30_000)
        }
    }
    val minutos = ((ahora - desde) / 60_000).coerceAtLeast(0)
    Text(
        "Turno abierto · ${minutos / 60} h ${minutos % 60} min",
        fontSize = 15.sp, fontWeight = FontWeight.Bold, color = Marca.tinta,
        modifier = Modifier.background(Marca.superficie, RoundedCornerShape(50)).padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

/* ----------------------------------------------------------------- resumen */

@Composable
fun PantallaResumen(sesion: EstadoSesion) {
    Columna {
        Spacer(Modifier.height(24.dp))
        Text("✓", fontSize = 56.sp, color = Marca.tinta, fontWeight = FontWeight.Bold)
        Text("Carrera finalizada", fontSize = 30.sp, fontWeight = FontWeight.Bold, color = Marca.tinta)
        // El código y lo que duró a bordo, como en la PWA (03/12/2026).
        sesion.carrera?.let { Text(it.codigo, color = Marca.apagado, fontSize = 14.sp, fontFamily = FontFamily.Monospace) }
        Text(
            if (sesion.encoladas > 0) "Se enviará a la oficina en cuanto haya señal."
            else "La oficina ya la tiene registrada.",
            color = Marca.apagado, fontSize = 17.sp,
        )
        Tarjeta {
            // Se mide al llegar al resumen y no cambia aunque se quede abierto.
            val minutosAbordo = remember(sesion.carrera?.rideId) {
                sesion.carrera?.abordoDesde?.let { ((ahoraMs() - it + 30_000) / 60_000).coerceAtLeast(1) }
            }
            minutosAbordo?.let { Dato("Con el pasajero a bordo", "$it min") }
            Dato("Carreras de hoy", "${sesion.carrerasHoy}")
        }
        BotonGrande("Volver a estar disponible", verde = true) { Sesion.volverADisponible() }
    }
}

/* ----------------------------------------------------------------- piezas */

@Composable
fun Columna(contenido: @Composable () -> Unit) {
    Column(
        // El teclado encoge la zona que se desliza (24/12/2026): por dentro, el campo
        // quedaba escondido detrás y no se veía lo que se escribía.
        Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) { contenido() }
}

@Composable
fun Tarjeta(contenido: @Composable () -> Unit) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = Marca.superficie),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
    ) { Column(Modifier.padding(16.dp)) { contenido() } }
}

@Composable
fun Dato(nombre: String, valor: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(nombre, color = Marca.apagado, fontSize = 15.sp)
        Text(valor, color = Marca.tinta, fontSize = 15.sp, fontWeight = FontWeight.Bold)
    }
}

/** El botón principal: amarillo, 64 dp, como los de la PWA. */
@Composable
fun BotonGrande(texto: String, habilitado: Boolean = true, verde: Boolean = false, alPulsar: () -> Unit) {
    // Verde solo para ponerse disponible: el verde es «taxi disponible».
    Button(
        onClick = alPulsar,
        enabled = habilitado,
        modifier = Modifier.fillMaxWidth().heightIn(min = if (verde) 76.dp else 64.dp),
        colors = if (verde) {
            ButtonDefaults.buttonColors(containerColor = Marca.disponible, contentColor = Color.White)
        } else {
            ButtonDefaults.buttonColors(containerColor = Marca.amarillo, contentColor = Marca.tinta)
        },
    ) { Text(texto, fontSize = if (verde) 24.sp else 20.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center) }
}

/**
 * Un enlace para leer algo fuera de la app (la política de privacidad):
 * subrayado, para que no se confunda con un botón ni con texto suelto.
 */
@Composable
fun EnlaceSubrayado(texto: String, alPulsar: () -> Unit) {
    Text(
        texto,
        color = Marca.apagado, fontSize = 15.sp,
        textDecoration = TextDecoration.Underline,
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().clickable(onClick = alPulsar).padding(vertical = 10.dp),
    )
}

/**
 * Lo que se puede tocar pero pesa poco (13/12/2026): con borde, siempre
 * reconocible como botón. Gris para lo que no debe llamar la atención.
 */
@Composable
fun BotonPequeno(texto: String, gris: Boolean = false, habilitado: Boolean = true, modifier: Modifier = Modifier, alPulsar: () -> Unit) {
    OutlinedButton(
        onClick = alPulsar,
        enabled = habilitado,
        modifier = modifier.heightIn(min = 44.dp),
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.5.dp, if (gris) Marca.linea else Marca.tinta),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
    ) {
        Text(
            texto,
            color = if (gris) Marca.apagado else Marca.tinta,
            fontSize = 15.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center,
        )
    }
}

@Composable
fun BotonSecundario(texto: String, habilitado: Boolean = true, alPulsar: () -> Unit) {
    // Esquinas de 12 y borde de tinta, como «Tomar una pausa» (13/12/2026):
    // antes unos eran redondos y otros cuadrados en la misma pantalla.
    OutlinedButton(
        onClick = alPulsar,
        enabled = habilitado,
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.5.dp, if (habilitado) Marca.tinta else Marca.linea),
    ) { Text(texto, color = Marca.tinta, fontSize = 17.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center) }
}
