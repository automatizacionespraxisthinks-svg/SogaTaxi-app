import { useSyncExternalStore } from 'react';
import type { Driver, Place, Ride, WahaSession, WaveLogEntry, Zone } from '@tax/shared';
import { OPEN_RIDE_STATUSES, pointInPolygon, type Point } from '@tax/shared';
import { ApiError, api } from '../api/client';
import { connectOfficeSocket, type OfficeAlert } from '../api/socket';
import { sonarAlarma } from './alarma';
import {
  toDriver,
  toRide,
  toRideDetail,
  toWahaSession,
  toZone,
  type ApiDriver,
  type ApiRide,
  type ApiRideDetail,
  type ApiWahaSession,
  type ApiZone,
} from '../api/mappers';

/**
 * Estado en vivo del panel.
 *
 * Sustituye al store simulado y mantiene exactamente la misma interfaz
 * (`useLive`, `actions`), así que las pantallas no cambiaron: lo que antes
 * movía un temporizador ahora lo mueven el socket y la API.
 *
 * El reparto de responsabilidades es deliberado:
 *  - el socket avisa de que algo cambió, y se aplica al momento para que la
 *    pantalla responda sin esperar;
 *  - la API es la verdad, y se vuelve a pedir en cuanto hay ocasión.
 * Si el socket se pierde un evento —y en señal rural se pierde—, el refresco
 * lo corrige. Lo contrario, fiarlo todo al socket, deja la oficina mirando
 * datos viejos sin saberlo.
 */

export interface LiveState {
  rides: Ride[];
  drivers: Driver[];
  zones: Zone[];
  places: Place[];
  wahaSessions: WahaSession[];
  /** Las alertas que aún no se han cerrado, la más reciente primero. */
  alerts: AlertaRecibida[];
  /** Carrera que acaba de cambiar; la fila la resalta un instante. */
  pulseRideId: string | null;
  /** Zona sobre la que se está lanzando una oleada; el mapa dibuja el barrido. */
  sweepZoneId: string | null;
  connected: boolean;
  loading: boolean;
  error: string | null;
  /** Avanza cada segundo: los contadores regresivos se suscriben a esto. */
  tick: number;
}

/** Una alerta del servidor con lo que el panel necesita para cerrarla. */
export interface AlertaRecibida extends OfficeAlert {
  id: number;
  at: number;
}

type Listener = () => void;

let state: LiveState = {
  rides: [],
  drivers: [],
  zones: [],
  places: [],
  wahaSessions: [],
  alerts: [],
  pulseRideId: null,
  sweepZoneId: null,
  connected: false,
  loading: true,
  error: null,
  tick: 0,
};

const listeners = new Set<Listener>();

function emit(next: Partial<LiveState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * El estado en vivo de este momento, sin suscribirse (14/12/2026): para quien
 * solo lo necesita al pasar algo (un aviso, un clic) y no debe volver a
 * dibujarse con cada movimiento de los taxis.
 */
export function leerLive(): LiveState {
  return state;
}

export function useLive<T>(selector: (snapshot: LiveState) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state),
  );
}

/* ------------------------------------------------------------- cargas --- */

/**
 * Carreras cuyo detalle esta cargado: alguien abrio su ficha.
 *
 * El listado no trae historial ni ofertas, y antes cada refresco del listado
 * reemplazaba la carrera entera por una sin ellos. Como cualquier evento
 * dispara un refresco, la pestaña de oleadas se vaciaba justo mientras se
 * miraba avanzar una carrera. Con esto, el listado respeta lo que ya habia
 * y el detalle se vuelve a pedir cuando cambia algo.
 */
const conDetalle = new Set<string>();

/**
 * Turnos del listado (03/12/2026). Dos cargas pueden cruzarse —un refresco
 * por evento y otro por reconexión— y la que empezó antes puede volver
 * después. Cada carga toma un turno al salir; al volver, si ya se aplicó una
 * que salió más tarde, su respuesta es vieja y se descarta.
 */
let turnoDelListado = 0;
let ultimoTurnoAplicado = 0;

/** La misma ronda, aunque venga una vez del listado y otra del detalle. */
function claveDeRonda(entrada: WaveLogEntry): string {
  return `${entrada.intento ?? ''}|${entrada.wave}|${entrada.startedAt}`;
}

