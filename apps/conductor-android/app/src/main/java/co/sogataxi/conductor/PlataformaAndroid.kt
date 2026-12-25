package co.sogataxi.conductor

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.location.LocationManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.util.UUID

/**
 * Android: lo que el código común (`shared`) le pide al sistema.
 *
 * Preferencias con el token cifrado por el Keystore, HttpURLConnection, la
 * oferta como notificación de pantalla completa con la alarma del teléfono,
 * y el turno como servicio en primer plano (`TurnoService`).
 */
class PlataformaAndroid(private val app: Context) : Plataforma {
    private val prefs: SharedPreferences = app.getSharedPreferences("sogataxi", Context.MODE_PRIVATE)

    init {
        // La fase 0 guardaba el token en claro: se cifra y se borra el viejo.
        // Si el Keystore falla aquí, la app no se cae al arrancar: el
        // conductor vuelve a entrar con su código.
        prefs.getString("token", null)?.let { viejo ->
            runCatching { prefs.edit().putString("tokenCifrado", Cifrado.cifrar(viejo)).remove("token").apply() }
                .onFailure { prefs.edit().remove("token").apply() }
        }
        // La fase 0 guardaba aquí la carrera en curso; ahora la dice la API.
        prefs.edit().remove("rideId").apply()
    }

    override val apiBasePorDefecto: String = BuildConfig.API_BASE
    override val apiEditable: Boolean = BuildConfig.API_EDITABLE
    override val depuracion: Boolean = BuildConfig.DEBUG
    override val dispositivo: String = "${Build.MANUFACTURER} ${Build.MODEL}"
    override val versionDeLaApp: Int = BuildConfig.VERSION_CODE
    override val tienda: String = "play"

    /* ---------------------------------------------------- almacenamiento */

    override fun leer(clave: String): String? = prefs.getString(clave, null)

    @SuppressLint("ApplySharedPref")
    override fun guardar(clave: String, valor: String?, yaMismo: Boolean) {
        val edicion = prefs.edit().apply { if (valor == null) remove(clave) else putString(clave, valor) }
        // commit() y no apply() para la cola: es lo único que no puede
        // perderse si Android mata el proceso justo después de "Llegué".
        if (yaMismo) edicion.commit() else edicion.apply()
    }

    /**
     * El token descifrado se guarda en memoria. Antes se descifraba con el
     * Keystore en cada petición (unas 30 por minuto en turno), y un fallo
     * pasajero del Keystore —frecuente en algunos OPPO y Xiaomi— mandaba la
     * petición sin token: 401, pantalla de acceso y turno detenido.
     */
    @Volatile private var tokenEnMemoria: String? = null

    override fun leerSecreto(): String? = tokenEnMemoria
        ?: prefs.getString("tokenCifrado", null)
            ?.let { runCatching { Cifrado.descifrar(it) }.getOrNull() }
            ?.also { tokenEnMemoria = it }

    override fun guardarSecreto(valor: String?) {
        tokenEnMemoria = valor
        /*
         * Un fallo del Keystore al cifrar suele ser pasajero (algunos OPPO y
         * Xiaomi): se reintenta una vez (03/12/2026). Si sigue fallando, el
         * token queda solo en memoria y se le dice al conductor: antes era en
         * silencio y, al cerrar la app o reiniciar el teléfono, aparecía en la
         * pantalla de acceso sin saber por qué.
         */
        val cifrado = valor?.let {
            runCatching { Cifrado.cifrar(it) }
                .recoverCatching { _ -> Cifrado.cifrar(it) }
                .onFailure { e ->
                    Diagnostico.evento("No se pudo cifrar el token: ${e.javaClass.simpleName}")
                    // Al hilo principal y después: `Sesion.entrar` cambia de
                    // pantalla justo después de guardar el token y borraría
                    // un aviso puesto antes.
                    Handler(Looper.getMainLooper()).post {
                        Sesion.avisar(
                            "Puedes trabajar normal, pero si cierras SOGATAXI o reinicias el teléfono " +
                                "tendrás que volver a entrar con tu cédula y tu código.",
                            "No se pudo guardar tu sesión",
                        )
                    }
                }
                .getOrNull()
        }
        prefs.edit().apply {
            if (cifrado == null) remove("tokenCifrado") else putString("tokenCifrado", cifrado)
        }.apply()
    }

