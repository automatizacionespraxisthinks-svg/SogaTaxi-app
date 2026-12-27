import { io, type Socket } from 'socket.io-client';
import type { WaveLogEntry } from '@tax/shared';
import { API_BASE, ApiError, api, volverAlAcceso } from './client';

/**
 * Canal de tiempo real del panel.
 *
 * La autenticación va en la cookie de sesión, así que basta con
 * `withCredentials`. El servidor mete al socket en la sala `office` y desde
 * ahí llegan los cambios de carrera, las posiciones y las alertas.
 *
 * Socket.IO reconecta solo. Lo que no hace es rellenar el hueco: mientras
 * estuvo caído pasaron cosas, así que al reconectar el store vuelve a pedir
 * el estado completo por HTTP. El socket acelera, el HTTP es la verdad.
 */

export interface RideChangedEvent {
  id: string;
  code: string;
  status: string;
  version: number;
  driverId: string | null;
}

/** Una oleada recién lanzada. De la segunda en adelante la carrera no
    cambia de estado, así que sin esto el panel no se enteraba. */
export interface RideWaveEvent extends WaveLogEntry {
  rideId: string;
}

export interface DriverMovedEvent {
  driverId: string;
  lat: number;
  lng: number;
  /** Hacia dónde va según el servidor; nulo mientras aún no se ha movido (o una API de antes). */
  rumbo?: number | null;
}

export interface OfficeAlert {
  kind:
    | 'no_driver'
    | 'line_down'
    | 'line_up'
    | 'outbox_stuck'
    | 'driver_no_gps'
    | 'driver_cancelled'
    /** Una reserva ya lanzada sigue sin taxi cerca de su hora (03/12/2026). */
    | 'reserva_sin_taxi'
    /** Una reserva salió tarde: la API estuvo sin servicio a su hora. */
    | 'reserva_tarde'
    /** Demasiados taxis pedidos a la vez por la aplicación del cliente (24/12/2026). */
    | 'app_cliente_llena'
    /** Un cliente canceló muchos taxis seguidos y quedó suspendido en la aplicación (27/12/2026). */
    | 'cliente_suspendido'
    /** El móvil que escogió la oficina no tomó la carrera: se busca otro (27/12/2026). */
    | 'movil_no_tomo';
  rideId?: string;
  code?: string;
  /** La línea de WhatsApp, en `line_down` y `line_up`. */
  lineId?: string;
  message: string;
}

export interface SocketHandlers {
  onRideChanged: (event: RideChangedEvent) => void;
  onRideWave: (event: RideWaveEvent) => void;
  onDriverMoved: (event: DriverMovedEvent) => void;
  /** Un conductor cambió de estado: hay que volver a pedir la flota. */
  onDriverChanged: () => void;
  onAlert: (alert: OfficeAlert) => void;
  onConnectionChange: (connected: boolean) => void;
}

export function connectOfficeSocket(handlers: SocketHandlers): () => void {
  const socket: Socket = io(`${API_BASE}/rt`, {
    withCredentials: true,
    /*
     * Sin `transports`: el orden por defecto de socket.io es sondeo primero y
     * ascenso a WebSocket cuando se puede. Fijar una lista explícita desactiva
     * ese respaldo —con una lista, si el primero falla no prueba el
     * siguiente—, y entonces una red que bloquea WebSocket deja al conductor
     * sin canal. El sondeo atraviesa proxies y redes móviles malas, que es
     * justo el caso de la vereda.
     */
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 8000,
  });

  let cerrado = false;
  let reintento: number | undefined;

  /*
   * El servidor cortó el socket a propósito (03/12/2026). Socket.IO no
   * reconecta solo tras un 'io server disconnect', y el panel se quedaba en
   * «Reconectando» para siempre. Puede ser la sesión vencida —o un socket
   * que llegó sin credenciales— o el servidor reiniciándose: se pregunta a
   * la API. Con 401, al acceso; si responde, se reconecta; si no responde,
   * se vuelve a probar en unos segundos.
   */
  const comprobarSesion = () => {
    if (cerrado) return;
    api
      .get('/v1/auth/me')
      .then(() => {
        // Con un respiro: si el servidor volviera a cortarlo, no se reconecta
        // en un bucle apretado.
        if (!cerrado) reintento = window.setTimeout(() => !cerrado && socket.connect(), 2000);
      })
      .catch((error: unknown) => {
        if (cerrado) return;
        if (error instanceof ApiError && error.isUnauthorized) {
          volverAlAcceso();
          return;
        }
        reintento = window.setTimeout(comprobarSesion, 5000);
      });
  };

  socket.on('connect', () => handlers.onConnectionChange(true));
  socket.on('disconnect', (motivo) => {
    handlers.onConnectionChange(false);
    if (motivo === 'io server disconnect') comprobarSesion();
  });
  socket.on('connect_error', () => handlers.onConnectionChange(false));
  // La API avisa que la sesión ya no vale (vencida, revocada, sin segundo
  // factor): se vuelve al acceso en vez de esperar una reconexión que no
  // va a llegar (03/12/2026).
  socket.on('session:closed', () => {
    cerrado = true;
    volverAlAcceso();
  });

  socket.on('ride:changed', handlers.onRideChanged);
  socket.on('ride:wave', handlers.onRideWave);
  socket.on('driver:moved', handlers.onDriverMoved);
  socket.on('driver:changed', handlers.onDriverChanged);
  // Mensajes y turnos (02/12/2026): el socket solo avisa; quien los muestra
  // vuelve a pedirlos por la API. Van como eventos de ventana para no atar
  // el store en vivo a pantallas que no siempre están abiertas.
  socket.on('driver:changed', () => window.dispatchEvent(new CustomEvent('tax:turnos')));
  socket.on('message:changed', (detalle: { driverId: string; nuevo?: boolean }) =>
    window.dispatchEvent(new CustomEvent('tax:mensajes', { detail: detalle })),
  );
  // Emergencias (etapa 4): solo avisa; la franja vuelve a pedir la lista.
  socket.on('emergencia:changed', () => window.dispatchEvent(new CustomEvent('tax:emergencias')));
  socket.on('connect', () => window.dispatchEvent(new CustomEvent('tax:emergencias')));
  socket.on('alert', handlers.onAlert);

  return () => {
    cerrado = true;
    if (reintento !== undefined) window.clearTimeout(reintento);
    socket.removeAllListeners();
    socket.disconnect();
  };
}
