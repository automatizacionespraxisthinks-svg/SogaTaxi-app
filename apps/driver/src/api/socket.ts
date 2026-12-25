import { io, type Socket } from 'socket.io-client';
import type { Mensaje } from '@tax/shared';
import { API_BASE, ApiError, api, storedToken } from './client';

/**
 * Canal de tiempo real del conductor.
 *
 * El servidor mete al socket en la sala `driver:<id>` a partir del token, así
 * que aquí solo llegan las ofertas y los cambios de SU carrera.
 *
 * El socket es el camino rápido, no el único: si estaba caído cuando salió la
 * oferta, al reconectar la PWA pregunta por `GET /v1/driver/rides/me` y
 * recupera lo que haya vivo. Nada depende de que el socket estuviera ahí.
 */

export interface OfferPush {
  rideId: string;
  code: string;
  pickupText: string;
  pickupReference?: string | null;
  /** Si el cliente paga con pago electrónico; ausente es efectivo. */
  pagoElectronico?: boolean;
  medioPago?: 'efectivo' | 'nequi' | 'daviplata' | 'llave' | 'electronico' | null;
  servicio?: 'mascotas' | 'licorera' | 'cables' | null;
  passengers: number;
  distanceKm: number;
  etaMinutes: number;
  expiresAt: string;
  /** Lo que le queda, en milisegundos (24/12/2026): no depende del reloj del teléfono. */
  restanMs?: number;
  wave: number;
  /** Desde el segundo intento: la carrera ya dio una vuelta sin conductor. */
  urgente?: boolean;
  /** Para confirmar que la oferta llegó (acuse de recibo, 21/11/2026). */
  offerId?: string;
  firma?: string;
  /** Del despacho por turnos (etapa 3); una oficina sin turnos no los manda. */
  porTurnos?: boolean;
  barrio?: string | null;
  aproximado?: boolean;
  turno?: { cola: string; puesto: number; sancionMin: number };
  conservaPuesto?: boolean;
}

export interface RideChangedPush {
  id: string;
  code: string;
  status: string;
  version: number;
}

export interface DriverSocketHandlers {
  onOffer: (offer: OfferPush) => void;
  /** `tomada`: otro conductor la aceptó; si no, la oficina la canceló o la retiró. */
  onOfferRevoked: (rideId: string, tomada: boolean) => void;
  onRideChanged: (event: RideChangedPush) => void;
  /** Le cerraron el turno sin pedirlo (relevo o suspensión), con el motivo. */
  onShiftClosed: (motivo: string) => void;
  /** Un aviso de su carrera (cambio de pago, se la soltaron): se muestra tal cual. */
  onAviso: (aviso: { rideId: string; texto: string; soltada?: boolean }) => void;
  /**
   * La sesión de este celular se cerró: el conductor entró en otro teléfono,
   * otro conductor entró en este, o la oficina lo revocó (17/11/2026).
   */
  onSessionClosed: (motivo: string) => void;
  onConnectionChange: (connected: boolean) => void;
  /**
   * El servidor cortó el socket y la API contesta 401 al preguntar por la
   * sesión (03/12/2026): que decida el flujo de acceso de siempre.
   */
  onSesionNoValida: () => void;
  /** Un mensaje de la oficina (02/12/2026). */
  onMessage: (mensaje: Mensaje) => void;
  /** Algo cambió en su turno de la cola (etapa 3), a veces con un aviso para mostrar. */
  onTurno?: (aviso?: { titulo: string; texto: string }) => void;
}

