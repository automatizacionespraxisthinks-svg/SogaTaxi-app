import type { MedioDePago, Oleada, Point, RideStatus, Servicio, VehicleType } from '@tax/shared';

/**
 * Estado de la sesión del conductor.
 *
 * La PWA muestra UNA pantalla por estado y como máximo dos toques por acción
 * (RNF Usabilidad). Por eso el estado es una fase única, no una pila de
 * pantallas: no hay menús ni navegación que perder bajo el sol.
 */

export type Phase =
  | 'login'
  | 'off_shift'
  | 'available'
  | 'paused'
  /** «Ocupado» (15/12/2026): lleva un pasajero que consiguió por su cuenta. */
  | 'busy'
  | 'offer'
  | 'ride'
  | 'summary';

/**
 * De dónde salió el punto de recogida, tal como lo guarda la API.
 *
 * `compartida` es la ubicación que mandó el cliente, exacta. `catalogo` es un
 * lugar conocido de Sogamoso que el cliente nombró («la terminal»). `geocodificada`
 * es una dirección escrita que el geocodificador resolvió, y puede quedarse
 * en la calle sin el número. `sin_ubicar` es una dirección que no resolvió.
 */
export type OrigenDelPunto = 'compartida' | 'catalogo' | 'geocodificada' | 'sin_ubicar';

/**
 * Qué tanto se le cree al punto (11/12/2026). Solo `aproximada` lleva el aviso
 * «Punto aproximado»: antes lo llevaba toda dirección escrita, también las que
 * estaban bien ubicadas. Ausente si la API todavía no lo manda.
 */
export type NivelDelPunto = 'exacta' | 'verificada' | 'confiable' | 'aproximada' | 'en_duda';

export interface CambioDeDireccion {
  id: string;
  tipo: 'direccion' | 'indicacion';
  /** La dirección de antes («direccion») o la indicación que había («indicacion»). */
  antes: string | null;
  /** La dirección nueva («direccion») o la indicación que se agregó («indicacion»). */
  nuevo: string;
  at: string;
}

export interface OfferedRide {
  /** Identificador de la carrera: es lo que apuntan los comandos. */
  rideId: string;
  code: string;
  pickupText: string;
  pickupReference?: string;
  /**
   * El punto del cliente. Ausente en una oferta (el socket no lo trae) y en
   * una carrera sin ubicar: la API le pone el centro del pueblo para poder
   * despachar, y ese no es un lugar al que mandar al conductor.
   */
  pickupPoint?: Point;
  pickupSource?: OrigenDelPunto;
  pickupNivel?: NivelDelPunto;
  /** El enlace de ubicación que mandó el cliente: «Ir con Maps» abre este. */
  pickupLink?: string;
  /**
   * Si el cliente paga con pago electrónico (Nequi, transferencia,
   * datáfono). Solo se las ofrecen a quien lo acepta, y el conductor lo ve
   * antes de aceptar para no llevarse la sorpresa al cobrar.
   */
  pagoElectronico: boolean;
  /** El medio exacto (Nequi, Daviplata, Llave) y el servicio, si los hay. */
  medioPago?: MedioDePago;
  servicio?: Servicio;
  distanceKm: number;
  etaMinutes: number;
  passengers: number;
  vehicleType: VehicleType;
  notes?: string;
  /** La carrera ya dio una vuelta completa sin conductor (21/11/2026). */
  urgente?: boolean;
  /**
   * Cliente: ausente mientras es una oferta, presente una vez aceptada.
   * El conductor no ve el teléfono hasta que la carrera es suya (§8.1).
   */
  customerPhone?: string;
  customerName?: string;
  /**
   * Cuándo subió el pasajero, en milisegundos. De él sale la cuenta atrás
   * de «Finalizar»: el servidor no deja cerrar antes del mínimo.
   */
  startedAt?: number;
  /** Cuándo llegó la foto del lugar; ausente si el cliente no mandó ninguna. */
  pickupPhotoAt?: string;
  /**
   * El último cambio que hizo el cliente desde que el conductor aceptó
   * (30/11/2026): otra dirección o una indicación nueva. La pantalla lo
   * avisa hasta que el conductor toque «Entendido».
   */
  cambioDeDireccion?: CambioDeDireccion;
  /** Fin de la ventana de la oferta, en milisegundos. */
  expiresAt: number;
  wave: Oleada;
  /** Del despacho por turnos: el servidor lo manda en todas las ofertas. */
  porTurnos?: boolean;
  /** El barrio del cliente: lo que dice la voz. */
  barrio?: string | null;
  /** El punto es aproximado: que se guíe por la dirección escrita. */
  aproximado?: boolean;
  /** Le llega por su turno: si no la acepta, sale de la cola. */
  turno?: { cola: string; puesto: number; sancionMin: number };
  /** Está enturnado y le llega por cercanía: conserva su puesto. */
  conservaPuesto?: boolean;
}