/**
 * Junta el registro de rondas del detalle (entero) con el del listado (solo
 * el intento en curso, quizá con rondas nuevas: anotar una ronda no sube la
 * versión). Las rondas solo se añaden al final, así que basta con la unión.
 */
function unirRondas(previas: WaveLogEntry[], nuevas: WaveLogEntry[]): WaveLogEntry[] {
  const vistas = new Set(previas.map(claveDeRonda));
  const faltan = nuevas.filter((entrada) => !vistas.has(claveDeRonda(entrada)));
  if (faltan.length === 0) return previas;
  return [...previas, ...faltan].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/**
 * La fila del listado con lo que solo trae el detalle (03/12/2026): historial,
 * ofertas, el registro entero de rondas y la nota del cliente. Antes solo se
 * conservaban historial y ofertas, y con cada refresco la ficha perdía la
 * nota y las rondas de intentos anteriores.
 */
function conLoDelDetalle(nueva: Ride, previa: Ride): Ride {
  return {
    ...nueva,
    history: previa.history,
    offers: previa.offers,
    waveLog: unirRondas(previa.waveLog ?? [], nueva.waveLog ?? []),
    notaDelCliente: nueva.notaDelCliente ?? previa.notaDelCliente,
  };
}

async function loadRides(): Promise<void> {
  const turno = ++turnoDelListado;
  /*
   * Las abiertas aparte de las recientes (17/11/2026). Antes eran solo las
   * últimas 300 de cualquier día: una carrera activa más vieja que esas 300
   * desaparecía del tablero y de Carreras. Las abiertas van todas; las
   * recientes, para el historial de la jornada.
   */
  const [abiertas, recientes] = await Promise.all([
    api.get<ApiRide[]>(`/v1/admin/rides?status=${OPEN_RIDE_STATUSES.join(',')}&limit=500`),
    api.get<ApiRide[]>('/v1/admin/rides?limit=300'),
  ]);
  // Una carga que salió antes que la última aplicada trae datos viejos.
  if (turno < ultimoTurnoAplicado) return;
  ultimoTurnoAplicado = turno;

  const porId = new Map<string, ApiRide>();
  for (const row of [...recientes, ...abiertas]) porId.set(row.id, row);
  const rows = [...porId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const previas = new Map(state.rides.map((ride) => [ride.id, ride]));

  const listadas = rows.map((row) => {
    const nueva = toRide(row);
    const previa = previas.get(nueva.id);
    // Lo que ya hay es más nuevo —llegó por el socket o con el detalle
    // mientras esta respuesta viajaba—: se queda (03/12/2026).
    if (previa && previa.version > nueva.version) return previa;
    // Una cerrada ya no cambia: si su detalle se cargó, se conserva aunque
    // haya salido de `conDetalle` (03/12/2026).
    const conservar = previa && (conDetalle.has(nueva.id) || (cerrada(nueva) && previa.history.length > 0));
    return conservar && previa ? conLoDelDetalle(nueva, previa) : nueva;
  });

  /*
   * `conDetalle` ya no crece sin límite (03/12/2026): cada ficha abierta
   * dejaba su carrera ahí toda la jornada, y cada evento de cualquiera de
   * ellas volvía a pedir su detalle. Se quitan las cerradas —ya no cambian—
   * y las que salieron del listado.
   */
  const porIdListada = new Map(listadas.map((ride) => [ride.id, ride]));
  for (const id of conDetalle) {
    // Con la ficha abierta no se poda (03/12/2026): seguiría pidiéndose su detalle.
    if (fichasAbiertas.has(id)) continue;
    const ride = porIdListada.get(id) ?? previas.get(id);
    if (!ride || !porIdListada.has(id) || cerrada(ride)) conDetalle.delete(id);
  }

  /*
   * Una carrera abierta por su enlace (`/carreras/<id>`) puede no venir en el
   * listado: ni abierta ni entre las 300 recientes (03/12/2026). Antes se
   * perdía en cada refresco; la ficha se cerraba y se volvía a abrir en
   * «Resumen», sin bitácora ni rondas. Si su detalle está cargado, se queda.
   */
  const fuera = [...conDetalle]
    .filter((id) => !porIdListada.has(id))
    .map((id) => previas.get(id))
    .filter((ride): ride is Ride => ride !== undefined);

  emit({ rides: fuera.length === 0 ? listadas : [...listadas, ...fuera] });
}

/**
 * Fichas abiertas ahora mismo, con cuántas veces (la misma carrera puede
 * estar abierta en dos lugares). Mientras una ficha está abierta su carrera
 * no sale de `conDetalle` ni del estado, aunque el listado no la traiga.
 */
const fichasAbiertas = new Map<string, number>();

/** La ficha de `rideId` se abrió; devuelve con qué avisar que se cerró. */
export function mantenerFicha(rideId: string): () => void {
  fichasAbiertas.set(rideId, (fichasAbiertas.get(rideId) ?? 0) + 1);
  return () => {
    const quedan = (fichasAbiertas.get(rideId) ?? 1) - 1;
    if (quedan > 0) fichasAbiertas.set(rideId, quedan);
    else fichasAbiertas.delete(rideId);
  };
}

/**
 * La API contesta `INVALID_TRANSITION` («… esta está en NOTIFIED») cuando se
 * relanza una carrera que ya no está sin asignar. Si está buscando taxi, el
 * relanzamiento ya ocurrió: no hay nada que avisar como error.
 */
function yaBuscaTaxi(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.code === 'INVALID_TRANSITION' &&
    /\b(PENDING|NOTIFIED)\b|«(Pendiente|Notificada)»/.test(error.problem.detail ?? error.message)
  );
}

function cerrada(ride: Ride): boolean {
  return ride.status === 'COMPLETED' || ride.status === 'CANCELLED';
}

/**
 * Cada lectura de la flota lleva su número (05/12/2026): si una vieja (la
 * del sondeo cada 15 s) contesta después de una pedida al guardar, se
 * descarta, para que no vuelva a pintar lo de antes del cambio.
 */
let lecturaDeFlota = 0;

async function loadDrivers(): Promise<void> {
  const esta = ++lecturaDeFlota;
  const rows = await api.get<ApiDriver[]>('/v1/admin/drivers');
  if (esta !== lecturaDeFlota) return;
  emit({ drivers: rows.map(toDriver) });
}

async function loadReference(): Promise<void> {
  const zones = await api.get<ApiZone[]>('/v1/admin/zones');
  emit({ zones: zones.map(toZone) });
  await loadWaha();
}

async function loadWaha(): Promise<void> {
  const rows = await api.get<ApiWahaSession[]>('/v1/admin/waha');
  emit({ wahaSessions: rows.map(toWahaSession) });
}

let siguienteAlerta = 1;

/** Detalle completo de una carrera: historial y ofertas por oleada. */
export async function loadRideDetail(rideId: string): Promise<Ride> {
  conDetalle.add(rideId);
  const row = await api.get<ApiRideDetail>(`/v1/admin/rides/${rideId}`);
  const recibida = toRideDetail(row);
  /*
   * Si mientras se pedía llegó por el socket o el listado una versión más
   * nueva, se queda esa y solo se le pone lo que trae el detalle (03/12/2026).
   */
  const actual = state.rides.find((ride) => ride.id === rideId);
  const detailed =
    actual && actual.version > recibida.version
      ? {
          ...actual,
          history: recibida.history,
          offers: recibida.offers,
          waveLog: unirRondas(recibida.waveLog ?? [], actual.waveLog ?? []),
          notaDelCliente: recibida.notaDelCliente,
        }
      : recibida;
  emit({
    rides: state.rides.some((ride) => ride.id === rideId)
      ? state.rides.map((ride) => (ride.id === rideId ? detailed : ride))
      : [...state.rides, detailed],
  });
  return detailed;
}

/* -------------------------------------------------- refresco con rebote --- */

let refreshTimer: number | undefined;

/**
 * Varios eventos seguidos —una oleada ofreciendo a cinco conductores— no
 * deben disparar cinco recargas de la lista completa.
 */
function scheduleRefresh(): void {
  if (refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    void loadRides()
      // Si el listado vuelve a cargar, el letrero de error ya no es verdad.
      .then(() => {
        if (state.error) emit({ error: null });
      })
      .catch(reportError);
  }, 400);
}

