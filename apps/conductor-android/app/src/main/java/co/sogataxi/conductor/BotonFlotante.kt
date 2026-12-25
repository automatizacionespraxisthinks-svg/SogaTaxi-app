package co.sogataxi.conductor

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs

/**
 * El botón flotante (etapa 3, pantalla 2): el logo de SOGATAXI encima de
 * cualquier aplicación mientras el turno esté abierto. Solo Android.
 *
 * El aro y el texto dicen cómo va: verde «Puesto 4» o «Disponible», azul
 * petróleo «En carrera» u «Ocupado», gris «En pausa», rojo «Sin GPS». Un toque abre
 * SOGATAXI; dejarlo oprimido muestra «Abrir SOGATAXI» y «Cerrar aplicación»
 * (pregunta antes, y con una carrera en curso no deja); arrastrarlo lo mueve.
 *
 * Necesita el permiso «Mostrar sobre otras aplicaciones». Sin él no se
 * muestra y todo lo demás funciona igual; cada 5 s se vuelve a mirar, así
 * aparece solo cuando el conductor lo permite. Con SOGATAXI en pantalla se
 * esconde: ahí estorba y no dice nada que la pantalla no diga.
 *
 * Con vistas de Android y no con Compose: vive en el servicio del turno, que
 * no tiene la actividad que Compose necesita.
 */
class BotonFlotante(private val contexto: Context) {
    private val ventanas = contexto.getSystemService(WindowManager::class.java)
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var vigia: Job? = null
    private var boton: Disco? = null
    private var panel: View? = null
    private var lugar: WindowManager.LayoutParams? = null
    private var arrastrando = false

    /** Lo que dice el botón: el texto y el color del aro. */
    data class Estado(val texto: String, val color: Int)

    fun iniciar() {
        vigia?.cancel()
        vigia = escena.launch {
            while (true) {
                runCatching { alinear() }.onFailure { Diagnostico.evento("Botón flotante: ${it.javaClass.simpleName}") }
                delay(2_000)
            }
        }
    }

    fun detener() {
        vigia?.cancel()
        vigia = null
        quitarPanel()
        quitarBoton()
        escena.cancel()
    }

    /** Lo pone, lo quita o le cambia el texto, según cómo esté todo ahora. */
    private fun alinear() {
        val sesion = Sesion.flujo.value
        val enTurno = sesion.fase == Fase.DISPONIBLE || sesion.fase == Fase.PAUSA || sesion.fase == Fase.OCUPADO || sesion.fase == Fase.CARRERA || sesion.fase == Fase.RESUMEN
        val seVe = enTurno && permitido(contexto) && !Mensajes.visible.value && Ofertas.flujo.value == null
        if (!seVe) {
            // El panel abierto es de la propia app: con una oferta se quita; si no, se deja.
            if (Ofertas.flujo.value != null || !enTurno) quitarPanel()
            quitarBoton()
            return
        }
        val estado = estadoDe(sesion)
        val actual = boton
        if (actual == null) {
            poner(estado)
        } else {
            actual.mostrar(estado)
            acomodar()
        }
    }

    private fun estadoDe(sesion: EstadoSesion): Estado {
        val turno = Turnos.flujo.value.turno
        val ultima = Diagnostico.flujo.value.ultimaLectura ?: Diagnostico.flujo.value.turnoDesde ?: System.currentTimeMillis()
        val sinGps = !plataforma.tienePermisoDeUbicacion() || System.currentTimeMillis() - ultima > SIN_GPS_MS
        return when {
            sesion.fase == Fase.PAUSA -> Estado("En pausa", GRIS)
            sinGps -> Estado("Sin GPS", ROJO)
            sesion.fase == Fase.OCUPADO -> Estado("Ocupado", PETROLEO)
            sesion.fase == Fase.CARRERA -> Estado("En carrera", PETROLEO)
            turno != null && turno.puesto > 0 -> Estado("Puesto ${turno.puesto}", VERDE)
            else -> Estado("Disponible", VERDE)
        }
    }

    /* --------------------------------------------------------------- el botón */

