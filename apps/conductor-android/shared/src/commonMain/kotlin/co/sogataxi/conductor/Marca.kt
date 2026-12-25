package co.sogataxi.conductor

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/** Los colores de packages/ui/src/styles/tokens.css. */
object Marca {
    val tinta = Color(0xFF141414)
    val sobreTinta = Color(0xFFF2F2F0)
    val amarillo = Color(0xFFFBD31A)
    val fondo = Color(0xFFF1F0EB)
    val superficie = Color.White
    val apagado = Color(0xFF545A60)
    /** El borde de lo que se toca y pesa poco (13/12/2026); el mismo gris fuerte del mapa. */
    val linea = Color(0xFFBDBAAE)
    val verdeRelleno = Color(0xFF028E33)
    val rojo = Color(0xFFB52D0B)
    val rojoRelleno = Color(0xFFDB3810)
    val naranja = Color(0xFFA35400)
    val dorado = Color(0xFFB38900)
    val doradoClaro = Color(0xFFFFF7D1)

    /*
     * Un color, un significado (29/11/2026), los mismos del panel:
     * verde disponible, gris pausa, naranja buscando taxi, azul en camino,
     * morado en el lugar, azul petróleo en curso. El rojo, solo alertas.
     */
    val disponible = Color(0xFF028E33)
    val pausaClaro = Color(0xFFEEEFF0)
    val buscando = Color(0xFFA35400)
    val enCamino = Color(0xFF1F5FD1)
    val enElLugar = Color(0xFF7B2FB5)
    val enCurso = Color(0xFF0A6C8C)
}

@Composable
fun TemaSogaTaxi(contenido: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = lightColorScheme(
            primary = Marca.amarillo,
            onPrimary = Marca.tinta,
            background = Marca.fondo,
            surface = Marca.superficie,
            onSurface = Marca.tinta,
            error = Marca.rojoRelleno,
        ),
        content = contenido,
    )
}

/** Los campos de escribir, en tinta (24/12/2026): en amarillo, el nombre del campo no se leía sobre el fondo claro. */
@Composable
fun coloresDeCampo() = OutlinedTextFieldDefaults.colors(
    focusedBorderColor = Marca.tinta, focusedLabelColor = Marca.tinta, cursorColor = Marca.tinta,
)