/**
 * La flota se vuelve a pedir cuando el servidor avisa que un conductor
 * cambió de estado (02/12/2026). Varios avisos seguidos —una oleada que
 * acepta, tres que abren turno— hacen una sola petición.
 */
let flotaTimer: number | undefined;

function scheduleFlota(): void {
  if (flotaTimer !== undefined) return;
  flotaTimer = window.setTimeout(() => {
    flotaTimer = undefined;
    void loadDrivers().catch(() => undefined);
  }, 400);
}

/** Los que suenan pero no tienen letrero propio en la lista: no ocupan cupo. */
const AVISOS_SIN_LETRERO = new Set(['no_driver', 'line_down']);

/* ------------------------------------------ posiciones en vivo, por lotes --- */

/**
 * Las posiciones llegan muy seguidas: cada taxi manda la suya cada dos
 * segundos (`POSITION_REPORT_*` en la API), así que con la flota entera son
 * decenas de mensajes por segundo. Aplicada una por una, cada mensaje era una
 * vuelta de React con el mapa dentro.
 *
 * Se juntan y se aplican una vez por cuadro. La cola va indexada por
 * conductor, así que solo sobrevive la última posición de cada uno y no crece
 * aunque la pestaña esté tapada y `requestAnimationFrame` no corra: al volver
 * se pinta una sola vez, con el punto bueno de cada taxi.
 */