    override fun uuid(): String = UUID.randomUUID().toString()

    /* --------------------------------------------------------------- red */

    /** HttpURLConnection, que viene con Android: no hace falta más para unos pocos JSON. */
    override suspend fun http(
        metodo: String,
        url: String,
        cabeceras: Map<String, String>,
        cuerpo: String?,
        tiempoMs: Int,
    ): RespuestaHttp = withContext(Dispatchers.IO) {
        val conexion = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = metodo
            connectTimeout = tiempoMs
            readTimeout = tiempoMs
            cabeceras.forEach { (nombre, valor) -> setRequestProperty(nombre, valor) }
            if (cuerpo != null) doOutput = true
        }
        try {
            if (cuerpo != null) conexion.outputStream.use { it.write(cuerpo.toByteArray()) }
            val estado = conexion.responseCode
            val bytes = (if (estado in 200..299) conexion.inputStream else conexion.errorStream)
                ?.use { leerConTope(it) } ?: ByteArray(0)
            RespuestaHttp(estado, bytes, fecha = conexion.date.takeIf { it > 0 })
        } catch (e: javax.net.ssl.SSLException) {
            // Con la fecha del teléfono mal puesta el certificado parece «aún no
            // válido» o «caducado», y decir «sin señal» lo dejaba así para
            // siempre. Solo si es eso (24/12/2026): una conexión cortada a
            // medias también llega aquí, y mandaba a revisar un reloj que estaba bien.
            if (esPorLaFecha(e)) throw SinSenal(e, "Revisa la fecha y la hora del teléfono (deben ser automáticas).")
            throw SinSenal(e)
        } catch (e: IOException) {
            throw SinSenal(e)
        } finally {
            conexion.disconnect()
        }
    }

    private fun esPorLaFecha(e: Throwable): Boolean = generateSequence(e) { it.cause }.take(10).any {
        it is CertificateExpiredException || it is CertificateNotYetValidException ||
            (it is CertPathValidatorException &&
                (it.reason == CertPathValidatorException.BasicReason.EXPIRED ||
                    it.reason == CertPathValidatorException.BasicReason.NOT_YET_VALID))
    }

    /** Una respuesta sin fin no llena la memoria del teléfono (24/12/2026). La foto más grande son 5 MB. */
    private fun leerConTope(entrada: InputStream): ByteArray {
        val salida = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (true) {
            val n = entrada.read(buffer)
            if (n < 0) return salida.toByteArray()
            salida.write(buffer, 0, n)
            if (salida.size() > TOPE_DE_RESPUESTA) throw IOException("La respuesta es demasiado grande")
        }
    }

    /* ------------------------------------------------------------- turno */

    override fun tienePermisoDeUbicacion(): Boolean =
        ContextCompat.checkSelfPermission(app, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    override fun tieneUbicacionSiempre(): Boolean =
        tienePermisoDeUbicacion() && (
            Build.VERSION.SDK_INT < 29 ||
                ContextCompat.checkSelfPermission(app, Manifest.permission.ACCESS_BACKGROUND_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
            )

    override fun faltaElAvisoDeUbicacion(): Boolean = !avisoDeUbicacionAceptado()

    override fun rechazoElAvisoDeUbicacion(): Boolean = avisoDeUbicacionRechazado()

    override fun cerrarAvisoDeUbicacion() = quitarAvisoDeUbicacion()

    override fun cambiarDuenoDelAviso(viejo: String, nuevo: String) = cambiarDuenoDelAvisoDeUbicacion(viejo, nuevo)

    override fun requisitos(): List<Requisito> {
        val pantallaCompleta = Build.VERSION.SDK_INT < 34 ||
            app.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()
        val bateria = app.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(app.packageName)
        val flotante = BotonFlotante.permitido(app)
        val paquete = Uri.parse("package:${app.packageName}")
        val ajustesDeLaApp = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, paquete)
        val gps = LocationManagerCompat.isLocationEnabled(app.getSystemService(LocationManager::class.java))
        val volumenAlarma = app.getSystemService(AudioManager::class.java).getStreamVolume(AudioManager.STREAM_ALARM) > 0
        // Por debajo de «alta», Android ni la muestra encima ni enciende la
        // pantalla (24/12/2026): antes solo se miraba que no estuviera apagada.
        val canalOfertas = app.getSystemService(NotificationManager::class.java)
            .getNotificationChannel(App.CANAL_OFERTAS)?.let { it.importance >= NotificationManager.IMPORTANCE_HIGH } != false
        return listOf(
            // Sin «arreglar», el botón pide el permiso; si Android ya no
            // muestra el diálogo (dos negativas), `rememberPedirPermisos` abre
            // los ajustes de la app.
            Requisito(
                "Ubicación", tienePermisoDeUbicacion(), detalle = "Para ofrecerte las carreras que te quedan cerca.",
                icono = "📍", instruccion = "Va a salir un aviso de Android. Toca «Mientras la app está en uso».",
            ),
            Requisito(
                "Ubicación todo el tiempo", tieneUbicacionSiempre(),
                detalle = "Elige «Permitir todo el tiempo»: así el GPS sigue con la app cerrada.",
                icono = "🛰️",
                instruccion = "Se abre la ubicación de SOGATAXI. Elige «Permitir todo el tiempo», deja activa " +
                    "«Usar ubicación precisa» y vuelve con la flecha ← atrás.",
            ),
            Requisito(
                "GPS encendido", gps, detalle = "Enciende la ubicación del teléfono.", accion = "Encender",
                icono = "📡", instruccion = "Se abre Ubicación. Activa «Usar ubicación» y vuelve con ← atrás.",
            ) {
                abrirAjuste(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
            },
            Requisito(
                "Notificaciones",
                NotificationManagerCompat.from(app).areNotificationsEnabled() && canalOfertas,
                detalle = "Para que las ofertas suenen y se vean.",
                icono = "🔔", instruccion = "Se abren las notificaciones de SOGATAXI. Activa «Permitir notificaciones» y vuelve con ← atrás.",
            ) {
                // Con las notificaciones permitidas, lo que falta es el canal de ofertas.
                val soloElCanal = NotificationManagerCompat.from(app).areNotificationsEnabled()
                abrirAjuste(
                    Intent(if (soloElCanal) Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS else Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
                        .apply { if (soloElCanal) putExtra(Settings.EXTRA_CHANNEL_ID, App.CANAL_OFERTAS) },
                    respaldo = ajustesDeLaApp,
                )
            },
            // La oferta suena por el canal de alarma: con ese volumen en 0
            // no se oye aunque el timbre esté alto.
            Requisito(
                "Volumen de alarma", volumenAlarma,
                detalle = "Las ofertas suenan por la alarma: está en silencio.", accion = "Subir",
                icono = "🔊", automatico = true,
            ) {
                runCatching {
                    val audio = app.getSystemService(AudioManager::class.java)
                    audio.setStreamVolume(
                        AudioManager.STREAM_ALARM,
                        (audio.getStreamMaxVolume(AudioManager.STREAM_ALARM) * 0.8).toInt().coerceAtLeast(1),
                        AudioManager.FLAG_SHOW_UI,
                    )
                }.onFailure { mensajeBreve("Sube el volumen de la alarma en Ajustes › Sonido.") }
            },
            Requisito(
                "Ofertas a pantalla completa", pantallaCompleta,
                detalle = "La oferta aparece aunque el teléfono esté bloqueado.",
                icono = "📲", instruccion = "Se abre Ajustes. Activa «Permitir notificaciones de pantalla completa» y vuelve con ← atrás.",
            ) {
                if (Build.VERSION.SDK_INT >= 34) {
                    abrirAjuste(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, paquete))
                }
            },
            /*
             * Sin límite de batería (etapa 3, 11/12/2026). Google Play no deja
             * pedirlo con un diálogo propio, así que ya no se pide: se lleva
             * al conductor a la lista de batería del teléfono, y de ahí a los
             * ajustes de la app si esa lista no existe.
             */
            Requisito(
                "Sin límite de batería", bateria,
                detalle = "Para que el teléfono no apague SOGATAXI cuando lo bloqueas. En la lista, elige «Sin restricciones».",
                accion = "Abrir", icono = "🔋",
                instruccion = "Se abre la lista de batería. Busca SOGATAXI, elige «Sin restricciones» o «No optimizar» " +
                    "y vuelve con ← atrás. Si no aparece, toca «Todas las apps».",
            ) {
                abrirAjuste(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS), respaldo = ajustesDeLaApp)
            },
            // El botón flotante (etapa 3): el logo con tu puesto encima de Maps o WhatsApp.
            Requisito(
                "Botón flotante", flotante,
                detalle = "Para ver tu puesto y volver a SOGATAXI desde cualquier aplicación.",
                icono = "🟡", instruccion = "Se abre «Mostrar sobre otras apps». Activa SOGATAXI y vuelve con ← atrás.",
            ) {
                abrirAjuste(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, paquete), respaldo = ajustesDeLaApp)
            },
        ) + listOfNotNull(inicioAutomatico())
    }

    /**
     * Inicio automático (13/12/2026): Xiaomi, Huawei, Oppo y Vivo cierran las
     * apps que no lo tienen, aunque la batería esté sin límite. Cada marca lo
     * tiene en un sitio propio y Android no deja saber si está activo: el
     * conductor lo confirma. En las demás marcas no aparece.
     */
    private fun inicioAutomatico(): Requisito? {
        val pantalla = PANTALLAS_DE_INICIO_AUTOMATICO.firstNotNullOfOrNull { (paquete, clase) ->
            Intent().setComponent(ComponentName(paquete, clase))
                .takeIf { app.packageManager.resolveActivity(it, 0) != null }
        } ?: return null
        return Requisito(
            "Inicio automático", leer(INICIO_AUTOMATICO) != null,
            detalle = "Para que el teléfono no cierre SOGATAXI por su cuenta.",
            accion = "Abrir", icono = "🚀",
            instruccion = "Se abre «Inicio automático». Activa SOGATAXI y vuelve con ← atrás. " +
                "El teléfono no nos deja comprobarlo: al volver, toca «Ya lo activé».",
            confirmarAMano = true,
        ) {
            // Si no se abrió, no hay nada que dar por hecho (24/12/2026).
            if (abrirAjuste(pantalla)) guardar(INICIO_AUTOMATICO, "1")
        }
    }

    /** Devuelve si se abrió alguna pantalla. */
    private fun abrirAjuste(intent: Intent, respaldo: Intent? = null): Boolean =
        runCatching { app.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            .recoverCatching { respaldo?.let { app.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } ?: throw it }
            .onFailure { mensajeBreve("Este teléfono no abre ese ajuste: búscalo en Ajustes.") }
            .isSuccess

    /**
     * Android 12+ no deja iniciar un servicio en primer plano si la app ya no
     * está en pantalla (el conductor tocó «Iniciar turno» y bloqueó el
     * teléfono mientras esperaba la red). Antes la excepción tumbaba la app;
     * ahora se anota y el siguiente ON_RESUME lo vuelve a intentar.
     */
    override fun iniciarTurno() {
        try {
            TurnoService.iniciar(app)
        } catch (e: Exception) {
            Diagnostico.evento("No se pudo iniciar el turno en segundo plano: ${e.javaClass.simpleName}")
            Diagnostico.turnoTerminado()
            avisar(
                Avisos.INTERRUMPIDO,
                "Abre la app para recibir carreras",
                "El turno está abierto en la oficina, pero el GPS no arrancó. Toca aquí.",
            )
        }
    }

    override fun detenerTurno() {
        runCatching { TurnoService.detener(app) }
    }

    /* ----------------------------------------------------------- ofertas */

    /**
     * Notificación de pantalla completa: despierta el teléfono y se pone
     * encima del bloqueo. Si el conductor está usando el teléfono, Android
     * la muestra como aviso flotante con los botones Aceptar y Rechazar.
     */
    override fun presentarOferta(oferta: OfertaDeCarrera) {
        app.getSystemService(NotificationManager::class.java)
            .notify(NOTIFICACION_OFERTA, notificacionDeOferta(oferta, soloActualizar = false))
    }

    /**
     * La ronda siguiente de la misma carrera (03/12/2026): se reemplaza la
     * notificación para que `setTimeoutAfter` tome el plazo nuevo. Antes se
     * quedaba con el de la primera ronda y desaparecía con la oferta viva.
     *
     * No suena ni vibra (el canal de ofertas no tiene sonido; la alarma es
     * `Alarma.kt` y aquí no se toca) y `setOnlyAlertOnce` hace que Android no
     * la trate como nueva: no vuelve a flotar ni a abrir la pantalla completa.
     * Si el conductor ya no la tiene puesta, no se vuelve a poner: publicarla
     * de cero sí avisaría como una oferta nueva.
     */
    override fun actualizarOferta(oferta: OfertaDeCarrera) {
        val gestor = app.getSystemService(NotificationManager::class.java)
        val puesta = runCatching { gestor.activeNotifications.any { it.id == NOTIFICACION_OFERTA } }.getOrDefault(false)
        if (!puesta) return
        runCatching { gestor.notify(NOTIFICACION_OFERTA, notificacionDeOferta(oferta, soloActualizar = true)) }
            .onFailure { Diagnostico.evento("No se pudo alargar el aviso de la oferta: ${it.message}") }
    }

    private fun notificacionDeOferta(oferta: OfertaDeCarrera, soloActualizar: Boolean): android.app.Notification {
        val abrir = PendingIntent.getActivity(
            app, 0,
            Intent(app, OfertaActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val rechazar = PendingIntent.getBroadcast(
            app, AccionOfertaReceiver.RECHAZAR.hashCode(),
            Intent(app, AccionOfertaReceiver::class.java)
                .setAction(AccionOfertaReceiver.RECHAZAR)
                .putExtra("rideId", oferta.rideId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        // Con la app abierta la oferta ya se ve en ella (24/12/2026): el aviso
        // flotante la tapaba por arriba, justo donde van los segundos que quedan.
        // Queda en la barra, callado; si deja de verla, `OfertaALaVista` avisa.
        val yaSeVe = OfertaALaVista.si
        return NotificationCompat.Builder(app, App.CANAL_OFERTAS)
            .setSmallIcon(R.drawable.ic_notificacion)
            .setOnlyAlertOnce(soloActualizar)
            .setContentTitle("${oferta.etaMin} min · Carrera ${oferta.codigo}")
            .setContentText(oferta.recogida)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setSilent(yaSeVe)
            .apply { if (!yaSeVe) setFullScreenIntent(abrir, true) }
            .setContentIntent(abrir)
            .setTimeoutAfter(maxOf(5_000, oferta.venceEn - System.currentTimeMillis()))
            .addAction(0, "Rechazar", rechazar)
            // Aceptar abre una actividad directamente: desde Android 12 un
            // botón de notificación no puede pasar por un receptor para luego
            // abrir la app ("trampolín" bloqueado).
            .addAction(
                0, "ACEPTAR",
                PendingIntent.getActivity(
                    app, 1,
                    Intent(app, OfertaActivity::class.java)
                        .setAction(OfertaActivity.ACEPTAR)
                        .putExtra("rideId", oferta.rideId)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )
            .build()
    }

    override fun retirarOferta() {
        app.getSystemService(NotificationManager::class.java).cancel(NOTIFICACION_OFERTA)
    }

    override fun sonarAlarma() = Alarma.sonar(app)
    override fun callarAlarma() = Alarma.callar()
    override fun decir(frase: String) = Voz.decir(app, frase)
    override fun callarVoz() = Voz.callar()

    /* ------------------------------------------------------------ avisos */

    override fun avisar(id: Int, titulo: String, texto: String) =
        avisarEn(App.CANAL_AVISOS, NotificationCompat.CATEGORY_ERROR, id, titulo, texto)

    override fun avisarMensaje(texto: String) =
        avisarEn(App.CANAL_MENSAJES, NotificationCompat.CATEGORY_MESSAGE, Avisos.MENSAJE, "Mensaje de la oficina", texto)

    private fun avisarEn(canal: String, categoria: String, id: Int, titulo: String, texto: String) {
        val puedeAvisar = Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(app, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        if (!puedeAvisar) {
            Diagnostico.evento("Sin permiso de notificaciones: no se avisó «$titulo»")
            return
        }
        val abrir = PendingIntent.getActivity(
            app, id, Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val aviso = NotificationCompat.Builder(app, canal)
            .setSmallIcon(R.drawable.ic_notificacion)
            .setContentTitle(titulo)
            .setContentText(texto)
            .setStyle(NotificationCompat.BigTextStyle().bigText(texto))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(categoria)
            .setAutoCancel(true)
            .setContentIntent(abrir)
            .build()
        runCatching { NotificationManagerCompat.from(app).notify(id, aviso) }
            .onFailure { Diagnostico.evento("No se pudo avisar «$titulo»: ${it.message}") }
    }

    override fun quitarAviso(id: Int) {
        runCatching { NotificationManagerCompat.from(app).cancel(id) }
    }

    /* -------------------------------------------------------------- otros */

    /**
     * Abre la app de mapas si está instalada; si no, el navegador. La app de
     * conductores sigue viva detrás: el turno es un servicio en primer plano.
     */
    override fun abrirEnlace(enlace: String) {
        try {
            app.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(enlace)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            mensajeBreve("No hay una app para abrirlo")
        }
    }

    /**
     * La versión nueva se instala siempre desde la ficha de Play Store
     * (24/12/2026): Google no permite que una app de la tienda ofrezca otra
     * descarga.
     */
    override fun actualizar(enlace: String) {
        val ficha = "details?id=${app.packageName}"
        runCatching {
            app.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse("market://$ficha"))
                    .setPackage(PLAY_STORE)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }.onFailure { abrirEnlace("https://play.google.com/store/apps/$ficha") }
    }

    /** Llamar al cliente: abre el marcador con el número, sin pedir permiso de llamadas. */
    override fun llamar(telefono: String) {
        runCatching {
            app.startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$telefono")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { mensajeBreve("Este teléfono no puede marcar") }
    }

    override fun mensajeBreve(texto: String) {
        Toast.makeText(app, texto, Toast.LENGTH_LONG).show()
    }

    override fun vibrar() {
        runCatching {
            val vibrador = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                app.getSystemService(android.os.VibratorManager::class.java)?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                app.getSystemService(Context.VIBRATOR_SERVICE) as? android.os.Vibrator
            }
            vibrador?.vibrate(android.os.VibrationEffect.createOneShot(150, android.os.VibrationEffect.DEFAULT_AMPLITUDE))
        }
    }

    override fun registrar(texto: String) {
        // Por USB: adb logcat -s SogaTaxi. Solo en depuración: los eventos
        // llevan la dirección de recogida y en la versión final cualquier app
        // con acceso al registro la leería.
        if (BuildConfig.DEBUG) android.util.Log.i("SogaTaxi", texto)
    }

    companion object {
        /** El 1 es el turno; el 3 y el 4, los avisos (`Avisos` en el código común). */
        private const val NOTIFICACION_OFERTA = 2
        private const val TOPE_DE_RESPUESTA = 12 * 1024 * 1024
        /** La tienda de Google. */
        private const val PLAY_STORE = "com.android.vending"
        /** Ya abrió el inicio automático (no se puede comprobar si lo activó). */
        private const val INICIO_AUTOMATICO = "inicioAutomaticoAbierto"
        /** Dónde tiene cada marca el inicio automático; los paquetes van en `<queries>` del manifiesto. */
        private val PANTALLAS_DE_INICIO_AUTOMATICO = listOf(
            "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
            "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            "com.huawei.systemmanager" to "com.huawei.systemmanager.optimize.process.ProtectActivity",
            "com.hihonor.systemmanager" to "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.StartupAppListActivity",
            "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
            "com.oppo.safe" to "com.oppo.safe.permission.startup.StartupAppListActivity",
            "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
            "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
        )
    }
}

/** El botón Rechazar de la notificación (Aceptar abre OfertaActivity). */
class AccionOfertaReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val rideId = intent.getStringExtra("rideId") ?: return
        if (intent.action == RECHAZAR) Ofertas.rechazar(rideId)
    }

    companion object {
        const val RECHAZAR = "co.sogataxi.conductor.RECHAZAR"
    }
}
