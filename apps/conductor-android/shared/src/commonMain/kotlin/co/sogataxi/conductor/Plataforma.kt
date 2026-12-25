package co.sogataxi.conductor

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.ImageBitmap

/**
 * Lo que cada sistema hace a su manera.
 *
 * Todo lo demás (la sesión, la cola sin señal, el motor del turno, las
 * pantallas) es el mismo código en Android y en iPhone. Aquí queda solo lo
 * que no se puede compartir: dónde se guarda, cómo se habla por la red, cómo
 * suena una oferta y cómo se sostiene el GPS con la pantalla apagada.
 *
 * Android la implementa en `app/` (`PlataformaAndroid`), iPhone en
 * `shared/src/iosMain` (`PlataformaIos`).
 */
interface Plataforma {
    /** La API de esta versión; en depuración se puede cambiar en el acceso. */
    val apiBasePorDefecto: String
    val apiEditable: Boolean
    val depuracion: Boolean

    /** «OPPO CPH2591», «iPhone 13»: queda registrado en la cuenta al entrar. */
    val dispositivo: String

    /**
     * El número de versión instalado, para avisar si hay una más nueva.
     * Nulo donde la app no se actualiza descargando un archivo.
     */
    val versionDeLaApp: Int?

    /**
     * La tienda de esta copia, «play» en Android (24/12/2026). La API la usa
     * para distinguirla de las que se instalaron antes con el archivo suelto,
     * que no la dicen y no se pueden actualizar solas desde la tienda.
     */
    val tienda: String? get() = null

    /* ---------------------------------------------------- almacenamiento */

    fun leer(clave: String): String?

    /** `yaMismo`: no vuelve hasta que está en el disco (la cola de etapas). */
    fun guardar(clave: String, valor: String?, yaMismo: Boolean = false)

    /** El token del conductor, cifrado por el sistema (Keystore / Llavero). */
    fun leerSecreto(): String?
    fun guardarSecreto(valor: String?)

    fun uuid(): String

    /* --------------------------------------------------------------- red */

    /** Lanza [SinSenal] si no hubo respuesta del servidor. */
    suspend fun http(
        metodo: String,
        url: String,
        cabeceras: Map<String, String>,
        cuerpo: String?,
        tiempoMs: Int,
    ): RespuestaHttp

    /* ------------------------------------------------------------- turno */

    fun tienePermisoDeUbicacion(): Boolean

    /**
     * Ubicación «todo el tiempo», también con la app cerrada. Es lo que se
     * exige para abrir turno. Por defecto, lo mismo que la de arriba (iPhone
     * la pide aparte en su arranque).
     */
    fun tieneUbicacionSiempre(): Boolean = tienePermisoDeUbicacion()

    /** Si a este conductor no se le ha dicho todavía para qué se usa su ubicación (24/12/2026). */
    fun faltaElAvisoDeUbicacion(): Boolean = false

    /** Si lo leyó y dijo que no: su ubicación no se registra hasta que lo acepte. */
    fun rechazoElAvisoDeUbicacion(): Boolean = false

    /** Quita de la pantalla el aviso de ubicación, sin contarlo como un no: llegó una oferta. */
    fun cerrarAvisoDeUbicacion() {}

    /** La oficina le cambió el código al conductor: lo que contestó pasa al nuevo. */
    fun cambiarDuenoDelAviso(viejo: String, nuevo: String) {}

    /** Lo que falta permitir para que el turno funcione con el teléfono bloqueado. */
    fun requisitos(): List<Requisito>

    /** Solo desde la app en pantalla: de ahí sale el permiso para seguir en segundo plano. */
    fun iniciarTurno()
    fun detenerTurno()

    /* ----------------------------------------------------------- ofertas */

    /** La oferta entra como una llamada: aviso del sistema encima del bloqueo. */
    fun presentarOferta(oferta: OfertaDeCarrera)

    /**
     * La misma oferta en la ronda siguiente (03/12/2026): se cambia el aviso
     * ya puesto (en Android, su plazo de vida) sin volver a sonar ni a abrir
     * la pantalla completa. Por defecto no hace nada: en iPhone volver a
     * presentarla la haría sonar otra vez, y su aviso no vence solo.
     */
    fun actualizarOferta(oferta: OfertaDeCarrera) {}
    fun retirarOferta()
    fun sonarAlarma()
    fun callarAlarma()

    /**
     * Dice una frase en voz alta (etapa 3): el barrio y la distancia de la
     * oferta. Por defecto no hace nada: si el teléfono no tiene voz en
     * español, la oferta se ve y suena igual.
     */
    fun decir(frase: String) {}
    fun callarVoz() {}

    /* ------------------------------------------------------------ avisos */

    fun avisar(id: Int, titulo: String, texto: String)
    fun quitarAviso(id: Int)

