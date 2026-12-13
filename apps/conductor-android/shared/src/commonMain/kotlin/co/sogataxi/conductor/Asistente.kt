package co.sogataxi.conductor

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect

/*
 * El asistente de la primera vez (13/12/2026).
 *
 * Al instalar por fuera de la tienda, los conductores se perdían entre los
 * permisos: la tarjeta «Prepara el teléfono» los mostraba todos juntos. La
 * primera vez que entran, ahora sale a pantalla completa un permiso a la
 * vez: para qué sirve, qué va a aparecer y qué tocar, con un solo botón.
 *
 * Ninguna app puede darse los permisos sola: Android exige que el conductor
 * toque «Permitir». El asistente solo lo lleva al sitio correcto. Cada paso
 * se marca listo al volver a la app con el permiso dado; lo que quede
 * pendiente sigue en la tarjeta y en «Revisar mi teléfono».
 */

private const val ASISTENTE_VISTO = "asistenteDePermisosVisto"

/** Si hay que mostrar el asistente: nunca terminado y con algo por permitir. */
fun asistentePendiente(): Boolean =
    plataforma.leer(ASISTENTE_VISTO) == null &&
        plataforma.requisitos().any { !it.listo && !it.automatico }

@Composable
fun AsistenteDePermisos(alTerminar: () -> Unit) {
    var refresco by remember { mutableIntStateOf(0) }
    val pedirPermisos = rememberPedirPermisos { refresco++ }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { refresco++ }
    val requisitos = remember(refresco) { plataforma.requisitos() }

    // Los pasos se fijan al abrir: así «Paso 2 de 5» no cambia al ir dando permisos.
    val pasos = remember { plataforma.requisitos().filter { !it.listo && !it.automatico }.map { it.nombre } }
    // Lo que se arregla sin preguntar (el volumen de alarma) se hace de una vez.
    LaunchedEffect(Unit) {
        plataforma.requisitos().filter { it.automatico && !it.listo }.forEach { it.arreglar?.invoke() }
        refresco++
    }

    var saltados by remember { mutableStateOf(setOf<String>()) }
    var confirmados by remember { mutableStateOf(setOf<String>()) }
    var intentado by remember { mutableStateOf<String?>(null) }
    val porNombre = requisitos.associateBy { it.nombre }

    val actual = pasos.firstOrNull { nombre ->
        val requisito = porNombre[nombre] ?: return@firstOrNull false
        nombre !in saltados && nombre !in confirmados &&
            (!requisito.listo || (requisito.confirmarAMano && intentado == nombre))
    }?.let { porNombre[it] }

    val terminar = {
        plataforma.guardar(ASISTENTE_VISTO, "1")
        alTerminar()
    }

    Column(
        Modifier.fillMaxSize().background(Marca.fondo).verticalScroll(rememberScrollState())
            .navigationBarsPadding().padding(horizontal = 20.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("Preparar el teléfono", color = Marca.tinta, fontSize = 20.sp, fontWeight = FontWeight.Bold)
        val hechos = if (actual == null) pasos.size else pasos.indexOf(actual.nombre)
        Text(
            if (actual == null) "Listo" else "Paso ${hechos + 1} de ${pasos.size}",
            color = Marca.apagado, fontSize = 15.sp,
        )
        Box(Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(50)).background(Color(0xFFE0DED6))) {
            Box(
                Modifier.fillMaxWidth(if (pasos.isEmpty()) 1f else hechos.toFloat() / pasos.size)
                    .fillMaxHeight().background(Marca.tinta, RoundedCornerShape(50)),
            )
        }

        if (actual == null) {
            Final(requisitos, alContinuar = terminar)
        } else {
            Paso(
                requisito = actual,
                yaIntentado = intentado == actual.nombre,
                alPulsar = {
                    intentado = actual.nombre
                    (actual.arreglar ?: pedirPermisos).invoke()
                },
                alConfirmar = { confirmados = confirmados + actual.nombre },
                alSaltar = { saltados = saltados + actual.nombre },
            )
        }
    }
}

@Composable
private fun Paso(
    requisito: Requisito,
    yaIntentado: Boolean,
    alPulsar: () -> Unit,
    alConfirmar: () -> Unit,
    alSaltar: () -> Unit,
) {
    Spacer(Modifier.height(6.dp))
    Text(requisito.icono, fontSize = 56.sp, modifier = Modifier.fillMaxWidth(), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
    Text(requisito.nombre, color = Marca.tinta, fontSize = 28.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold)
    requisito.detalle?.let { Text(it, color = Marca.tinta, fontSize = 18.sp, lineHeight = 24.sp) }
    requisito.instruccion?.let {
        Tarjeta {
            Text("Qué hacer", color = Marca.apagado, fontSize = 14.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(4.dp))
            Text(it, color = Marca.tinta, fontSize = 17.sp, lineHeight = 23.sp)
        }
    }
    if (yaIntentado && !requisito.listo && !requisito.confirmarAMano) {
        Text(
            "Todavía no está permitido. Toca el botón otra vez y sigue lo que dice arriba.",
            color = Marca.rojo, fontSize = 16.sp, lineHeight = 21.sp, fontWeight = FontWeight.Bold,
        )
    }
    Spacer(Modifier.height(4.dp))
    val texto = when {
        requisito.arreglar == null -> "Permitir"
        requisito.accion == "Permitir" || requisito.accion == "Abrir" -> "Abrir ajustes"
        else -> requisito.accion
    }
    if (requisito.confirmarAMano && yaIntentado) {
        BotonGrande("Ya lo activé", alPulsar = alConfirmar)
        BotonSecundario("Abrir otra vez", alPulsar = alPulsar)
    } else {
        BotonTinta(texto, alPulsar = alPulsar)
    }
    EnlaceSubrayado("Hacerlo después", alSaltar)
}

@Composable
private fun Final(requisitos: List<Requisito>, alContinuar: () -> Unit) {
    val faltan = requisitos.filterNot { it.listo || it.automatico }
    Spacer(Modifier.height(6.dp))
    Text(if (faltan.isEmpty()) "✅" else "📋", fontSize = 56.sp, modifier = Modifier.fillMaxWidth(), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
    Text(
        if (faltan.isEmpty()) "Tu teléfono está listo"
        else if (faltan.size == 1) "Falta un paso" else "Faltan ${faltan.size} pasos",
        color = Marca.tinta, fontSize = 28.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold,
    )
    Text(
        if (faltan.isEmpty()) "Ya puedes recibir carreras con el teléfono bloqueado."
        else "Puedes ${if (faltan.size == 1) "hacerlo" else "hacerlos"} después en la tarjeta «Prepara el teléfono» o en Menú › Revisar mi teléfono.",
        color = Marca.tinta, fontSize = 17.sp, lineHeight = 23.sp,
    )
    Tarjeta {
        requisitos.forEach { requisito ->
            Row(Modifier.padding(vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    if (requisito.listo) "✓" else "✕",
                    color = if (requisito.listo) Marca.disponible else Marca.rojo,
                    fontSize = 18.sp, fontWeight = FontWeight.Bold,
                )
                Spacer(Modifier.width(10.dp))
                Text(requisito.nombre, color = Marca.tinta, fontSize = 16.sp)
            }
        }
    }
    BotonGrande("Continuar", alPulsar = alContinuar)
}
