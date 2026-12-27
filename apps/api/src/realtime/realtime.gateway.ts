import type { MedioDePago, Servicio } from '@tax/shared';
import type { WaveLogEntry } from '@tax/shared';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { IncomingMessage } from 'node:http';
import { type Namespace, Server, Socket } from 'socket.io';
import { loadEnv } from '../config/env';
import { origenPermitido } from '../common/origen';
import { IdentityService } from '../modules/identity/identity.service';

export interface OfferPush {
  rideId: string;
  code: string;
  pickupText: string;
  pickupReference?: string | null;
  /**
   * Si el cliente paga con pago electrónico. El destino ya no va: la PWA no
   * lo muestra, porque casi nunca se sabe al pedir y se confundía con la
   * dirección de recogida.
   */
  pagoElectronico: boolean;
  /** El medio exacto y el servicio (27/11/2026); una app vieja los ignora. */
  medioPago?: MedioDePago;
  servicio?: Servicio | null;
  passengers: number;
  distanceKm: number;
  etaMinutes: number;
  expiresAt: string;
  wave: number;
  /** Desde el segundo intento: la carrera ya dio una vuelta sin conductor. */
  urgente?: boolean;
  /**
   * Se le ofrece por su turno en la cola (etapa 2): si no la acepta, sale de
   * la cola y queda en pausa `sancionMin` minutos (0: sin sanción).
   */
  turno?: { cola: string; puesto: number; sancionMin: number };
  /** La oferta sale del despacho por turnos (etapa 3): la aplicación la pinta con sus textos. */
  porTurnos?: boolean;
  /** El barrio del cliente, para decirlo en voz alta (etapa 3). Nulo si no se sabe. */
  barrio?: string | null;
  /** El punto es aproximado: que se guíe por la dirección escrita. */
  aproximado?: boolean;
  /** Si está enturnado y la carrera le llega por cercanía: conserva su puesto. */
  conservaPuesto?: boolean;
  /** Para confirmar que la oferta llegó (acuse de recibo, 21/11/2026). */
  offerId?: string;
  firma?: string;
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

interface DatosDelSocket {
  credencial?: { tipo: 'conductor' | 'oficina'; token: string };
  principal?: unknown;
}

/**
 * Tiempo real (ADR-07).
 *
 * Socket.IO en el mismo proceso, con salas por conductor y por oficina. Sin
 * adaptador de Redis mientras haya una sola réplica: añadirlo ahora sería
 * memoria y complejidad sin uso.
 *
 * El socket es el camino rápido, no el único: la PWA también recibe Web Push
 * cuando está cerrada, y nada depende de que el socket estuviera conectado.
 */
@WebSocketGateway({
  namespace: '/rt',
  cors: { origin: loadEnv().PUBLIC_ORIGINS, credentials: true },
  // `cors` no frena la conexión por WebSocket: el origen se mira aquí (ver `common/origen.ts`).
  allowRequest: (request: IncomingMessage, callback: (err: string | null | undefined, success: boolean) => void) =>
    callback(null, origenPermitido(request.headers.origin, loadEnv().PUBLIC_ORIGINS)),
  // Señal rural débil: conviene aguantar más que el valor por defecto antes
  // de dar la conexión por perdida.
  pingInterval: 20_000,
  pingTimeout: 25_000,
})
@Injectable()
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeGateway.name);
  private revision?: NodeJS.Timeout;
  /** Quién más se entera de los cambios de una carrera: los avisos de la aplicación del cliente. */
  private readonly alCambiarCarrera: ((ride: { id: string; status: string }) => void)[] = [];

  @WebSocketServer()
  private server!: Server;

  constructor(private readonly identity: IdentityService) {
    identity.alCerrarSesiones = (userId) => void this.revisarOficina(userId);
  }

  /**
   * Autenticación en la conexión, no por mensaje: un socket anónimo no entra
   * a ninguna sala, así que no puede leer carreras ajenas.
   */
  /**
   * La credencial se comprueba al conectar, y antes no se volvía a mirar:
   * una sesión vencida o cerrada, o un conductor desactivado, seguían
   * recibiendo eventos mientras el socket no se cayera. Cada cinco minutos se
   * repasan los sockets abiertos y se cortan los que ya no valen.
   */
  afterInit(espacio?: Namespace): void {
    this.revision = setInterval(() => void this.revisarSockets(), 5 * 60_000);
    this.revision.unref();
    /*
     * Solo se atiende en `/rt` (24/12/2026). socket.io abre además el espacio
     * `/`, donde nadie se identifica: ahí cualquiera dejaba conexiones
     * abiertas. Rechazado, el socket sin espacio se cierra solo.
     */
    espacio?.server?.of('/').use((_socket, seguir) => seguir(new Error('No disponible')));
  }

  onModuleDestroy(): void {
    if (this.revision) clearInterval(this.revision);
  }

  /**
   * Corta ya los paneles abiertos de alguien cuya sesión dejó de valer: salió,
   * lo desactivaron, le reiniciaron la clave (24/12/2026). Antes seguían
   * recibiendo carreras y ubicaciones hasta la revisión de cada cinco
   * minutos. Se repasan todos los suyos: el que siga vigente no se toca.
   */
  async revisarOficina(userId?: string): Promise<void> {
    await this.revisarSockets(
      (s) => s.credencial?.tipo === 'oficina' && (!userId || (s.principal as { id?: string } | undefined)?.id === userId),
    );
  }

  private async revisarSockets(cuales: (datos: DatosDelSocket) => boolean = () => true): Promise<void> {
    if (!this.server) return;
    try {
      const sockets = (await this.server.fetchSockets()).filter((s) => cuales(s.data as DatosDelSocket));
      for (const socket of sockets) {
        const { credencial } = socket.data as DatosDelSocket;
        if (!credencial) continue;
        const vale =
          credencial.tipo === 'conductor'
            ? await this.identity.resolveDriverToken(credencial.token)
            : await this.identity
                .resolveSession(credencial.token)
                .then((u) => (u && !u.mustChangePassword && u.totpEnabled ? u : null));
        if (!vale) {
          socket.emit('session:closed', { motivo: 'Tu sesión ya no está activa. Vuelve a entrar.' });
          socket.disconnect(true);
        }
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudieron revisar los sockets abiertos');
    }
  }

  /**
   * Cualquier fallo al identificar el socket lo cierra (03/12/2026). Antes
   * una excepción —una cookie mal formada, la base sin responder— salía de
   * aquí sin llegar al `disconnect`, y el socket quedaba abierto sin dueño.
   */
  async handleConnection(client: Socket): Promise<void> {
    try {
      if (await this.identificar(client)) return;
      this.logger.debug({ id: client.id }, 'Socket sin credenciales: se cierra');
    } catch (error) {
      this.logger.warn({ id: client.id, err: error }, 'No se pudo identificar el socket: se cierra');
    }
    client.disconnect(true);
  }

  /** Mete el socket en su sala. Devuelve si tenía credenciales válidas. */
  private async identificar(client: Socket): Promise<boolean> {
    const token = client.handshake.auth?.token as string | undefined;
    const cookie = client.handshake.headers.cookie;

    if (token) {
      const driver = await this.identity.resolveDriverToken(token);
      if (driver) {
        await client.join(`driver:${driver.id}`);
        client.data.principal = driver;
        client.data.credencial = { tipo: 'conductor', token };
        this.logger.debug({ id: client.id, driver: driver.code }, 'Conductor en su sala');
        return true;
      }
      this.logger.warn({ id: client.id }, 'Token de conductor no válido');
    }

    if (cookie) {
      const session = readCookie(cookie, 'tax_session');
      const user = session ? await this.identity.resolveSession(session) : null;
      /*
       * Las mismas puertas que `SessionGuard` (17/11/2026): sin segundo factor
       * o con la contraseña temporal sin cambiar, la API no deja ver nada, y
       * el socket le daba en vivo carreras, posiciones y alertas.
       */
      // También sin segundo factor activo: tras reiniciarlo, la contraseña
      // sola no abre el socket (03/12/2026).
      if (user && !user.mustChangePassword && user.totpEnabled) {
        await client.join('office');
        client.data.principal = user;
        client.data.credencial = { tipo: 'oficina', token: session! };
        this.logger.debug({ id: client.id, user: user.name }, 'Oficina en su sala');
        return true;
      }
    }

    return false;
  }

  handleDisconnect(client: Socket): void {
    this.logger.debug({ id: client.id }, 'Socket desconectado');
  }

  /**
   * Quién de la oficina tiene el panel abierto en este momento (29/11/2026).
   *
   * Sale de los sockets vivos, no de la base: una sesión dura doce horas y
   * no dice si la persona sigue ahí. Con el panel cerrado, o sin red, el
   * socket se cae en menos de un minuto y deja de contar.
   */
  async oficinaEnLinea(): Promise<Set<string>> {
    const enLinea = new Set<string>();
    if (!this.server) return enLinea;
    try {
      for (const socket of await this.server.in('office').fetchSockets()) {
        const id = (socket.data.principal as { id?: string } | undefined)?.id;
        if (id) enLinea.add(id);
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo saber quién está en línea');
    }
    return enLinea;
  }

  /* --------------------------------------------------------------- envíos */

  /**
   * Si el conductor tiene la aplicación conectada ahora mismo (30/11/2026).
   * La aplicación de Android no usa avisos web: recibe las ofertas solo por
   * aquí, y sin este dato el panel la daba por «sin avisos» aunque sonara.
   */
  async conductorConectado(driverId: string): Promise<boolean> {
    if (!this.server) return false;
    try {
      return (await this.server.in(`driver:${driverId}`).fetchSockets()).length > 0;
    } catch {
      return false;
    }
  }

  /** Oferta de carrera a un conductor concreto. */
  offerToDriver(driverId: string, offer: OfferPush): void {
    this.server?.to(`driver:${driverId}`).emit('ride:offer', { ...offer, restanMs: restan(offer.expiresAt) });
  }

  /**
   * Retira la oferta de las demás pantallas tras una aceptación.
   * Se emite a todos los conductores: el que no la tuviera simplemente la
   * ignora, y así no hace falta recordar a quién se le ofreció.
   */
  /** Le quita la oferta de una carrera a UN conductor, sin tocar la de los demás. */
  retirarOfertaDe(driverId: string, rideId: string): void {
    this.server?.to(`driver:${driverId}`).emit('ride:offer_revoked', { rideId });
  }

  /** La oferta ya no vale para nadie: la oficina la canceló, la cambió o venció. */
  revokeOffer(rideId: string): void {
    this.server?.emit('ride:offer_revoked', { rideId });
  }

  /**
   * Un conductor se quedó con la carrera: la oferta se retira a los demás,
   * con `motivo: 'tomada'` para que lean que otro la aceptó (04/12/2026).
   *
   * A él no (27/12/2026): cuando la oficina se la asigna no hubo «Aceptar» en
   * su teléfono, y leía «Otro conductor tomó la carrera» de una que era suya.
   * El `ride:changed` que le llega enseguida quita la oferta y abre la carrera.
   */
  ofertaTomada(rideId: string, driverId: string): void {
    this.server?.except(`driver:${driverId}`).emit('ride:offer_revoked', { rideId, motivo: 'tomada' });
  }

  observarCarreras(hacer: (ride: { id: string; status: string }) => void): void {
    this.alCambiarCarrera.push(hacer);
  }

  /** Cambio de estado de una carrera, para el panel. */
  rideChanged(ride: { id: string; code: string; status: string; version: number; driverId?: string | null }): void {
    for (const hacer of this.alCambiarCarrera) hacer(ride);
    this.server?.to('office').emit('ride:changed', {
      id: ride.id,
      code: ride.code,
      status: ride.status,
      version: ride.version,
      driverId: ride.driverId ?? null,
    });

    if (ride.driverId) {
      this.server?.to(`driver:${ride.driverId}`).emit('ride:changed', {
        id: ride.id,
        code: ride.code,
        status: ride.status,
        version: ride.version,
      });
    }
  }

  /**
   * Una oleada acaba de lanzarse, para seguirla en vivo desde el panel.
   *
   * Hace falta aparte de `ride:changed` porque de la oleada 2 en adelante la
   * carrera no cambia de estado —sigue Notificada—, y sin este evento el
   * panel no se enteraba de que el radio se habia ampliado.
   */
  rideWave(rideId: string, entrada: WaveLogEntry): void {
    this.server?.to('office').emit('ride:wave', { rideId, ...entrada });
  }

  /**
   * Al conductor se le cerró el turno sin que él lo pidiera: otro tomó su
   * móvil (relevo) o la oficina lo suspendió. La PWA vuelve a preguntar su
   * estado y muestra el motivo, en vez de quedarse esperando carreras que
   * ya no le van a llegar.
   */
  /**
   * Cierra la sesión de UN celular del conductor (17/11/2026): le avisa a la
   * PWA por qué y le corta el socket. La sala es por conductor, así que sin
   * esto un celular revocado seguía recibiendo ofertas por el socket hasta
   * que se reconectara.
   */
  async cerrarSesionDe(driverId: string, deviceId: string, motivo: string): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(`driver:${driverId}`).fetchSockets();
    for (const socket of sockets) {
      if ((socket.data.principal as { deviceId?: string } | undefined)?.deviceId !== deviceId) continue;
      socket.emit('session:closed', { motivo });
      socket.disconnect(true);
    }
  }

  /**
   * Un aviso de su carrera para el conductor (03/12/2026): cambió el medio de
   * pago o se le soltó por un cambio. Va también por aquí porque Android sale
   * sin notificaciones push; la PWA lo recibe por los dos caminos.
   */
  avisoAlConductor(driverId: string, aviso: { rideId: string; titulo: string; texto: string; soltada?: boolean }): void {
    this.server?.to(`driver:${driverId}`).emit('driver:aviso', aviso);
  }

  turnoCerrado(driverId: string, motivo: string): void {
    this.server?.to(`driver:${driverId}`).emit('shift:closed', { motivo });
  }

  /**
   * Un conductor cambió de estado (02/12/2026): abrió o cerró turno, entró o
   * salió de pausa, quedó libre. El panel solo se enteraba con su consulta de
   * cada 15 segundos, y la operadora podía ver «disponible» a quien ya no lo
   * estaba. No lleva el estado: el panel vuelve a pedir la flota.
   */
  driverChanged(driverId: string): void {
    this.server?.to('office').emit('driver:changed', { driverId });
  }

  /**
   * Turnos (etapa 2, 11/12/2026). Al conductor: su turno cambió (entró,
   * salió, cambió de puesto), y si hay algo que decirle, el aviso. No lleva
   * el puesto: la aplicación vuelve a pedir su turno. A la oficina: qué
   * colas cambiaron, para que el panel las vuelva a pedir.
   */
  turnoCambio(driverId: string, aviso?: { titulo: string; texto: string }): void {
    this.server?.to(`driver:${driverId}`).emit('turno:changed', aviso ? { aviso } : {});
  }

  colasCambiaron(colas: string[]): void {
    this.server?.to('office').emit('colas:changed', { colas });
  }

  /**
   * Mensajes (02/12/2026). Al conductor le va el mensaje entero, a su sala y
   * a ninguna otra. A la oficina solo le va de quién es la conversación que
   * cambió: en esa sala hay gente sin el permiso de mensajes, y el texto se
   * pide por la API, que sí lo comprueba.
   */
  mensajeAlConductor(driverId: string, mensaje: object): void {
    this.server?.to(`driver:${driverId}`).emit('message:new', mensaje);
  }

  mensajesCambiaron(driverId: string, nuevoDelConductor = false): void {
    this.server?.to('office').emit('message:changed', { driverId, nuevo: nuevoDelConductor });
  }

  /**
   * Emergencias (etapa 4). A la oficina solo le va que la lista cambió y si
   * hay una nueva: los datos se piden por la API. Al conductor no se le
   * avisa nada.
   */
  emergenciasCambiaron(nueva: boolean): void {
    this.server?.to('office').emit('emergencia:changed', { nueva });
  }

  /** Posición de un conductor, para el mapa de la oficina. */
  driverMoved(driverId: string, lat: number, lng: number, rumbo: number | null = null): void {
    // `rumbo` (14/12/2026): hacia dónde apunta su carro; el panel no lo adivina.
    this.server?.to('office').emit('driver:moved', { driverId, lat, lng, rumbo });
  }

  /** Alerta sonora en el panel: algo necesita a una persona ya (§5.2, §10.4). */
  alertOffice(alert: OfficeAlert): void {
    this.server?.to('office').emit('alert', alert);
  }
}

/**
 * Cuánto le queda a la oferta, en milisegundos (24/12/2026). La hora de
 * vencimiento sola no basta: la aplicación la comparaba con el reloj del
 * teléfono, y uno adelantado daba por vencida una oferta recién llegada.
 */
export function restan(venceEn: string | Date): number {
  return Math.max(0, new Date(venceEn).getTime() - Date.now());
}

/**
 * Una cookie mal formada (`tax_session=%E0`) no es una sesión (03/12/2026):
 * `decodeURIComponent` lanzaba y el socket anónimo quedaba conectado.
 */
function readCookie(header: string, name: string): string | undefined {
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