const movimientos = new Map<string, { point: Point; rumbo: number | null }>();
/*
 * Cada cuánto se aplican (27/11/2026). Antes era una vez por cuadro: con la
 * flota en la calle, toda la pantalla de Operación se volvía a calcular
 * decenas de veces por segundo. El mapa ya no lo necesita: desliza cada taxi
 * por su cuenta entre una posición y la siguiente.
 */
const TANDA_DE_MOVIMIENTOS_MS = 400;
let frameMovimientos: number | undefined;

function encolarMovimiento(driverId: string, point: Point, rumbo?: number | null): void {
  // Un rumbo nulo no borra el que ya se sabía: solo dice que en este tramo no cambió.
  const antes = movimientos.get(driverId);
  movimientos.set(driverId, { point, rumbo: rumbo ?? antes?.rumbo ?? null });
  if (frameMovimientos !== undefined) return;

  frameMovimientos = window.setTimeout(() => {
    frameMovimientos = undefined;
    if (movimientos.size === 0) return;

    const lote = new Map(movimientos);
    movimientos.clear();
    emit({
      drivers: state.drivers.map((driver) => {
        const mov = lote.get(driver.id);
        return mov
          ? { ...driver, position: mov.point, positionAgeSeconds: 0, rumbo: mov.rumbo ?? driver.rumbo ?? null }
          : driver;
      }),
    });
  }, TANDA_DE_MOVIMIENTOS_MS);
}

function olvidarMovimientos(): void {
  if (frameMovimientos !== undefined) window.clearTimeout(frameMovimientos);
  frameMovimientos = undefined;
  movimientos.clear();
}

function reportError(error: unknown): void {
  if (error instanceof ApiError && error.isUnauthorized) {
    emit({ error: 'La sesión expiró' });
    return;
  }
  emit({ error: error instanceof Error ? error.message : 'Error inesperado' });
}

/* ------------------------------------------------------------ acciones --- */