export function connectDriverSocket(handlers: DriverSocketHandlers): () => void {
  const socket: Socket = io(`${API_BASE}/rt`, {
    auth: { token: storedToken() },
    /*
     * Sin `transports`: el orden por defecto de socket.io es sondeo primero y
     * ascenso a WebSocket cuando se puede. Fijar una lista explícita desactiva
     * ese respaldo —con una lista, si el primero falla no prueba el
     * siguiente—, y entonces una red que bloquea WebSocket deja al conductor
     * sin canal. El sondeo atraviesa proxies y redes móviles malas, que es
     * justo el caso de la vereda.
     */
    reconnection: true,
    // En carretera la señal va y viene: se reintenta rápido al principio y
    // con más calma después, para no vaciar la batería.
    reconnectionDelay: 400,
    reconnectionDelayMax: 10_000,
  });

  // En desarrollo conviene ver qué llega: depurar un canal de tiempo real a
  // ciegas, con señal intermitente, es muy costoso.
  if (import.meta.env.DEV) {
    socket.onAny((event: string, ...args: unknown[]) =>
      console.debug('[socket]', event, args),
    );
    socket.on('connect_error', (error: Error) => console.debug('[socket] error', error.message));
  }

  /*
   * El servidor cortó el socket sin `session:closed` (03/12/2026): por
   * ejemplo, falló la identificación durante un despliegue y el gateway hizo
   * `client.disconnect(true)`. Tras un corte del servidor socket.io no vuelve
   * a conectar solo, y el turno seguía abierto sin recibir ofertas. Se
   * pregunta a la API: si la sesión sigue viva se vuelve a conectar, con
   * espera creciente; si contesta 401 decide el flujo de acceso de siempre.
   */
  let reintento: number | undefined;
  let estable: number | undefined;
  let intento = 0;
  let cerrado = false;
  /** Llegó `session:closed`: la App pregunta y vuelve a montar el socket si sigue viva. */
  let sesionCerrada = false;

  const cancelarReintento = () => {
    window.clearTimeout(reintento);
    reintento = undefined;
  };

  const programarReconexion = () => {
    if (cerrado || reintento !== undefined) return;
    const espera = ESPERAS_DE_RECONEXION[Math.min(intento, ESPERAS_DE_RECONEXION.length - 1)];
    intento += 1;
    reintento = window.setTimeout(() => {
      reintento = undefined;
      if (cerrado || socket.connected) return;
      void api
        .get('/v1/driver/rides/me')
        .then(() => {
          if (cerrado || socket.connected) return;
          // El token puede haber cambiado desde que se montó el socket.
          socket.auth = { token: storedToken() };
          socket.connect();
          // Si tampoco conecta (o el servidor lo vuelve a cortar), otra vez.
          programarReconexion();
        })
        .catch((error: unknown) => {
          if (cerrado) return;
          if (error instanceof ApiError && error.status === 401) {
            handlers.onSesionNoValida();
            return;
          }
          // Sin red o el servidor todavía reiniciándose: se espera más.
          programarReconexion();
        });
    }, espera);
  };

  socket.on('connect', () => {
    cancelarReintento();
    // La espera vuelve a empezar solo si la conexión aguanta un rato: si el
    // servidor la corta enseguida, no se reintenta cada 2 s sin fin.
    window.clearTimeout(estable);
    estable = window.setTimeout(() => {
      intento = 0;
    }, 60_000);
    handlers.onConnectionChange(true);
  });
  socket.on('disconnect', (reason: Socket.DisconnectReason) => {
    window.clearTimeout(estable);
    handlers.onConnectionChange(false);
    // Con `session:closed` delante, eso ya lo resuelve `onSessionClosed`.
    if (reason === 'io server disconnect' && !sesionCerrada) programarReconexion();
  });
  socket.on('connect_error', () => handlers.onConnectionChange(false));

  socket.on('ride:offer', handlers.onOffer);
  socket.on('ride:offer_revoked', (event: { rideId: string; motivo?: string }) =>
    handlers.onOfferRevoked(event.rideId, event.motivo === 'tomada'),
  );
  socket.on('ride:changed', handlers.onRideChanged);
  socket.on('message:new', handlers.onMessage);
  socket.on('shift:closed', (event: { motivo: string }) => handlers.onShiftClosed(event.motivo));
  socket.on('driver:aviso', handlers.onAviso);
  socket.on('turno:changed', (event?: { aviso?: { titulo: string; texto: string } }) => handlers.onTurno?.(event?.aviso));
  socket.on('session:closed', (event: { motivo: string }) => {
    sesionCerrada = true;
    handlers.onSessionClosed(event.motivo);
  });

  return () => {
    cerrado = true;
    cancelarReintento();
    window.clearTimeout(estable);
    socket.removeAllListeners();
    socket.disconnect();
  };
}

/** Espera antes de cada reintento tras un corte del servidor: 2, 5, 10 y, de ahí en adelante, 30 s. */
const ESPERAS_DE_RECONEXION = [2_000, 5_000, 10_000, 30_000];