    @SuppressLint("ClickableViewAccessibility")
    private fun poner(estado: Estado) {
        val vista = Disco(contexto).apply { mostrar(estado) }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            val (donde, aQueAltura) = lugarDe(vista)
            x = donde
            y = aQueAltura
        }
        vista.setOnTouchListener(Gestos(params))
        vista.contentDescription = "SOGATAXI: ${estado.texto}"
        ventanas.addView(vista, params)
        boton = vista
        lugar = params
    }

    /** Donde lo dejó la última vez —la primera, arriba a la derecha—, siempre dentro de la pantalla. */
    private fun lugarDe(vista: Disco): Pair<Int, Int> {
        val (ancho, alto) = ventanas.currentWindowMetricsCompat()
        val x = plataforma.leer(CLAVE_X)?.toIntOrNull() ?: (ancho - vista.anchoPx - dp(8))
        val y = plataforma.leer(CLAVE_Y)?.toIntOrNull() ?: dp(150)
        return x.coerceIn(0, (ancho - vista.anchoPx).coerceAtLeast(0)) to y.coerceIn(0, (alto - vista.altoPx).coerceAtLeast(0))
    }

    /** Al girar el teléfono el botón quedaba por fuera (24/12/2026): se vuelve a meter, y al enderezarlo regresa a su sitio. */
    private fun acomodar() {
        val vista = boton ?: return
        val params = lugar ?: return
        if (arrastrando) return
        val (x, y) = lugarDe(vista)
        if (params.x == x && params.y == y) return
        params.x = x
        params.y = y
        runCatching { ventanas.updateViewLayout(vista, params) }
    }

    private fun quitarBoton() {
        arrastrando = false
        boton?.let { runCatching { ventanas.removeView(it) } }
        boton = null
        lugar = null
    }

    /** Un toque abre la app; oprimido, el menú; arrastrado, se mueve. */
    private inner class Gestos(private val params: WindowManager.LayoutParams) : View.OnTouchListener {
        private val holgura = ViewConfiguration.get(contexto).scaledTouchSlop
        private var x0 = 0f
        private var y0 = 0f
        private var px = 0
        private var py = 0
        private var movido = false
        private var largo = false
        private var espera: Job? = null

        @SuppressLint("ClickableViewAccessibility")
        override fun onTouch(vista: View, e: MotionEvent): Boolean {
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    x0 = e.rawX
                    y0 = e.rawY
                    px = params.x
                    py = params.y
                    movido = false
                    largo = false
                    espera?.cancel()
                    espera = escena.launch {
                        delay(ViewConfiguration.getLongPressTimeout().toLong())
                        if (!movido) {
                            largo = true
                            vista.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
                            abrirMenu()
                        }
                    }
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - x0
                    val dy = e.rawY - y0
                    if (!movido && (abs(dx) > holgura || abs(dy) > holgura)) {
                        movido = true
                        arrastrando = true
                        espera?.cancel()
                    }
                    if (movido && !largo) {
                        val (ancho, alto) = ventanas.currentWindowMetricsCompat()
                        params.x = (px + dx.toInt()).coerceIn(0, (ancho - vista.width).coerceAtLeast(0))
                        params.y = (py + dy.toInt()).coerceIn(0, (alto - vista.height).coerceAtLeast(0))
                        runCatching { ventanas.updateViewLayout(vista, params) }
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    espera?.cancel()
                    if (movido) {
                        plataforma.guardar(CLAVE_X, params.x.toString(), false)
                        plataforma.guardar(CLAVE_Y, params.y.toString(), false)
                        arrastrando = false
                    } else if (!largo && e.actionMasked == MotionEvent.ACTION_UP) {
                        abrirLaApp()
                    }
                }
            }
            return true
        }
    }

    private fun abrirLaApp() {
        quitarPanel()
        runCatching {
            contexto.startActivity(
                Intent(contexto, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
            )
        }.onFailure { Diagnostico.evento("El botón no pudo abrir la app: ${it.javaClass.simpleName}") }
    }

    /* ---------------------------------------------------------------- el menú */

    private fun abrirMenu() {
        mostrarPanel {
            addView(opcion("Abrir SOGATAXI", TINTA, Color.WHITE) { abrirLaApp() })
            addView(opcion("Cerrar aplicación", Color.WHITE, ROJO_TEXTO) { preguntarAntesDeCerrar() })
        }
    }

    private fun preguntarAntesDeCerrar() {
        val fase = Sesion.flujo.value.fase
        if (fase == Fase.CARRERA) {
            mostrarPanel {
                addView(titulo("Llevas una carrera"))
                addView(texto("Termínala antes de cerrar SOGATAXI."))
                addView(opcion("Entendido", TINTA, Color.WHITE) { quitarPanel() })
            }
            return
        }
        mostrarPanel {
            addView(titulo("¿Cerrar SOGATAXI?"))
            addView(texto("Se cierra tu turno y dejas de recibir carreras."))
            addView(opcion("Sí, cerrar", TINTA, Color.WHITE) { cerrarLaApp() })
            addView(opcion("No, seguir en turno", Color.WHITE, TINTA) { quitarPanel() })
        }
    }

    private fun cerrarLaApp() {
        quitarPanel()
        escena.launch {
            // Otra vez: pudo aceptar una carrera mientras leía la pregunta.
            if (Sesion.flujo.value.fase == Fase.CARRERA) {
                Toast.makeText(contexto, "Llevas una carrera: termínala antes de cerrar.", Toast.LENGTH_LONG).show()
                return@launch
            }
            val error = Sesion.cerrarTurno()
            if (error != null) {
                Toast.makeText(contexto, error, Toast.LENGTH_LONG).show()
                return@launch
            }
            Toast.makeText(contexto, "Turno cerrado. Ya no recibes carreras.", Toast.LENGTH_LONG).show()
            plataforma.detenerTurno()
        }
    }

    /** Un panel al centro, sobre un fondo oscuro que se toca para quitarlo. */
    private fun mostrarPanel(contenido: LinearLayout.() -> Unit) {
        quitarPanel()
        val tarjeta = LinearLayout(contexto).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(Color.WHITE)
                cornerRadius = dp(18).toFloat()
            }
            setPadding(dp(18), dp(18), dp(18), dp(10))
            isClickable = true
            contenido()
        }
        val fondo = FrameLayout(contexto).apply {
            setBackgroundColor(0x99000000.toInt())
            setOnClickListener { quitarPanel() }
            addView(
                tarjeta,
                FrameLayout.LayoutParams(dp(290), FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER),
            )
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT,
        )
        runCatching {
            ventanas.addView(fondo, params)
            panel = fondo
        }
    }

    private fun quitarPanel() {
        panel?.let { runCatching { ventanas.removeView(it) } }
        panel = null
    }

    private fun titulo(letras: String) = TextView(contexto).apply {
        text = letras
        setTextColor(TINTA)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 21f)
        typeface = Typeface.DEFAULT_BOLD
        setPadding(dp(2), 0, dp(2), dp(6))
    }

    private fun texto(letras: String) = TextView(contexto).apply {
        text = letras
        setTextColor(TINTA)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
        setPadding(dp(2), 0, dp(2), dp(12))
    }

    private fun opcion(letras: String, fondo: Int, color: Int, alPulsar: () -> Unit) = TextView(contexto).apply {
        text = letras
        setTextColor(color)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f)
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        minHeight = dp(60)
        background = GradientDrawable().apply {
            setColor(fondo)
            cornerRadius = dp(12).toFloat()
            if (fondo == Color.WHITE) setStroke(dp(1), 0xFFC9C7BF.toInt())
        }
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            .apply { bottomMargin = dp(8) }
        setOnClickListener { alPulsar() }
    }

    private fun dp(n: Int): Int = (n * contexto.resources.displayMetrics.density + 0.5f).toInt()

    /* ----------------------------------------------------------- el dibujo */

    /** El logo en un disco oscuro con su aro, y debajo el texto en una pastilla. */
    private class Disco(context: Context) : View(context) {
        private val d = context.resources.displayMetrics.density
        private val logo: Bitmap? = runCatching { BitmapFactory.decodeResource(resources, R.drawable.ic_launcher_logo) }.getOrNull()
        private val pintura = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        private val recorte = Path()
        // Se reusan en cada dibujo: crear objetos en onDraw hace trabajar de más al recolector.
        private val origen = Rect()
        private val destino = RectF()
        private val pastilla = RectF()
        private val letras = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            typeface = Typeface.DEFAULT_BOLD
            textAlign = Paint.Align.CENTER
            // 13 sp, respetando el tamaño de letra del teléfono.
            textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 13f, context.resources.displayMetrics)
        }
        private var estado = Estado("Disponible", VERDE)
        val anchoPx = (84 * d).toInt()
        val altoPx = (82 * d).toInt()

        fun mostrar(nuevo: Estado) {
            if (nuevo == estado) return
            estado = nuevo
            contentDescription = "SOGATAXI: ${nuevo.texto}"
            invalidate()
        }

        override fun onMeasure(ancho: Int, alto: Int) = setMeasuredDimension(anchoPx, altoPx)

        override fun onDraw(canvas: Canvas) {
            val cx = width / 2f
            val radio = 30 * d
            val cy = radio + 3 * d
            // La sombra, para que se distinga sobre un mapa claro.
            pintura.style = Paint.Style.FILL
            pintura.color = 0x55000000
            canvas.drawCircle(cx, cy + 2 * d, radio + 1 * d, pintura)
            // El aro del estado y el disco oscuro del logo.
            pintura.color = estado.color
            canvas.drawCircle(cx, cy, radio, pintura)
            pintura.color = TINTA
            canvas.drawCircle(cx, cy, radio - 5 * d, pintura)
            logo?.let {
                // El dibujo trae un cuadro blanco alrededor del emblema: se recorta
                // en círculo y se agranda para que el emblema llene el disco.
                val r = radio - 5 * d
                val mitad = r * AMPLIACION_DEL_LOGO
                recorte.reset()
                recorte.addCircle(cx, cy, r, Path.Direction.CW)
                canvas.save()
                canvas.clipPath(recorte)
                origen.set(0, 0, it.width, it.height)
                destino.set(cx - mitad, cy - mitad, cx + mitad, cy + mitad)
                canvas.drawBitmap(it, origen, destino, pintura)
                canvas.restore()
            }
            // La pastilla con el texto, montada sobre el borde de abajo.
            val anchoTexto = letras.measureText(estado.texto)
            val medio = (anchoTexto / 2 + 9 * d).coerceAtMost(width / 2f)
            val arriba = cy + radio - 8 * d
            val abajo = arriba + 20 * d
            pintura.color = estado.color
            pastilla.set(cx - medio, arriba, cx + medio, abajo)
            canvas.drawRoundRect(pastilla, 10 * d, 10 * d, pintura)
            canvas.drawText(estado.texto, cx, abajo - 6 * d, letras)
        }
    }

    companion object {
        private const val CLAVE_X = "botonFlotanteX"

        /** El emblema ocupa cerca de dos tercios del cuadro del logo. */
        private const val AMPLIACION_DEL_LOGO = 1.42f
        private const val CLAVE_Y = "botonFlotanteY"

        /** Un minuto sin una lectura: el mismo plazo de «No llega tu ubicación» en la pantalla. */
        private const val SIN_GPS_MS = 60_000L

        // Un color, un significado: los mismos del panel y de la app.
        private const val VERDE = 0xFF028E33.toInt()
        private const val PETROLEO = 0xFF0A6C8C.toInt()
        private const val GRIS = 0xFF6B7178.toInt()
        private const val ROJO = 0xFFDB3810.toInt()
        private const val ROJO_TEXTO = 0xFFB52D0B.toInt()
        private const val TINTA = 0xFF141414.toInt()

        fun permitido(context: Context): Boolean = Settings.canDrawOverlays(context)
    }
}

/** El ancho y el alto de la pantalla, en píxeles. */
private fun WindowManager.currentWindowMetricsCompat(): Pair<Int, Int> =
    if (android.os.Build.VERSION.SDK_INT >= 30) {
        currentWindowMetrics.bounds.let { it.width() to it.height() }
    } else {
        val medidas = android.util.DisplayMetrics()
        @Suppress("DEPRECATION")
        defaultDisplay.getRealMetrics(medidas)
        medidas.widthPixels to medidas.heightPixels
    }