/** Lo que el despacho por turnos añade a una oferta, venga del socket o de `/me`. */
export interface LoDeTurnos {
  porTurnos?: boolean;
  barrio?: string | null;
  aproximado?: boolean;
  turno?: { cola: string; puesto: number; sancionMin: number };
  conservaPuesto?: boolean;
}

export function loDeTurnos(de: LoDeTurnos): LoDeTurnos {
  return {
    porTurnos: true,
    barrio: de.barrio ?? null,
    aproximado: de.aproximado === true,
    turno: de.turno,
    conservaPuesto: de.conservaPuesto === true,
  };
}

export interface SessionState {
  phase: Phase;
  /** Estado de la carrera mientras `phase` es 'ride'. */
  rideStatus: Extract<RideStatus, 'ASSIGNED' | 'DRIVER_ARRIVED' | 'IN_PROGRESS'>;
  offer: OfferedRide | null;
  online: boolean;
  /** Acciones hechas sin conexión, guardadas en el celular para reenviarse. */
  queued: number;
  shiftStartedAt: number | null;
  /** Desde cuándo va ocupado por su cuenta; solo cuenta en la fase `busy`. */
  busySince: number | null;
  ridesToday: number;
  /**
   * Minutos a bordo antes de poder finalizar. Los dice la API al abrir
   * (`rules.minRideMinutes`, que sale de `MIN_DURACION_CARRERA_MIN`): la PWA
   * no lleva número propio, porque uno escrito aquí contaría una cosa y el
   * servidor exigiría otra en cuanto la oficina cambiara la regla. Nulo
   * mientras la API no lo haya dicho.
   */
  minRideMinutes: number | null;
  /**
   * Distancia al punto de recogida, medida con cada lectura del GPS; dentro
   * de `radioLlegada` se habilita "Llegué" (§5.3). Nula mientras no se sabe.
   */
  metersToPickup: number | null;
  /** El radio de «Llegué», en metros, como lo dice la API. */
  radioLlegada: number;
}

export const initialSession: SessionState = {
  phase: 'login',
  rideStatus: 'ASSIGNED',
  offer: null,
  // Optimista no: decir «conectado» sin estarlo esconde justo el fallo que
  // el conductor necesita ver.
  online: false,
  queued: 0,
  shiftStartedAt: null,
  busySince: null,
  ridesToday: 0,
  minRideMinutes: null,
  metersToPickup: null,
  radioLlegada: 150,
};

export type SessionAction =
  | { type: 'login' }
  | { type: 'end_shift' }
  | { type: 'pause' }
  | { type: 'busy' }
  | { type: 'resume' }
  | { type: 'offer_received'; offer: OfferedRide }
  | { type: 'offer_accepted' }
  | { type: 'offer_rejected' }
  | { type: 'offer_expired' }
  | { type: 'arrived' }
  | { type: 'passenger_on_board' }
  | { type: 'finish' }
  | { type: 'back_to_available' }
  | { type: 'approach'; meters: number }
  | { type: 'set_online'; online: boolean }
  | { type: 'flush_queue' }
  | { type: 'queued'; count: number }
  | {
      type: 'restore';
      phase: Phase;
      offer: OfferedRide | null;
      rideStatus?: SessionState['rideStatus'];
      shiftStartedAt?: number | null;
      busySince?: number | null;
      totals?: { rides: number };
      minRideMinutes?: number;
      radioLlegada?: number;
      /**
       * Hay etapas de la carrera activa todavía en la cola: la API va por
       * detrás del teléfono y la pantalla se queda donde está.
       */
      conEtapasEnCola?: boolean;
    }
  | { type: 'shift_opened' }
  | { type: 'logged_out' };