export const actions = {
  /** Vuelve a pedirlo todo; lo usa el letrero de error del panel (03/12/2026). */
  async reintentar() {
    emit({ error: null, loading: true });
    await bootstrap();
  },

  /** Las zonas otra vez, después de crear una o cambiar sus oleadas. */
  async refreshZones() {
    const zones = await api.get<ApiZone[]>('/v1/admin/zones');
    emit({ zones: zones.map(toZone) });
  },

  /**
   * Recarga la flota.
   *
   * Hace falta porque dar de alta o editar un conductor no genera evento de
   * socket: el tiempo real está pensado para las carreras, que cambian cada
   * segundo, no para el alta de personal, que pasa una vez al mes.
   */
  async refreshDrivers() {
    await loadDrivers();
  },

  /**
   * Relanza el despacho de una carrera sin asignar (§5.3, operador).
   *
   * Si ya estaba buscando taxi —otra operadora la relanzó, o el sistema lo
   * hizo solo— no es un error (03/12/2026): devuelve `'ya-buscaba'` y se
   * refresca el listado para que la fila deje de decir «Sin taxi».
   */
  async relaunch(rideId: string): Promise<'relanzada' | 'ya-buscaba'> {
    try {
      await api.post(`/v1/admin/rides/${rideId}/redispatch`);
    } catch (error) {
      if (yaBuscaTaxi(error)) {
        scheduleRefresh();
        return 'ya-buscaba';
      }
      throw error;
    }
    const ride = state.rides.find((r) => r.id === rideId);
    emit({ pulseRideId: rideId, sweepZoneId: ride?.zoneId ?? null });
    window.setTimeout(() => emit({ pulseRideId: null, sweepZoneId: null }), 2600);
    scheduleRefresh();
    return 'relanzada';
  },

  /** Asignación manual a un conductor concreto (RF-41). */
  async assign(rideId: string, driverId: string) {
    await api.post(`/v1/admin/rides/${rideId}/assign`, { driverId });
    emit({ pulseRideId: rideId });
    window.setTimeout(() => emit({ pulseRideId: null }), 900);
    scheduleRefresh();
    void loadDrivers().catch(reportError);
  },

  async cancel(rideId: string, reason: string) {
    await api.post(`/v1/admin/rides/${rideId}/cancel`, { reason });
    emit({ pulseRideId: rideId });
    window.setTimeout(() => emit({ pulseRideId: null }), 900);
    scheduleRefresh();
    void loadDrivers().catch(reportError);
  },

  dismissAlert(id: number) {
    emit({ alerts: state.alerts.filter((alerta) => alerta.id !== id) });
  },

  /**
   * Revisa las líneas ya, sin esperar al minuto del monitor. Devuelve la
   * revisión para que quien la pidió pueda decir qué salió.
   */
  async revisarLineas() {
    const revision = await api.post<{ ok: boolean; error: string | null; lineas: number; conectadas: number }>(
      '/v1/admin/system/whatsapp/revisar',
    );
    await loadWaha();
    return revision;
  },

  /** Quita una línea que ya no existe en WAHA (solo administradores). */
  async quitarLinea(id: string) {
    await api.del(`/v1/admin/waha/${encodeURIComponent(id)}`);
    await loadWaha();
  },
};

/* --------------------------------------------------------- arranque --- */

let started = false;

/**
 * La carga completa: zonas, líneas, carreras y flota. Fuera de `startLive`
 * (03/12/2026) para que el letrero de error del panel la pueda repetir con
 * «Reintentar».
 */
async function bootstrap(): Promise<void> {
  try {
    // Sin el outbox (17/11/2026): se pedía en cada refresco y nadie lo
    // mostraba, y ahora solo lo ve quien tiene `sistema.tecnico`.
    await Promise.all([loadReference(), loadRides(), loadDrivers()]);
    emit({ loading: false, error: null });
  } catch (error) {
    emit({ loading: false });
    reportError(error);
  }
}

