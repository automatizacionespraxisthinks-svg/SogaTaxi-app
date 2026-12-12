package co.sogataxi.conductor

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * La app entera, igual en Android y en iPhone.
 *
 * `ofertaIntegrada`: la oferta se pinta aquí mismo, encima de todo. Android
 * la pasa en `true` (`MainActivity`): además de su pantalla propia sobre el
 * bloqueo (`OfertaActivity`), la oferta se ve dentro de la app si ya estaba
 * abierta o si esa pantalla se cerró con la oferta viva. En iPhone no existe
 * la pantalla sobre el bloqueo, y la oferta se ve al abrir la app.
 */
@Composable
fun AppConductor(ofertaIntegrada: Boolean = false) {
    TemaSogaTaxi {
        Box(Modifier.fillMaxSize()) {
            Raiz()
            AvisoBreve()
            AvisoImportante()
            if (ofertaIntegrada) {
                val oferta by Ofertas.flujo.collectAsState()
                oferta?.let { actual ->
                    Box(Modifier.fillMaxSize().background(Marca.tinta).safeDrawingPadding()) {
                        PantallaOferta(
                            oferta = actual,
                            alAceptar = {
                                Ofertas.aceptar(actual.rideId) { error ->
                                    if (error != null) plataforma.mensajeBreve(error)
                                }
                            },
                            alRechazar = { Ofertas.rechazar(actual.rideId) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun Raiz() {
    val escena = rememberCoroutineScope()
    val sesion by Sesion.flujo.collectAsState()
    val diag by Diagnostico.flujo.collectAsState()
    val versionNueva by Actualizacion.flujo.collectAsState()

    // Al volver a la app: el estado real de la API, y el turno alineado con
    // él. Si el turno está abierto pero el sistema lo mató, se vuelve a
    // iniciar desde aquí, que es primer plano.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        Avisos.quitar()
        Mensajes.enPantalla(true)
        escena.launch {
            Sesion.refrescar()
            Mensajes.cargar()
            alinearTurno(Sesion.flujo.value.fase, Diagnostico.flujo.value.turnoDesde != null)
            Actualizacion.revisar()
        }
    }

    // Cada vez que cambia la fase con la app en pantalla. No depende del
    // callback de «Iniciar turno»: al abrirlo la fase cambia, esa pantalla
    // se desmonta y su corrutina se cancela antes de poder llamarlo. La
    // primera composición se salta: la fase guardada puede ser vieja y la
    // alinea ON_RESUME después de preguntar a la API.
    val primeraFase = remember { mutableStateOf(true) }
    LaunchedEffect(sesion.fase) {
        if (primeraFase.value) {
            primeraFase.value = false
        } else {
            alinearTurno(sesion.fase, Diagnostico.flujo.value.turnoDesde != null)
        }
    }

    // Con la app atrás o el teléfono bloqueado nada queda «leído».
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { Mensajes.enPantalla(false) }

    // Los mensajes con la oficina (02/12/2026). Al cambiar de fase se vuelven
    // a pedir: abrir o cerrar turno cambia si puede escribir.
    val mensajes by Mensajes.flujo.collectAsState()
    val oferta by Ofertas.flujo.collectAsState()
    var verMensajes by remember { mutableStateOf(false) }
    val conSesion = sesion.fase != Fase.ACCESO
    LaunchedEffect(sesion.fase) { if (conSesion) Mensajes.cargar() }
    // Con una oferta en pantalla no hay mensajes abiertos ni franja.
    LaunchedEffect(oferta != null, conSesion) { if (oferta != null || !conSesion) verMensajes = false }
    // El menú solo existe con el turno abierto y sin carrera (etapa 3).
    val conMenu = sesion.fase == Fase.DISPONIBLE || sesion.fase == Fase.PAUSA
    LaunchedEffect(conMenu) { if (!conMenu) Navegacion.ir(Vista.PRINCIPAL) }
    val pedirMensajes by Navegacion.pedirMensajes.collectAsState()
    LaunchedEffect(pedirMensajes) { if (pedirMensajes > 0 && conSesion) verMensajes = true }
    AlRetroceder(verMensajes) { verMensajes = false }

    Column(Modifier.fillMaxSize().background(Marca.fondo)) {
        Cabecera(
            sesion, diag.turnoDesde != null, mensajes.sinLeer.takeIf { conSesion },
            alAbrirMenu = if (conMenu && !verMensajes) {
                { Navegacion.ir(if (Navegacion.flujo.value == Vista.MENU) Vista.PRINCIPAL else Vista.MENU) }
            } else {
                null
            },
        ) { verMensajes = true }
        if (verMensajes && conSesion) {
            PantallaMensajes(mensajes, alVolver = { verMensajes = false })
            return@Column
        }
        if (conSesion && oferta == null) {
            mensajes.pendiente?.let { FranjaDeMensaje(it, mensajes.puedeEscribir) { verMensajes = true } }
        }
        Letreros(sesion, versionNueva)
        when (sesion.fase) {
            Fase.ACCESO -> PantallaAcceso(sesion)
            Fase.FUERA_DE_TURNO -> PantallaFueraDeTurno(sesion, alAbrir = {
                alinearTurno(Fase.DISPONIBLE, false)
            })
            Fase.DISPONIBLE, Fase.PAUSA -> PantallaEnTurno(sesion, alCerrar = {
                plataforma.detenerTurno()
            })
            Fase.CARRERA -> PantallaCarrera(sesion)
            Fase.RESUMEN -> PantallaResumen(sesion)
        }
    }
}

/**
 * Aviso de un vistazo (03/12/2026): flota bajo la cabecera, en tinta, con
 * texto de 17 sp y una «x». Se va solo a los 4 segundos: el conductor está
 * conduciendo y no puede quedarse buscando dónde cerrarlo.
 */
@Composable
private fun BoxScope.AvisoBreve() {
    val sesion by Sesion.flujo.collectAsState()
    val texto = sesion.avisoBreve ?: return
    LaunchedEffect(texto) {
        delay(4_000)
        if (Sesion.flujo.value.avisoBreve == texto) Sesion.avisoBreve(null)
    }
    Row(
        Modifier
            .align(Alignment.TopCenter)
            .statusBarsPadding()
            .padding(top = 64.dp, start = 12.dp, end = 12.dp)
            .fillMaxWidth()
            .background(Marca.tinta, RoundedCornerShape(12.dp))
            .padding(start = 16.dp, top = 12.dp, bottom = 12.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(texto, color = Marca.sobreTinta, fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
        TextButton(onClick = { Sesion.avisoBreve(null) }) {
            Text("✕", color = Marca.sobreTinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
        }
    }
}

/**
 * Lo que no puede perderse (03/12/2026): sesión cerrada, código nuevo,
 * suspensión, turno cerrado por la oficina, una etapa que no se registró.
 * Tapa la pantalla hasta que el conductor toque «Entendido», igual que la PWA.
 */
@Composable
private fun AvisoImportante() {
    val sesion by Sesion.flujo.collectAsState()
    val oferta by Ofertas.flujo.collectAsState()
    val texto = sesion.aviso ?: return
    // Con una oferta en pantalla el aviso espera (03/12/2026), como en la
    // PWA: el diálogo va en su propia ventana y tapaba la oferta, que dura
    // segundos. Sigue guardado y sale en cuanto la oferta se va.
    if (oferta != null) return
    Dialog(onDismissRequest = {}, properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false)) {
        Column(
            Modifier.fillMaxWidth().background(Color.White, RoundedCornerShape(16.dp)).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                sesion.tituloDelAviso ?: "Aviso",
                color = Marca.tinta, fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold,
            )
            Text(texto, color = Marca.tinta.copy(alpha = 0.8f), fontSize = 18.sp, lineHeight = 24.sp)
            Spacer(Modifier.height(8.dp))
            // Tinta: «funciona, sigo». No es una acción de marca ni una alerta.
            Button(
                onClick = { Sesion.avisar(null) },
                modifier = Modifier.fillMaxWidth().height(64.dp),
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Marca.tinta, contentColor = Marca.sobreTinta),
            ) {
                Text("Entendido", fontSize = 20.sp, fontWeight = FontWeight.Bold)
            }
        }
    }
}

/** El turno corre en el teléfono si y solo si hay turno abierto en la oficina. */
private fun alinearTurno(fase: Fase, corriendo: Boolean) {
    val enTurno = fase == Fase.DISPONIBLE || fase == Fase.PAUSA || fase == Fase.CARRERA || fase == Fase.RESUMEN
    if (enTurno && !corriendo && plataforma.tienePermisoDeUbicacion()) plataforma.iniciarTurno()
    if (!enTurno && corriendo) plataforma.detenerTurno()
}

@Composable
private fun Cabecera(sesion: EstadoSesion, servicio: Boolean, sinLeer: Int?, alAbrirMenu: (() -> Unit)?, alAbrirMensajes: () -> Unit) {
    // En carrera, la franja de arriba lleva el color del estado (29/11/2026).
    val fondo = if (sesion.fase == Fase.CARRERA) colorDelEstado(sesion.estadoCarrera) else Marca.tinta
    Column(Modifier.background(fondo).statusBarsPadding()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            alAbrirMenu?.let { abrir ->
                Text(
                    "☰ Menú", color = Marca.tinta, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false,
                    modifier = Modifier
                        .background(Marca.sobreTinta, RoundedCornerShape(10.dp))
                        .clickable(onClickLabel = "Abrir el menú", onClick = abrir)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                )
                Spacer(Modifier.size(10.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(
                    if (alAbrirMenu != null) "SOGATAXI" else "SOGATAXI · Conductor",
                    color = Marca.sobreTinta, fontWeight = FontWeight.Bold, fontSize = 18.sp, maxLines = 1,
                )
                if (sesion.fase != Fase.ACCESO && Prefs.conductor != null) {
                    Text(
                        listOfNotNull(Prefs.conductor, sesion.placa?.takeIf { servicio }).joinToString(" · "),
                        color = Marca.sobreTinta.copy(alpha = 0.7f), fontSize = 13.sp,
                    )
                }
            }
            if (servicio) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Spacer(
                        Modifier.size(8.dp).background(if (sesion.enLinea) Marca.amarillo else Marca.rojoRelleno, CircleShape),
                    )
                    Spacer(Modifier.size(6.dp))
                    Text(if (sesion.enLinea) "En vivo" else "Sin señal", color = Marca.sobreTinta, fontSize = 13.sp)
                }
            }
            // El botón de mensajes, con lo que hay sin leer (02/12/2026).
            sinLeer?.let {
                Spacer(Modifier.size(10.dp))
                BotonDeMensajes(it, alAbrirMensajes)
            }
            // La campana (etapa 4): con el turno abierto, también en carrera.
            if (sesion.fase != Fase.ACCESO && sesion.fase != Fase.FUERA_DE_TURNO) {
                Spacer(Modifier.size(6.dp))
                BotonDeCampana()
            }
        }
        // La franja de marca: amarillo 60 %, rojo 20 %, verde 20 %.
        Row(Modifier.fillMaxWidth().height(4.dp)) {
            Spacer(Modifier.weight(3f).height(4.dp).background(Marca.amarillo))
            Spacer(Modifier.weight(1f).height(4.dp).background(Marca.rojoRelleno))
            Spacer(Modifier.weight(1f).height(4.dp).background(Marca.verdeRelleno))
        }
    }
}

/**
 * Lo que el conductor tiene que saber antes que nada, entre la cabecera y la
 * pantalla: etapas sin enviar, lo que dijo la oficina, una versión nueva y
 * los documentos que se le vencen. Sin nada que decir, no ocupa sitio.
 *
 * En carrera solo queda lo que afecta a la carrera: con un cliente a bordo
 * no va a actualizar la app ni a renovar el SOAT.
 */
@Composable
private fun Letreros(sesion: EstadoSesion, versionNueva: VersionNueva?) {
    val enCarrera = sesion.fase == Fase.CARRERA
    val version = versionNueva?.takeIf { !enCarrera }
    // Con turno abierto solo cuentan los papeles del conductor y los del carro
    // del turno, como en la PWA: el SOAT vencido de otro carro suyo no le
    // impide nada hoy.
    val conTurno = sesion.fase != Fase.ACCESO && sesion.fase != Fase.FUERA_DE_TURNO
    val placaDelTurno = sesion.placa?.takeIf { conTurno }
    val documentos = sesion.documentos
        .takeIf { !enCarrera && sesion.fase != Fase.ACCESO }.orEmpty()
        .filter { placaDelTurno == null || it.placa == null || it.placa.equals(placaDelTurno, ignoreCase = true) }
    val conDocumentos = documentos.any { it.bloquea || !it.visto } || (sesion.excepciones.isNotEmpty() && !enCarrera && sesion.fase != Fase.ACCESO)
    if (sesion.encoladas == 0 && version == null && !conDocumentos) return

    // Con tope y desplazamiento propio: en un teléfono pequeño, tres letreros
    // no pueden dejar sin sitio el botón de iniciar turno.
    Column(
        Modifier
            .fillMaxWidth()
            .heightIn(max = 260.dp)
            .verticalScroll(rememberScrollState())
            .padding(start = 12.dp, end = 12.dp, top = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (sesion.encoladas > 0) {
            val una = sesion.encoladas == 1
            Letrero(
                Tono.ALERTA,
                titulo = if (una) "Una etapa sin enviar" else "${sesion.encoladas} etapas sin enviar",
                texto = "Queda${if (una) "" else "n"} guardada${if (una) "" else "s"} en el teléfono y se envía${if (una) "" else "n"} al volver la señal.",
            )
        }
        version?.let {
            Letrero(
                if (it.obligatoria) Tono.CRITICO else Tono.EXITO,
                titulo = if (it.obligatoria) "Actualiza la app para abrir turno" else "Hay una versión nueva",
                texto = listOfNotNull(
                    it.nombre?.let { nombre -> "Versión $nombre." },
                    if (it.obligatoria) "La que tienes ya no funciona con la oficina." else "Instálala cuando estés sin carrera.",
                ).joinToString(" "),
                accion = "Actualizar",
                alPulsar = { plataforma.actualizar(it.enlace) },
            )
        }
        LetreroDeDocumentos(documentos, sesion.excepciones.takeIf { !enCarrera }.orEmpty()) { aviso ->
            Sesion.avisoLeido(aviso.id)
        }
    }
}

/* ------------------------------------------------------------------ oferta */

/** La oferta a pantalla completa, como una llamada entrante. */
@Composable
fun PantallaOferta(oferta: OfertaDeCarrera, alAceptar: () -> Unit, alRechazar: () -> Unit) {
    // Redondeado como en la PWA, y con el valor real desde el primer cuadro
    // (antes salía un «0» rojo un instante al abrir).
    fun quedan() = ((oferta.venceEn - ahoraMs() + 500) / 1000).coerceAtLeast(0)
    val restante = remember { mutableLongStateOf(quedan()) }
    // El aro se mide contra lo que quedaba al llegar, y se vuelve a llenar
    // cuando la ronda siguiente alarga el plazo (como en la PWA, 03/12/2026).
    val total = remember(oferta.venceEn) { ((oferta.venceEn - ahoraMs()) / 1000).coerceAtLeast(1) }
    val aceptando by Ofertas.aceptando.collectAsState()
    val ocupada = aceptando == oferta.rideId
    // Del despacho por turnos: la pantalla aprobada (etapa 3, pantalla 3).
    val porTurnos = oferta.porTurnos
    // Con el vencimiento como clave: cuando la ronda siguiente alarga el plazo,
    // la cuenta sigue contra el nuevo y no se queda en 0 con la oferta viva.
    LaunchedEffect(oferta.rideId, oferta.venceEn) {
        while (true) {
            restante.longValue = quedan()
            delay(250)
        }
    }

    if (porTurnos) {
        OfertaPorTurnos(oferta, restante.longValue, ocupada, alAceptar, alRechazar)
        return
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Marca.tinta)
            .padding(24.dp),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Column {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        when {
                            oferta.urgente -> "🚨 Urgente · el cliente lleva rato esperando"
                            oferta.ronda >= 4 -> "Ronda final · nueva carrera"
                            else -> "Ronda ${oferta.ronda} · nueva carrera"
                        },
                        color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.Bold,
                        modifier = Modifier
                            .background(if (oferta.urgente) Marca.rojoRelleno else Marca.buscando, RoundedCornerShape(50))
                            .padding(horizontal = 14.dp, vertical = 6.dp),
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(oferta.codigo, color = Marca.sobreTinta.copy(alpha = 0.6f), fontSize = 14.sp)
                }
                Spacer(Modifier.width(12.dp))
                AroDeCuentaAtras(restante.longValue, total)
            }
            Spacer(Modifier.height(12.dp))
            Text(
                "${oferta.etaMin} min · ${unDecimal(oferta.distanciaKm)} km",
                color = Marca.sobreTinta, fontSize = 40.sp, fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.height(20.dp))
            Text(oferta.recogida, color = Marca.sobreTinta, fontSize = 30.sp, fontWeight = FontWeight.Bold, lineHeight = 34.sp)
            oferta.referencia?.let {
                Spacer(Modifier.height(8.dp))
                Text(it, color = Marca.sobreTinta.copy(alpha = 0.8f), fontSize = 20.sp)
            }
            Spacer(Modifier.height(16.dp))
            Text(
                buildString {
                    append("${oferta.pasajeros} pasajero${if (oferta.pasajeros == 1) "" else "s"}")
                    if (oferta.pagoElectronico) append(" · ${textoDelPago(true, oferta.medioPago)}")
                    textoDelServicio(oferta.servicio)?.let { append(" · $it") }
                },
                color = Marca.sobreTinta.copy(alpha = 0.75f), fontSize = 16.sp,
            )
            oferta.notas?.let {
                Spacer(Modifier.height(12.dp))
                Text(
                    it,
                    color = Marca.sobreTinta, fontSize = 18.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .border(1.dp, Marca.sobreTinta.copy(alpha = 0.3f), RoundedCornerShape(8.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                )
            }
            Spacer(Modifier.height(12.dp))
            Text(
                "El teléfono del cliente aparece solo cuando aceptas.",
                color = Marca.sobreTinta.copy(alpha = 0.6f), fontSize = 14.sp,
            )
        }

        Column {
            Button(
                onClick = alAceptar,
                enabled = !ocupada,
                modifier = Modifier.fillMaxWidth().height(96.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = Marca.buscando, contentColor = Color.White,
                    disabledContainerColor = Marca.buscando.copy(alpha = 0.6f), disabledContentColor = Color.White,
                ),
            ) { Text(if (ocupada) "Aceptando…" else "ACEPTAR", fontSize = 30.sp, fontWeight = FontWeight.Bold) }
            Spacer(Modifier.height(4.dp))
            // Rechazar va pequeño: el botón grande es para aceptar.
            TextButton(
                onClick = alRechazar,
                enabled = !ocupada,
                modifier = Modifier.fillMaxWidth().height(48.dp),
            ) { Text("Rechazar", color = Marca.sobreTinta.copy(alpha = 0.75f), fontSize = 16.sp) }
        }
    }
}

/**
 * La oferta del despacho por turnos (etapa 3, pantalla 3). Arriba dice por
 * qué le llega: «Es tu turno en El Sol» o «Carrera cerca de ti». Debajo de
 * «Rechazar» dice qué pierde: es lo que decide en segundos.
 *
 * La que llega por turno va de otro color (pedido del 12/12/2026): amarillo
 * y negro, los de la pantalla donde está enturnado, para que la distinga sin
 * leer de las que salen por cercanía, que siguen en naranja.
 */
@Composable
private fun OfertaPorTurnos(oferta: OfertaDeCarrera, restante: Long, ocupada: Boolean, alAceptar: () -> Unit, alRechazar: () -> Unit) {
    val turno = oferta.turno
    val deTurno = turno != null
    Column(Modifier.fillMaxSize().background(if (deTurno) Marca.doradoClaro else Marca.superficie)) {
        Text(
            if (turno != null) "Es tu turno en ${turno.cola}" else "Carrera cerca de ti",
            color = if (deTurno) Marca.tinta else Color.White, fontSize = 22.sp, lineHeight = 27.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.fillMaxWidth().background(if (deTurno) Marca.amarillo else Marca.buscando).padding(horizontal = 20.dp, vertical = 16.dp),
        )
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(64.dp).border(4.dp, if (restante <= 3) Marca.rojoRelleno else Marca.tinta, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("$restante", color = if (restante <= 3) Marca.rojo else Marca.tinta, fontSize = 28.sp, fontWeight = FontWeight.Bold)
                }
                Spacer(Modifier.width(14.dp))
                Text(
                    when {
                        turno != null -> if (restante == 1L) "segundo para aceptar" else "segundos para aceptar"
                        else -> "segundos. Gana el primero que acepte"
                    },
                    color = Marca.tinta, fontSize = 18.sp, lineHeight = 23.sp,
                )
            }
            Text(oferta.recogida, color = Marca.tinta, fontSize = 27.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold)
            oferta.barrio?.let { Text("Barrio $it", color = Marca.tinta, fontSize = 20.sp) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Ficha("A ${distanciaEnPalabras(oferta.distanciaKm, corta = true)}")
                Ficha(textoDelPago(oferta.pagoElectronico, oferta.medioPago))
                if (oferta.pasajeros > 1) Ficha("${oferta.pasajeros} pasajeros")
            }
            textoDelServicio(oferta.servicio)?.let { Ficha(it) }
            if (oferta.urgente) {
                Text("El cliente lleva rato esperando.", color = Marca.rojo, fontSize = 17.sp, fontWeight = FontWeight.Bold)
            }
            if (oferta.aproximado) {
                Nota("Punto aproximado. Guíate por la dirección escrita.")
            }
            oferta.referencia?.let { Nota(it) }
            oferta.notas?.let { Nota(it) }
            if (turno == null && oferta.conservaPuesto) Nota("Conservas tu puesto en la cola.")
        }
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(
                onClick = alAceptar,
                enabled = !ocupada,
                modifier = Modifier.fillMaxWidth().height(96.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (deTurno) Marca.tinta else Marca.buscando, contentColor = Color.White,
                    disabledContainerColor = (if (deTurno) Marca.tinta else Marca.buscando).copy(alpha = 0.6f), disabledContentColor = Color.White,
                ),
            ) { Text(if (ocupada) "Aceptando…" else "Aceptar", fontSize = 29.sp, fontWeight = FontWeight.Bold) }
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = alRechazar, enabled = !ocupada, modifier = Modifier.height(52.dp)) {
                    Text("✕ Rechazar", color = Marca.tinta, fontSize = 17.sp, fontWeight = FontWeight.Bold)
                }
                Spacer(Modifier.width(10.dp))
                Text(
                    when {
                        turno == null -> "Sin sanción"
                        turno.sancionMin > 0 -> "Pierdes el turno y ${turno.sancionMin} minutos"
                        else -> "Pierdes el turno"
                    },
                    color = Marca.apagado, fontSize = 15.sp, lineHeight = 19.sp,
                )
            }
        }
    }
}

@Composable
private fun Ficha(texto: String) {
    Text(
        texto, color = Marca.tinta, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 1,
        modifier = Modifier.background(Marca.fondo, RoundedCornerShape(50)).padding(horizontal = 14.dp, vertical = 6.dp),
    )
}

@Composable
private fun Nota(texto: String) {
    Text(
        texto, color = Marca.tinta, fontSize = 18.sp, lineHeight = 23.sp,
        modifier = Modifier.fillMaxWidth().background(Marca.fondo, RoundedCornerShape(14.dp)).padding(14.dp),
    )
}

/** La cuenta atrás de la oferta: aro y segundos; en rojo los últimos 10 s, como en la PWA. */
@Composable
private fun AroDeCuentaAtras(restante: Long, total: Long) {
    val urgente = restante <= 10
    val color = if (urgente) Marca.rojoRelleno else Marca.amarillo
    val fraccion = (restante.toFloat() / total.toFloat()).coerceIn(0f, 1f)
    Box(Modifier.size(64.dp), contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize()) {
            val trazo = Stroke(width = 5.dp.toPx())
            drawArc(Marca.sobreTinta.copy(alpha = 0.2f), 0f, 360f, false, style = trazo)
            drawArc(color, -90f, 360f * fraccion, false, style = trazo)
        }
        Text("$restante", color = if (urgente) color else Marca.sobreTinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
    }
}