    /**
     * Un mensaje de la oficina (02/12/2026): suena una vez, con el sonido de
     * los avisos y no con la alarma de las ofertas. Android le da su propio
     * canal para que el conductor le pueda poner otro tono.
     */
    fun avisarMensaje(texto: String) = avisar(Avisos.MENSAJE, "Mensaje de la oficina", texto)

    /* -------------------------------------------------------------- otros */

    fun abrirEnlace(enlace: String)

    /**
     * Lleva a instalar la versión nueva: en Android, la ficha de SOGATAXI en
     * Play Store. Por defecto, el enlace que dice la oficina.
     */
    fun actualizar(enlace: String) = abrirEnlace(enlace)

    fun llamar(telefono: String)
    fun mensajeBreve(texto: String)

    /** Una vibración corta, sin sonido: la única señal de que la campana quedó oprimida. */
    fun vibrar() {}

    /** Al registro del sistema, solo en depuración (los eventos llevan direcciones). */
    fun registrar(texto: String)
}

/** La política de privacidad, publicada junto a la aplicación del conductor. */
const val ENLACE_DE_PRIVACIDAD = "https://conductor.sogataxi.praxisia.org/privacidad.html"

/** Se asigna una vez, al arrancar la app, antes de tocar nada más. */
lateinit var plataforma: Plataforma

class RespuestaHttp(
    val estado: Int,
    val cuerpo: ByteArray,
    /** La hora del servidor (cabecera `Date`), si la plataforma la lee: ver `Reloj`. */
    val fecha: Long? = null,
)

class SinSenal(
    causa: Throwable? = null,
    /** Lo que hay que decirle al conductor cuando no es falta de señal (la fecha mal puesta). */
    val aviso: String? = null,
) : Exception("Sin señal", causa)

/**
 * Un permiso o ajuste del teléfono. `detalle` dice para qué sirve y `accion`
 * es el texto de su botón. `arreglar` nulo: se resuelve pidiendo los permisos.
 */
class Requisito(
    val nombre: String,
    val listo: Boolean,
    val detalle: String? = null,
    val accion: String = "Permitir",
    /** Para el asistente de la primera vez (13/12/2026): un dibujo y qué tocar. */
    val icono: String = "✅",
    val instruccion: String? = null,
    /** Lo que Android no deja comprobar (el inicio automático): el conductor confirma. */
    val confirmarAMano: Boolean = false,
    /** Se arregla solo, sin preguntar (el volumen de alarma): no es un paso del asistente. */
    val automatico: Boolean = false,
    /** Va al final: los permisos lo pasan como lambda tras el paréntesis. */
    val arreglar: (() -> Unit)? = null,
)

/** Los avisos al conductor que no son ofertas. El 1 es el turno y el 2 la oferta. */
object Avisos {
    const val INTERRUMPIDO = 3
    const val SIN_GPS = 4
    /** El cliente cambió la dirección o agregó una indicación (30/11/2026). */
    const val CAMBIO_DE_DIRECCION = 5
    /** Un mensaje de la oficina sin leer (02/12/2026). */
    const val MENSAJE = 6
    /** Un aviso de su carrera: cambió el pago o se la soltaron (03/12/2026). */
    const val CARRERA = 7
    /** Algo cambió en su turno de la cola (etapa 3). */
    const val TURNO = 8

    fun turnoInterrumpido() = plataforma.avisar(
        INTERRUMPIDO,
        "Tu turno se interrumpió",
        "El teléfono cerró la app y dejó de enviar tu ubicación. No estás recibiendo carreras: abre SOGATAXI para seguir en turno.",
    )

    /**
     * Cuándo se quitó por última vez el aviso de «No llega tu ubicación» al
     * abrir la app (02/12/2026). El motor del turno lo mira para volver a
     * avisar si el conductor abrió la app y no arregló nada.
     */
    var sinGpsQuitadoEn = 0L
        internal set

    /** Al volver a la app, los avisos de «abre SogaTaxi» ya cumplieron. */
    fun quitar() {
        plataforma.quitarAviso(INTERRUMPIDO)
        plataforma.quitarAviso(SIN_GPS)
        plataforma.quitarAviso(TURNO)
        plataforma.quitarAviso(CARRERA)
        sinGpsQuitadoEn = ahoraMs()
    }
}

/** Pide los permisos del turno y avisa al terminar, se hayan dado o no. */
@Composable
expect fun rememberPedirPermisos(alTerminar: () -> Unit): () -> Unit

/** El botón «atrás» del teléfono, mientras `activo`. En iPhone no existe y no hace nada. */
@Composable
expect fun AlRetroceder(activo: Boolean, accion: () -> Unit)

/** La foto del lugar: de los bytes de la API a algo que Compose pinta. */
expect fun decodificarImagen(bytes: ByteArray): ImageBitmap?