export function startLive(): () => void {
  if (started || typeof window === 'undefined') return () => {};
  started = true;

  void bootstrap();

  // El primer `connect` del socket llega justo después de la carga inicial;
  // volver a pedirlo todo ahí duplicaría cada petición en cada arranque. Solo
  // las RE-conexiones necesitan rellenar el hueco.
  let everConnected = false;

  const disconnect = connectOfficeSocket({
    onConnectionChange: (connected) => {
      emit({ connected });

      if (!connected) return;
      if (everConnected) {
        // Durante la caída pasaron cosas de las que el socket ya no avisará.
        void bootstrap();
      }
      everConnected = true;
    },

    onRideChanged: (event) => {
      const known = state.rides.find((ride) => ride.id === event.id);

      if (known) {
        // Se aplica al momento para que la pantalla responda; el refresco
        // posterior trae el resto de campos.
        emit({
          rides: state.rides.map((ride) =>
            ride.id === event.id
              ? {
                  ...ride,
                  status: event.status as Ride['status'],
                  version: event.version,
                  driverId: event.driverId ?? undefined,
                }
              : ride,
          ),
          pulseRideId: event.id,
          sweepZoneId: event.status === 'NOTIFIED' ? (known.zoneId ?? null) : state.sweepZoneId,
        });
        window.setTimeout(() => emit({ pulseRideId: null }), 900);
        if (event.status === 'NOTIFIED') {
          window.setTimeout(() => emit({ sweepZoneId: null }), 2600);
        }
      }

      // Con la ficha abierta, que se vea quien acepto sin tener que reabrirla.
      if (conDetalle.has(event.id)) void loadRideDetail(event.id).catch(reportError);
      scheduleRefresh();
      // Quien tomó o soltó la carrera cambió de estado con ella.
      scheduleFlota();
    },

    onRideWave: (event) => {
      const { rideId, ...entrada } = event;

      // Se pinta al instante: la cuenta atras empieza cuando empieza la
      // oleada, no cuando termina de volver una peticion.
      emit({
        rides: state.rides.map((ride) =>
          ride.id === rideId ? { ...ride, wave: entrada.wave, waveLog: [...(ride.waveLog ?? []), entrada] } : ride,
        ),
      });

      // Y si la ficha esta abierta, se piden las ofertas: el evento dice
      // cuantos conductores, pero los nombres vienen con el detalle.
      if (conDetalle.has(rideId)) void loadRideDetail(rideId).catch(reportError);
    },

    onDriverMoved: (event) => {
      encolarMovimiento(event.driverId, { lat: event.lat, lng: event.lng }, event.rumbo);
    },

    onDriverChanged: () => scheduleFlota(),

    onAlert: (alert) => {
      const recibida = { ...alert, id: siguienteAlerta++, at: Date.now() };
      // Si una línea vuelve, la alerta de su caída ya no tiene sentido.
      const vigentes =
        alert.kind === 'line_up'
          ? state.alerts.filter((a) => !(a.kind === 'line_down' && a.lineId === alert.lineId))
          : state.alerts;
      /*
       * Los que suenan pero no tienen letrero propio no se guardan; del resto,
       * los cinco más nuevos. Desde el 03/12/2026 todos los letreros se quitan
       * solos a los 4 segundos (`SeVaSolo`), así que ya no hace falta apartar
       * los que antes se cerraban a mano.
       */
      if (!AVISOS_SIN_LETRERO.has(alert.kind)) {
        emit({ alerts: [recibida, ...vigentes].slice(0, 5) });
      }
      // Suena lo que necesita a alguien ya: una línea que dejó de atender, una
      // carrera que se quedó sin conductor, una que el conductor canceló o una
      // reserva que se acerca sin taxi. El letrero dura poco; el sonido avisa.
      if (
        alert.kind === 'line_down' ||
        alert.kind === 'no_driver' ||
        alert.kind === 'driver_cancelled' ||
        alert.kind === 'reserva_sin_taxi'
      )
        sonarAlarma();
      if (alert.kind === 'line_down' || alert.kind === 'line_up') void loadWaha().catch(reportError);
    },
  });

  // Red de seguridad: el estado de los conductores cambia sin que llegue un
  // `ride:changed` (abrir turno, pausa), y una posición puede perderse.
  const driversPoll = window.setInterval(() => {
    void loadDrivers().catch(() => undefined);
  }, 15_000);

  // Las líneas las escribe el monitor cada minuto; la alerta llega por el
  // socket, pero si el panel estaba reconectando justo entonces, esto la
  // recoge igual.
  const wahaPoll = window.setInterval(() => {
    void loadWaha().catch(() => undefined);
  }, 30_000);

  const ticker = window.setInterval(() => emit({ tick: state.tick + 1 }), 1000);

  return () => {
    disconnect();
    olvidarMovimientos();
    window.clearInterval(driversPoll);
    window.clearInterval(wahaPoll);
    window.clearInterval(ticker);
    started = false;
  };
}

/* -------------------------------------------------------- derivados --- */

/** Zona que contiene un punto, con las zonas ya cargadas de la API. */
export function zoneOf(point: Point): Zone | undefined {
  return state.zones.find((zone) => pointInPolygon(point, zone.polygon));
}