/* ----------------------------------------------------- lo último que se supo */

const ULTIMO_ESTADO_KEY = 'tax.driver.ultimo-estado';
const TOKEN_KEY = 'tax.driver.token';

/**
 * Lo último que se supo de la sesión, guardado en el celular (17/11/2026).
 *
 * Antes, abrir la aplicación sin señal mostraba «Entrar» aunque el conductor
 * tuviera sesión y una carrera en curso: el estado solo venía de la API. Con
 * esto arranca donde estaba —su carrera, su turno— mientras la API vuelve a
 * contestar. Una oferta no se guarda: sin señal ya no se puede aceptar.
 */
export function guardarUltimoEstado(state: SessionState): void {
  if (state.phase === 'login') return;
  const enCarrera = state.phase === 'ride';
  const foto = {
    phase: state.phase === 'offer' || state.phase === 'summary' ? 'available' : state.phase,
    rideStatus: state.rideStatus,
    offer: enCarrera ? state.offer : null,
    shiftStartedAt: state.shiftStartedAt,
    ridesToday: state.ridesToday,
    minRideMinutes: state.minRideMinutes,
    radioLlegada: state.radioLlegada,
  };
  try {
    window.localStorage.setItem(ULTIMO_ESTADO_KEY, JSON.stringify(foto));
  } catch {
    // Sin almacenamiento, al abrir sin señal se verá el acceso, como antes.
  }
}

export function borrarUltimoEstado(): void {
  try {
    window.localStorage.removeItem(ULTIMO_ESTADO_KEY);
  } catch {
    // Nada que borrar.
  }
}

