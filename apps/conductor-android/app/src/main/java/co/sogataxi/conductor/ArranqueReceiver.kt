package co.sogataxi.conductor

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Vuelve a poner el turno al prender el celular o al actualizar la app
 * (04/12/2026).
 *
 * Antes, si el conductor reiniciaba el teléfono (o se le apagaba por batería)
 * con el turno abierto, o si instalaba una versión nueva, el servicio no
 * volvía: la oficina lo veía en turno y no le llegaba ninguna oferta hasta que
 * abriera la app.
 *
 * Solo si había sesión, lo último que se supo era un turno abierto y tiene la
 * ubicación «todo el tiempo» (la que exige abrir turno). Si el turno ya se
 * cerró en la oficina, la primera consulta a la API lo detiene solo, y hasta
 * que la oficina no confirma que sigue abierto no se lee la ubicación
 * (`MotorDeTurno`). Si Android no deja entrar en primer plano, el servicio se
 * lo avisa al conductor (`TurnoService.entrarEnPrimerPlano`).
 */
class ArranqueReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (Prefs.token == null) return
        val fase = Sesion.flujo.value.fase
        val enTurno = fase == Fase.DISPONIBLE || fase == Fase.PAUSA || fase == Fase.OCUPADO || fase == Fase.CARRERA || fase == Fase.RESUMEN
        if (!enTurno) return
        if (!plataforma.tieneUbicacionSiempre()) {
            Diagnostico.evento("Al prender: turno abierto pero sin ubicación «todo el tiempo»")
            Avisos.turnoInterrumpido()
            return
        }
        // Sin haber aceptado el aviso de ubicación no se enciende el GPS solo
        // (24/12/2026). Quien se actualiza en pleno turno sigue recibiendo
        // carreras, y el aviso le sale al abrir la app.
        val seRetoma = intent.action == Intent.ACTION_MY_PACKAGE_REPLACED && !plataforma.rechazoElAvisoDeUbicacion()
        if (plataforma.faltaElAvisoDeUbicacion() && !seRetoma) {
            Diagnostico.evento("Al prender: turno abierto pero sin aceptar el aviso de ubicación")
            Avisos.turnoInterrumpido()
            return
        }
        Diagnostico.evento(if (intent.action == Intent.ACTION_BOOT_COMPLETED) "Celular prendido: se retoma el turno" else "App actualizada: se retoma el turno")
        try {
            TurnoService.iniciar(context, retomado = true)
        } catch (e: Exception) {
            // Android no dejó: que el conductor abra la app.
            Diagnostico.evento("No se pudo retomar el turno: ${e.javaClass.simpleName}")
            Avisos.turnoInterrumpido()
        }
    }
}