/** El estado con que arranca la aplicación: lo último que se supo, si hay sesión. */
export function estadoInicial(): SessionState {
  try {
    if (!window.localStorage.getItem(TOKEN_KEY)) return initialSession;
    const raw = window.localStorage.getItem(ULTIMO_ESTADO_KEY);
    if (!raw) return initialSession;
    return { ...initialSession, ...(JSON.parse(raw) as Partial<SessionState>), online: false, queued: 0 };
  } catch {
    return initialSession;
  }
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'login':
      return { ...state, phase: 'off_shift' };

    case 'end_shift':
      return { ...state, phase: 'off_shift', shiftStartedAt: null, offer: null };

    case 'pause':
      return { ...state, phase: 'paused' };

    case 'busy':
      return { ...state, phase: 'busy', busySince: Date.now() };

    case 'resume':
      return { ...state, phase: 'available' };

    case 'offer_received':
      /*
       * También desde el resumen de la carrera (02/12/2026): al finalizar, el
       * servidor ya lo tiene disponible y le ofrece la siguiente aunque no
       * haya tocado «Volver a estar disponible». Antes esa oferta se perdía
       * sin pantalla ni sonido, y el panel la daba por entregada.
       */
      if (state.phase === 'available' || state.phase === 'summary') {
        return { ...state, phase: 'offer', offer: action.offer };
      }
      /*
       * La misma carrera otra vez: es la oleada siguiente, que la mantiene
       * abierta para quien no contestó. Se alarga la cuenta atrás sin soltar
       * la pantalla de la oferta.
       */
      if (state.phase === 'offer' && state.offer?.rideId === action.offer.rideId) {
        return { ...state, offer: { ...state.offer, expiresAt: action.offer.expiresAt, wave: action.offer.wave } };
      }
      return state;

    case 'offer_accepted':
      return {
        ...state,
        phase: 'ride',
        rideStatus: 'ASSIGNED',
        // La distancia de la oferta vale hasta que llegue la primera lectura.
        metersToPickup: state.offer?.distanceKm ? Math.round(state.offer.distanceKm * 1000) : null,
      };

    case 'offer_rejected':
    case 'offer_expired':
      return { ...state, phase: 'available', offer: null };

    case 'arrived':
      return { ...state, rideStatus: 'DRIVER_ARRIVED' };

    case 'passenger_on_board':
      // La hora del teléfono, hasta que la API diga la suya al recuperar.
      return {
        ...state,
        rideStatus: 'IN_PROGRESS',
        offer: state.offer ? { ...state.offer, startedAt: state.offer.startedAt ?? Date.now() } : null,
      };

    case 'finish':
      return { ...state, phase: 'summary', ridesToday: state.ridesToday + 1 };

    case 'back_to_available':
      return { ...state, phase: 'available', offer: null, rideStatus: 'ASSIGNED' };

    case 'approach': {
      // De diez en diez metros: el GPS da una lectura por segundo, y pintar
      // la pantalla por un metro de diferencia no le dice nada al conductor.
      const meters = Math.round(Math.max(0, action.meters) / 10) * 10;
      return meters === state.metersToPickup ? state : { ...state, metersToPickup: meters };
    }

    case 'set_online':
      return { ...state, online: action.online };

    case 'flush_queue':
      return { ...state, queued: 0 };

    // El número de verdad, no uno más por cada cambio: con dos pendientes,
    // enviar el primero decía «3 acciones guardadas».
    case 'queued':
      return { ...state, queued: action.count };

    /** Estado recuperado de la API al abrir o recargar la aplicación. */
    case 'restore':
      /*
       * Con etapas de esta carrera sin enviar (02/12/2026), lo que dice la
       * API es viejo: sin esta guarda la pantalla volvía de «En el lugar» a
       * «Marcar que llegué», o la carrera ya finalizada reaparecía, y el
       * conductor repetía la etapa. Igual que la aplicación de Android.
       */
      if (action.conEtapasEnCola && state.phase !== 'login') {
        return {
          ...state,
          shiftStartedAt: action.shiftStartedAt ?? state.shiftStartedAt,
          ridesToday: Math.max(state.ridesToday, action.totals?.rides ?? 0),
          minRideMinutes: action.minRideMinutes ?? state.minRideMinutes,
          radioLlegada: action.radioLlegada ?? state.radioLlegada,
        };
      }

      /*
       * El resumen de la carrera lo cierra el conductor, no el servidor. Al
       * finalizar llega un `ride:changed` que dispara una recuperación, y sin
       * esta guarda el resumen se borraría en el mismo instante en que
       * aparece: el conductor no llegaría a ver que la carrera quedó cerrada.
       */
      if (state.phase === 'summary' && action.phase !== 'ride' && action.phase !== 'offer') {
        return {
          ...state,
          ridesToday: action.totals?.rides ?? state.ridesToday,
          minRideMinutes: action.minRideMinutes ?? state.minRideMinutes,
        };
      }

      return {
        ...state,
        busySince: action.busySince ?? null,
        phase: action.phase,
        offer: mismoPlazo(state.offer, action.offer),
        rideStatus: action.rideStatus ?? state.rideStatus,
        shiftStartedAt: action.shiftStartedAt ?? state.shiftStartedAt,
        ridesToday: action.totals?.rides ?? state.ridesToday,
        minRideMinutes: action.minRideMinutes ?? state.minRideMinutes,
        radioLlegada: action.radioLlegada ?? state.radioLlegada,
        // La distancia vieja no vale para otra carrera: se mide de nuevo.
        metersToPickup: action.offer?.rideId === state.offer?.rideId ? state.metersToPickup : null,
      };

    case 'shift_opened':
      return { ...state, phase: 'available', shiftStartedAt: Date.now() };

    case 'logged_out':
      return { ...initialSession, phase: 'login' };

    default:
      return state;
  }
}

/* --------------------------------------------------- lo que llega de la API */

interface ApiRide {
  /** Cuántas veces se lanzó el despacho; desde la segunda es urgente. */
  intentoDespacho?: number;
  /** La ronda en que va el despacho ahora (la de la oferta es en la que se creó). */
  wave?: number | null;
  id: string;
  code: string;
  status: string;
  pickupText: string;
  pickupReference: string | null;
  pickupLat: number | null;
  pickupLng: number | null;
  pickupSource?: OrigenDelPunto | null;
  pickupNivel?: NivelDelPunto | null;
  pickupLink?: string | null;
  /** Ausente si la API todavía no se ha actualizado: efectivo. */
  pagoElectronico?: boolean;
  medioPago?: MedioDePago | null;
  servicio?: Servicio | null;
  passengers: number;
  vehicleType: VehicleType;
  notes: string | null;
  etaMinutes: number | null;
  customerName?: string | null;
  customerPhone?: string;
  startedAt?: string | null;
  pickupPhotoAt?: string | null;
  /** Desde el 30/11/2026; una API vieja no lo manda. */
  cambioDeDireccion?: CambioDeDireccion | null;
}

/** Oferta recibida por socket (sin cliente). */
export interface ApiOffer {
  rideId: string;
  code: string;
  pickupText: string;
  pickupReference?: string | null;
  pagoElectronico?: boolean;
  medioPago?: MedioDePago | null;
  servicio?: Servicio | null;
  passengers: number;
  distanceKm: number;
  etaMinutes: number;
  expiresAt: string;
  /** Lo que le queda, en milisegundos; una oficina sin actualizar no lo manda. */
  restanMs?: number;
  wave: number;
  urgente?: boolean;
  porTurnos?: boolean;
  barrio?: string | null;
  aproximado?: boolean;
  turno?: { cola: string; puesto: number; sancionMin: number };
  conservaPuesto?: boolean;
}

/**
 * Cuándo vence, dicho con el reloj de este teléfono (24/12/2026). Con el reloj
 * adelantado, la hora del servidor hacía llegar vencida una oferta de diez
 * segundos; lo que le queda no depende de qué hora crea que es.
 */
export function venceEn(oferta: { expiresAt: string; restanMs?: number }): number {
  return oferta.restanMs !== undefined ? Date.now() + oferta.restanMs : new Date(oferta.expiresAt).getTime();
}

/**
 * La misma oferta traída otra vez conserva la hora en que vence (24/12/2026):
 * se calcula con lo que le queda y cambia unos milisegundos en cada consulta,
 * con lo que el aro volvía a llenarse a mitad de la cuenta.
 */
function mismoPlazo<T extends OfferedRide | null | undefined>(antes: OfferedRide | null | undefined, ahora: T): T {
  if (!antes || !ahora || antes.rideId !== ahora.rideId || Math.abs(antes.expiresAt - ahora.expiresAt) > 2_000) return ahora;
  return { ...ahora, expiresAt: antes.expiresAt };
}

export function offerFromSocket(push: ApiOffer): OfferedRide {
  return {
    rideId: push.rideId,
    code: push.code,
    pickupText: push.pickupText,
    pickupReference: push.pickupReference ?? undefined,
    pagoElectronico: push.pagoElectronico ?? false,
    medioPago: push.medioPago ?? undefined,
    servicio: push.servicio ?? undefined,
    distanceKm: push.distanceKm,
    etaMinutes: push.etaMinutes,
    passengers: push.passengers,
    vehicleType: 'sedan',
    expiresAt: venceEn(push),
    wave: Math.min(4, Math.max(1, push.wave)) as Oleada,
    urgente: push.urgente === true,
    ...loDeTurnos(push),
  };
}

/** Carrera ya asignada, tal como la devuelve `GET /v1/driver/rides/me`. */
export function offerFromRide(ride: ApiRide): OfferedRide {
  return {
    rideId: ride.id,
    code: ride.code,
    pickupText: ride.pickupText,
    pickupReference: ride.pickupReference ?? undefined,
    pickupPoint:
      ride.pickupSource !== 'sin_ubicar' && ride.pickupLat != null && ride.pickupLng != null
        ? { lat: ride.pickupLat, lng: ride.pickupLng }
        : undefined,
    pickupSource: ride.pickupSource ?? undefined,
    pickupNivel: ride.pickupNivel ?? undefined,
    pickupLink: ride.pickupLink ?? undefined,
    pagoElectronico: ride.pagoElectronico ?? false,
    medioPago: ride.medioPago ?? undefined,
    servicio: ride.servicio ?? undefined,
    distanceKm: 0,
    etaMinutes: ride.etaMinutes ?? 0,
    passengers: ride.passengers,
    vehicleType: ride.vehicleType,
    notes: ride.notes ?? undefined,
    customerName: ride.customerName ?? undefined,
    customerPhone: ride.customerPhone,
    startedAt: ride.startedAt ? new Date(ride.startedAt).getTime() : undefined,
    pickupPhotoAt: ride.pickupPhotoAt ?? undefined,
    cambioDeDireccion: ride.cambioDeDireccion ?? undefined,
    expiresAt: Date.now(),
    wave: 1,
  };
}

export type { ApiRide };
