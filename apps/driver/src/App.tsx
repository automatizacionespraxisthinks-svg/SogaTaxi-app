import type { AvisoDeDocumentos, ExcepcionDeDocumentos } from './components/AvisosDeDocumentos';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { MotionConfig, motion } from 'motion/react';
import { Wifi, WifiOff } from 'lucide-react';
import type { Oleada, Point, TurnoDelConductor } from '@tax/shared';
import { AVISO_SESION_VENCIDA, haversineKm } from '@tax/shared';
import { BANDA_DE_ESTADO, cn, screenTransition } from '@tax/ui';
import { AvisoImportante, TopStatus } from './components/Chrome';
import { BotonDeMensajes, FranjaDeMensaje, Mensajes } from './screens/Mensajes';
import { BotonDeCampana } from './components/Campana';
import { campanaDesdeLaSesion, olvidarCampana, recordarPunto } from './api/campana';
import { alLlegarMensaje, cargarMensajes, olvidarMensajes, silenciarMensajes, useMensajes } from './state/mensajes';
import { Acceso } from './screens/Acceso';
import { Turno } from './screens/Turno';
import { Oferta } from './screens/Oferta';
import { Carrera } from './screens/Carrera';
import { Resumen } from './screens/Resumen';
import { ApiError, api, confirmarAviso, installId, storeToken, storedToken } from './api/client';
import { connectDriverSocket, type OfferPush } from './api/socket';
import {
  clearQueueOf,
  esEtapaDeCarrera,
  etapasPendientes,
  flush,
  hayPendientesDe,
  onQueueChange,
  onQueueRejected,
  send,
  setQueueOwner,
  watchConnection,
} from './api/queue';
import {
  CADENCIA_POR_DEFECTO,
  watchPosition,
  type EstadoDeUbicacion,
  type PositionIntervals,
  type PositionWatcher,
} from './api/position';
import { disablePush, enablePush, pedirPermisoDeAvisos, pushSupport, type PushState } from './api/push';
import { vigilarActualizaciones } from './api/actualizacion';
import { prepararSonido } from './api/sonido';
import {
  borrarUltimoEstado,
  estadoInicial,
  guardarUltimoEstado,
  offerFromRide,
  venceEn,
  offerFromSocket,
  loDeTurnos,
  sessionReducer,
  type ApiRide,
  type LoDeTurnos,
  type Phase,
} from './state/session';

/**
 * Las carreras que el conductor rechazó en esta apertura de la app. Sin señal
 * el rechazo no llega a la oficina, y al volver la oferta reaparecía con la
 * alarma (por la ronda siguiente o al recuperar la sesión). Android hace lo
 * mismo con sus ofertas ya contestadas.
 */
const ofertasRechazadas = new Set<string>();

/** Cómo se llama cada etapa para el conductor, para avisarle si una no se registró. */
const NOMBRE_DE_ETAPA: Record<string, string> = {
  arrived: 'Llegué',
  board: 'Pasajero a bordo',
  finish: 'Finalizar',
  cancel: 'Cancelar',
};

/** Hora corta para el conductor: «3:45 p. m.». */
function horaCorta(instante: number | string): string {
  return new Date(instante).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' });
}

/** El servidor dice «Estás suspendido…» (antes «Está suspendido…»): sirven los dos. */
function esSuspension(mensaje: string): boolean {
  return mensaje.startsWith('Estás suspendido') || mensaje.startsWith('Está suspendido');
}

/** Orden de avance: decide si la pantalla entra por la derecha o por la izquierda. */
const ORDER: Record<Phase, number> = {
  login: 0,
  off_shift: 1,
  available: 2,
  paused: 2,
  busy: 2,
  offer: 3,
  ride: 4,
  summary: 5,
};

interface DriverSessionResponse {
  driver: { id: string; code: string; name: string };
  /** Turno abierto, si lo hay: decide si la PWA arranca en espera o fuera. */
  shift: { shiftId: string; plate: string; startedAt: string; paused: boolean; ocupadoDesde?: string | null } | null;
  /** Por qué se le cerró el turno solo (sin ubicación); de una API vieja no llega. */
  turnoCerrado?: string | null;
  /**
   * Hasta cuándo va la sanción automática (03/12/2026), con el turno en pausa.
   * Al cumplirse, el servidor lo vuelve a poner disponible sin que haga nada.
   */
  suspendidoHasta?: string | null;
  totals: { rides: number };
  /** Documentos vencidos o por vencer; de una API sin actualizar no llega. */
  avisos?: AvisoDeDocumentos[];
  excepciones?: ExcepcionDeDocumentos[];
  rules?: {
    minRideMinutes: number;
    /** Radio de «Llegué», en metros. */
    arrivalRadiusMeters?: number;
    /** Cada cuánto mandar la posición, en segundos, en carrera y en espera. */
    positionSeconds?: { ride: number; idle: number };
  };
  activeRide: ApiRide | null;
  pendingOffer:
    | ({
        rideId: string;
        wave: number;
        distanceKm: number;
        etaMinutes: number;
        expiresAt: string;
        restanMs?: number;
        ride: ApiRide;
      } & LoDeTurnos)
    | null;
  /** Su turno en la cola y las cantidades por barrio (etapa 3); una oficina sin turnos no lo manda. */
  turno?: TurnoDelConductor | null;
  /** La campana (etapa 4): su aviso llegó y sigue abierto. */
  campana?: boolean;
}

/** Los avisos de turno que no piden «Entendido». */
const AVISOS_DE_TURNO_DE_UN_VISTAZO = new Set(['Puesto 2', 'Tu turno', 'Saliste de tu barrio', 'Vas a perder tu puesto']);

export function App() {
  // Arranca con lo último que se supo: sin señal, el conductor ve su
  // carrera o su turno, no la pantalla de acceso.
  const [session, dispatch] = useReducer(sessionReducer, undefined, estadoInicial);
  const [notice, setNotice] = useState<string>();
  /** El último aviso de carrera que llegó por el socket: no se tapa con el genérico. */
  const avisoDeCarrera = useRef<{ rideId: string; en: number } | null>(null);
  /**
   * Lo que no puede perderse de un vistazo (03/12/2026): sesión cerrada,
   * código nuevo, suspensión, turno cerrado por la oficina, una etapa que no
   * se registró. Se queda hasta que toque «Entendido».
   */
  const [avisoImportante, setAvisoImportante] = useState<{ titulo: string; texto: string } | null>(null);
  /** Hasta cuándo dura la sanción automática; con ella, la pausa no se puede quitar. */
  const [suspendidoHasta, setSuspendidoHasta] = useState<number | null>(null);
  // Los turnos por barrio (etapa 3). Nulo: sin turno de trabajo o una oficina sin turnos.
  const [turnos, setTurnos] = useState<TurnoDelConductor | null>(null);
  /** Licencia, SOAT o técnico-mecánica vencidos o por vencer: se le avisa al entrar. */
  const [documentos, setDocumentos] = useState<AvisoDeDocumentos[]>([]);
  const [excepciones, setExcepciones] = useState<ExcepcionDeDocumentos[]>([]);
  const [push, setPush] = useState<PushState>(() => pushSupport());
  /** Si el teléfono está entregando la ubicación, para decirlo en la pantalla del turno. */
  const [ubicacion, setUbicacion] = useState<EstadoDeUbicacion>('ok');
  /**
   * Quién tiene la sesión y en qué carro, según la API. Con un celular que
   * comparten dos conductores, la pantalla tiene que decir de quién es el
   * turno (17/11/2026).
   */
  const [conductor, setConductor] = useState<{ code: string; name: string }>();
  const [placaDelTurno, setPlacaDelTurno] = useState<string>();
  const previousPhase = useRef<Phase>(session.phase);
  const positionWatcher = useRef<PositionWatcher>(undefined);
  /**
   * Cada cuánto manda la posición, según la API. En una referencia y no en el
   * estado porque solo la lee el vigilante del GPS: meterla en el reducer
   * volvería a pintar la pantalla cada vez que `/me` la confirma, sin que
   * nada de lo que se ve haya cambiado.
   */
  const cadencia = useRef<PositionIntervals>(CADENCIA_POR_DEFECTO);
  /**
   * El punto del cliente mientras el conductor va a recogerlo. Con él se mide
   * la distancia en cada lectura del GPS: el aviso de «a 300 m del punto» y
   * el «Llegué» habilitado bajo 150 m dependen de ella.
   */
  const puntoDeRecogida = useRef<Point | undefined>(undefined);

  const direction: 1 | -1 = ORDER[session.phase] >= ORDER[previousPhase.current] ? 1 : -1;
  useEffect(() => {
    previousPhase.current = session.phase;
  }, [session.phase]);

  /* --- estado al abrir: el socket solo trae lo que pase de ahora en adelante */
  /** El aviso de cierre automático que ya se mostró, para no repetirlo. */
  const cierreMostrado = useRef<string | null>(null);

  /**
   * Para qué conductor y qué turno ya se registró la suscripción de avisos
   * («código:turno»). `enablePush` iba en cada recuperación —cada
   * reconexión, cada `ride:changed`, cada minuto con sanción— y eran dos
   * peticiones más cada vez (03/12/2026). Ahora es una vez por apertura de
   * turno o por cambio de conductor, y cuando el conductor lo pide.
   */
  const avisosRegistradosPara = useRef<string | null>(null);
  /**
   * El servidor cerró el socket con `session:closed` y no se reconecta solo.
   * Si la recuperación confirma que la sesión sigue viva, se vuelve a montar.
   */
  const socketCerradoPorServidor = useRef(false);
  const [intentoDeSocket, setIntentoDeSocket] = useState(0);

  /**
   * Las carreras con un POST de etapa en vuelo (llegué, a bordo, finalizar),
   * con cuántos van, y la última que se finalizó desde este teléfono
   * (03/12/2026). Al finalizar con señal llega `ride:changed` y la
   * recuperación puede contestar antes que el POST: la API ya no la tiene
   * activa, salía «La carrera X ya no está a tu nombre» y después un resumen
   * sin carrera. Mientras tanto, la recuperación no cambia de pantalla.
   */
  const etapasEnVuelo = useRef(new Map<string, number>());
  // La carrera que este teléfono acaba de finalizar, por dos minutos, como
  // Android (03/12/2026): sin plazo, un «Finalizar» rechazado después dejaba
  // la carrera sin volver a la pantalla.
  const finalizadaAqui = useRef<{ id: string; en: number } | null>(null);
  const etapaPropiaDe = (id: string) =>
    (etapasEnVuelo.current.get(id) ?? 0) > 0 ||
    (finalizadaAqui.current?.id === id && performance.now() - finalizadaAqui.current.en < 120_000);

  /**
   * La última oferta que llegó por el socket y cuándo (03/12/2026). Si llega
   * mientras `restore` espera el GET `/me`, la respuesta ya es vieja y no la
   * trae: sin esto la recuperación la borraba de la pantalla.
   */
  const ofertaRecibida = useRef<{ rideId: string; en: number } | null>(null);

  /** El texto del último 401 que dio aviso, para no repetirlo en la pantalla de acceso. */
  const avisoDeAccesoMostrado = useRef<string | null>(null);

  /** Registra la suscripción y muestra el resultado, también si falló. */
  const activarAvisos = useCallback((permiso?: Promise<NotificationPermission>) => {
    void enablePush(permiso)
      .then(setPush)
      // Antes `.catch(() => undefined)`: si fallaba la red o el POST a
      // /push/subscribe, la pantalla seguía prometiendo avisos (03/12/2026).
      .catch(() => setPush('error'));
  }, []);

  /*
   * La sesión viva, para los manejadores del socket y para `restore`.
   *
   * El efecto del socket dependía de `session.phase` y del identificador de
   * la oferta, así que *cualquier* cambio de fase desmontaba el socket y lo
   * volvía a montar. Al reconectar se pide el estado, y eso devolvía al
   * conductor a «esperando carrera»: tomar una pausa la deshacía sola un
   * segundo después. Con la referencia los manejadores siguen viendo el
   * valor último sin que el socket se entere de nada.
   */
  const sesionViva = useRef(session);
  useEffect(() => {
    sesionViva.current = session;
  }, [session]);

  /**
   * `callarSinSenal` (03/12/2026): sin red, no pone «Sin señal: se muestra lo
   * último…». Lo usan aceptar y rechazar, que ya dejaron su propio aviso de
   * sin señal y no tiene que taparlo este.
   */
  const restore = useCallback(async (motivoDeCierre?: string, callarSinSenal = false) => {
    if (!storedToken()) return;

    try {
      const consultaDesde = performance.now();
      const me = await api.get<DriverSessionResponse>('/v1/driver/rides/me');
      if (socketCerradoPorServidor.current) {
        socketCerradoPorServidor.current = false;
        setIntentoDeSocket((n) => n + 1);
      }
      const shiftStartedAt = me.shift ? new Date(me.shift.startedAt).getTime() : null;
      setTurnos(me.turno ?? null);
      campanaDesdeLaSesion(me.campana === true, me.driver.code);

      // El turno se le cerró solo con la aplicación cerrada (30/11/2026): se
      // le dice por qué al volver, una vez, en vez de un «fuera de turno» mudo.
      if (!me.shift && me.turnoCerrado && cierreMostrado.current !== me.turnoCerrado) {
        cierreMostrado.current = me.turnoCerrado;
        setAvisoImportante({ titulo: 'Tu turno se cerró', texto: me.turnoCerrado });
      }
      if (me.shift) cierreMostrado.current = null;

      // Antes de cualquier `dispatch`: el efecto del GPS puede crear el
      // vigilante en ese mismo ciclo y tiene que leer ya la cadencia buena.
      if (me.rules?.positionSeconds) cadencia.current = me.rules.positionSeconds;
      setConductor({ code: me.driver.code, name: me.driver.name });
      setDocumentos(me.avisos ?? []);
      setExcepciones(me.excepciones ?? []);
      setQueueOwner(me.driver.code);
      /*
       * Con turno abierto y el permiso ya dado, la suscripción se vuelve a
       * registrar (17/11/2026). La pantalla decía «te avisamos aunque cierres
       * la aplicación» solo porque había permiso, aunque la suscripción
       * hubiera caducado o fuera de otro conductor del mismo celular.
       *
       * Una vez por turno y conductor (03/12/2026), no en cada recuperación.
       * Si el turno se acaba de abrir desde aquí, «Iniciar turno» ya la
       * registró: solo se anota con el identificador del turno.
       */
      if (me.shift) {
        const clave = `${me.driver.code}:${me.shift.shiftId}`;
        if (avisosRegistradosPara.current === `${me.driver.code}:nuevo`) {
          avisosRegistradosPara.current = clave;
        } else if (
          avisosRegistradosPara.current !== clave &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          avisosRegistradosPara.current = clave;
          activarAvisos();
        }
      }
      setPlacaDelTurno(me.shift?.plate);
      setSuspendidoHasta(me.suspendidoHasta ? new Date(me.suspendidoHasta).getTime() : null);

      // La placa del turno abierto manda sobre la recordada: es la que de
      // verdad está asociada en la base.
      if (me.shift) {
        try {
          window.localStorage.setItem('tax.driver.plate', me.shift.plate);
        } catch {
          // Sin almacenamiento, el conductor la escribe de nuevo.
        }
      }

      if (me.activeRide) {
        dispatch({
          type: 'restore',
          phase: 'ride',
          offer: offerFromRide(me.activeRide),
          rideStatus: me.activeRide.status as 'ASSIGNED' | 'DRIVER_ARRIVED' | 'IN_PROGRESS',
          shiftStartedAt,
          totals: me.totals,
          minRideMinutes: me.rules?.minRideMinutes,
          radioLlegada: me.rules?.arrivalRadiusMeters,
          conEtapasEnCola:
            hayPendientesDe(`/v1/driver/rides/${me.activeRide.id}/`) || etapaPropiaDe(me.activeRide.id),
        });
        return;
      }

      /*
       * La carrera se fue sin que él la cerrara (03/12/2026): la canceló el
       * cliente, la oficina o se le soltó por un cambio de dirección o de
       * pago. Se le dice, con el mismo texto de Android, en vez de volver
       * mudo a «Esperando carrera». Con etapas suyas todavía en la cola no:
       * la API va por detrás del teléfono.
       */
      const antes = sesionViva.current;
      if (antes.phase === 'ride' && antes.offer && etapaPropiaDe(antes.offer.rideId)) {
        /*
         * Un POST de etapa de esta carrera sigue en vuelo, o se acaba de
         * finalizar desde aquí (03/12/2026): la API ya la cerró por eso. Ni
         * aviso ni cambio de pantalla; la respuesta del POST lleva al resumen.
         */
        dispatch({
          type: 'restore',
          phase: 'ride',
          offer: antes.offer,
          shiftStartedAt,
          totals: me.totals,
          minRideMinutes: me.rules?.minRideMinutes,
          radioLlegada: me.rules?.arrivalRadiusMeters,
          conEtapasEnCola: true,
        });
        return;
      }
      const yaAvisada =
        avisoDeCarrera.current?.rideId === antes.offer?.rideId && performance.now() - (avisoDeCarrera.current?.en ?? 0) < 60_000;
      if (
        antes.phase === 'ride' &&
        antes.offer &&
        !yaAvisada &&
        !hayPendientesDe(`/v1/driver/rides/${antes.offer.rideId}/`)
      ) {
        setNotice(`La carrera ${antes.offer.code} ya no está a tu nombre. Si tienes dudas, llama a la oficina.`);
      }

      /*
       * La oferta en pantalla llegó mientras el GET estaba en vuelo
       * (03/12/2026): lo que contestó `/me` es de antes y no la conoce. Ni la
       * fase ni la oferta se tocan; igual que Android.
       */
      const recibida = ofertaRecibida.current;
      if (
        antes.phase === 'offer' &&
        antes.offer &&
        recibida?.rideId === antes.offer.rideId &&
        recibida.en > consultaDesde
      ) {
        dispatch({
          type: 'restore',
          phase: 'offer',
          offer: antes.offer,
          shiftStartedAt,
          totals: me.totals,
          minRideMinutes: me.rules?.minRideMinutes,
          radioLlegada: me.rules?.arrivalRadiusMeters,
        });
        return;
      }

      // Una oferta que ya venció en el reloj del teléfono no se vuelve a
      // poner (03/12/2026): ahora al vencer se recupera la sesión, y el
      // servidor puede tardar un segundo en retirarla; sin esto la pantalla
      // volvería a la misma oferta en cero, una y otra vez.
      if (
        me.pendingOffer &&
        !ofertasRechazadas.has(me.pendingOffer.ride.id) &&
        venceEn(me.pendingOffer) > Date.now() + 1000
      ) {
        const offer = offerFromRide(me.pendingOffer.ride);
        dispatch({
          type: 'restore',
          phase: 'offer',
          shiftStartedAt,
          totals: me.totals,
          minRideMinutes: me.rules?.minRideMinutes,
          radioLlegada: me.rules?.arrivalRadiusMeters,
          offer: {
            ...offer,
            distanceKm: me.pendingOffer.distanceKm,
            etaMinutes: me.pendingOffer.etaMinutes,
            expiresAt: venceEn(me.pendingOffer),
            wave: Math.min(4, Math.max(1, me.pendingOffer.ride.wave ?? me.pendingOffer.wave)) as Oleada,
            // Desde el segundo intento ya dio una vuelta sin taxi (03/12/2026):
            // la oferta del socket lo dice; la recuperada se deduce igual.
            urgente: (me.pendingOffer.ride.intentoDespacho ?? 1) >= 2,
            ...loDeTurnos(me.pendingOffer),
            // Una oferta no lleva cliente aunque venga de la carrera.
            customerName: undefined,
            customerPhone: undefined,
          },
        });
        return;
      }

      // Con turno abierto se vuelve a la espera, no a «fuera de turno»:
      // ofrecer «iniciar turno» cuando ya hay uno deja al conductor
      // chocando contra el índice único sin forma de salir.
      //
      // Y si estaba en pausa, se vuelve a la pausa. Esta línea decía
      // 'available' a secas: cualquier recuperación —reconectar el socket,
      // reabrir la aplicación— le quitaba la pausa al conductor sin que él
      // tocara nada.
      dispatch({
        type: 'restore',
        phase: me.shift ? (me.shift.ocupadoDesde ? 'busy' : me.shift.paused ? 'paused' : 'available') : 'off_shift',
        busySince: me.shift?.ocupadoDesde ? Date.parse(me.shift.ocupadoDesde) : null,
        offer: null,
        shiftStartedAt,
        totals: me.totals,
        minRideMinutes: me.rules?.minRideMinutes,
        radioLlegada: me.rules?.arrivalRadiusMeters,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        /*
         * El token NO se borra.
         *
         * Un 401 aquí casi nunca quiere decir «esta credencial ya no existe».
         * Quiere decir que la oficina suspendió al conductor o lo desactivó, y
         * el servidor deja de resolver su token mientras eso dure; el token
         * sigue siendo bueno y vuelve a servir en cuanto lo habiliten.
         *
         * Borrándolo, una suspensión de media hora le costaba al conductor
         * volver a entrar con cédula y código. Y si de verdad le
         * revocaron el celular, guardarlo no le da nada: el servidor no lo
         * acepta nunca más y va a ver esta misma pantalla.
         */
        // Ya en la pantalla de acceso (03/12/2026): cada vuelta a la aplicación
        // repregunta `/me` y daba otro 401; el aviso salía otra vez igual.
        const yaEnAcceso = sesionViva.current.phase === 'login';
        dispatch({ type: 'logged_out' });
        // Si entra otro conductor, no ve el nombre ni los avisos de este (13/12/2026).
        setConductor(undefined);
        setPlacaDelTurno(undefined);
        setDocumentos([]);
        setExcepciones([]);
        setTurnos(null);
        setSuspendidoHasta(null);
        // Al volver a entrar se registra de nuevo la suscripción de avisos.
        avisosRegistradosPara.current = null;
        // Con la pantalla de acceso el socket se desmonta; al volver a entrar
        // se monta solo, sin necesidad de forzarlo.
        socketCerradoPorServidor.current = false;
        // Suspendido: el servidor dice hasta cuándo, y eso es lo que importa.
        // Y si la sesión venció por quince días sin turno, también lo dice.
        const aviso = esSuspension(error.message)
          ? { titulo: 'Estás suspendido', texto: error.message }
          : error.message.startsWith(AVISO_SESION_VENCIDA)
            ? { titulo: 'Tu sesión venció', texto: error.message }
            : motivoDeCierre
              ? // Lo que dijo el servidor al cerrar el socket («La oficina te
                // generó un código nuevo…»), más claro que el genérico (03/12/2026).
                { titulo: 'Se cerró tu sesión', texto: motivoDeCierre }
              : {
                titulo: 'Tu sesión no está activa',
                texto:
                  'Puede que hayas entrado en otro celular, o que la oficina pausara tu acceso. Entra de nuevo o llama a la oficina.',
              };
        // Se compara el texto del 401, no el del aviso: el de «Se cerró tu
        // sesión» trae el motivo del socket y el de la vuelta siguiente, no.
        if (!yaEnAcceso || avisoDeAccesoMostrado.current !== error.message) {
          avisoDeAccesoMostrado.current = error.message;
          setAvisoImportante(aviso);
        }
      } else if (error instanceof ApiError && error.isRetryable) {
        /*
         * Sin señal o el servidor reiniciándose: se queda con lo último que
         * se supo y se reintenta solo. Antes se quedaba en «Entrar» hasta
         * que el conductor cambiaba de aplicación y volvía.
         */
        if (!callarSinSenal) {
          setNotice('Sin señal: se muestra lo último que se sabía. Se actualiza solo al volver.');
        }
        reintento.current ??= window.setTimeout(() => {
          reintento.current = undefined;
          void restore(motivoDeCierre, callarSinSenal);
        }, 15_000);
      } else {
        /*
         * Cualquier otro fallo (una respuesta rara del servidor, un 4xx que no
         * es de sesión) antes se callaba y la pantalla quedaba con lo viejo
         * (13/12/2026). Ahora avisa y reintenta como sin señal.
         */
        console.error('No se pudo leer /me', error);
        if (!callarSinSenal) {
          setNotice('No se pudo actualizar tu información. Se vuelve a intentar sola.');
        }
        reintento.current ??= window.setTimeout(() => {
          reintento.current = undefined;
          void restore(motivoDeCierre, callarSinSenal);
        }, 15_000);
      }
    }
  }, [activarAvisos]);
  const reintento = useRef<number | undefined>(undefined);

  /*
   * Al cumplirse la sanción automática el servidor lo vuelve a poner
   * disponible en menos de un minuto (03/12/2026), y la oficina puede
   * levantarla antes. Mientras dure se pregunta cada minuto, para que la
   * pantalla pase sola de «Suspendido» a «Esperando carrera» sin que el
   * conductor toque nada. Es una consulta por minuto y solo del sancionado.
   */
  useEffect(() => {
    if (suspendidoHasta === null) return;
    const id = window.setInterval(() => void restore(), 60_000);
    return () => window.clearInterval(id);
  }, [suspendidoHasta, restore]);

  useEffect(() => {
    void restore();
    // Al volver la red se recupera ya, sin esperar el reintento.
    const alVolverLaRed = () => {
      if (storedToken()) void restore();
    };
    window.addEventListener('online', alVolverLaRed);
    return () => window.removeEventListener('online', alVolverLaRed);
  }, [restore]);

  /*
   * Versión nueva: se recarga sola, pero solo en un momento seguro —sin
   * oferta ni carrera en pantalla y sin nada en la cola—. Si llega en medio
   * de una carrera, espera a que termine.
   */
  useEffect(() => prepararSonido(), []);

  const [versionNueva, setVersionNueva] = useState(false);
  useEffect(() => vigilarActualizaciones(() => setVersionNueva(true)), []);
  useEffect(() => {
    if (!versionNueva) return;
    const seguro = ['login', 'off_shift', 'available', 'paused', 'busy'].includes(session.phase) && session.queued === 0;
    if (seguro) window.location.reload();
  }, [versionNueva, session.phase, session.queued]);

  // Lo último que se supo, para arrancar con ello la próxima vez.
  useEffect(() => {
    if (session.phase === 'login') borrarUltimoEstado();
    else guardarUltimoEstado(session);
  }, [session]);

  /*
   * Red del navegador, que es lo único que se puede saber antes de entrar.
   *
   * El socket solo se conecta con sesión abierta —sin token el servidor lo
   * cierra—, así que en la pantalla de acceso su estado es «desconectado»
   * siempre. Usarlo ahí hacía que la aplicación saludara con «Sin conexión»
   * a un conductor que tenía internet perfectamente, y encima le ofreciera
   * guardar acciones para reenviarlas, cosa que no existe antes de entrar.
   *
   * `navigator.onLine` no es infalible —da verdadero conectado a un router
   * sin salida— pero distingue el caso que importa: el celular sin señal en
   * una vereda frente al celular que sí tiene datos.
   */
  const [redDelNavegador, setRedDelNavegador] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );

  useEffect(() => {
    const marcar = () => setRedDelNavegador(navigator.onLine);
    window.addEventListener('online', marcar);
    window.addEventListener('offline', marcar);
    return () => {
      window.removeEventListener('online', marcar);
      window.removeEventListener('offline', marcar);
    };
  }, []);

  /* --- acceso en pausa: se vuelve a intentar al volver a la aplicación ---- */
  /*
   * Token guardado y la pantalla de acceso delante significa suspendido o
   * desactivado, no sin credencial. Se vuelve a preguntar cada vez que el
   * conductor trae la aplicación al frente: así, en cuanto la oficina lo
   * habilita, entra solo sin escribir nada.
   */
  useEffect(() => {
    if (session.phase !== 'login' || !storedToken()) return;

    const alVolver = () => {
      if (document.visibilityState === 'visible') void restore();
    };

    document.addEventListener('visibilitychange', alVolver);
    return () => document.removeEventListener('visibilitychange', alVolver);
  }, [session.phase, restore]);

  /*
   * En turno y esperando ofertas, al volver a la aplicación (por ejemplo al
   * tocar el aviso de una oferta) se pregunta de una vez por la oferta viva
   * (04/12/2026). Antes se esperaba a que el socket reconectara, y con el
   * teléfono recién desbloqueado eso podía tardar segundos: la oferta vencía
   * con el conductor mirando la pantalla de espera.
   */
  useEffect(() => {
    if (session.phase !== 'available') return;
    const alVolver = () => {
      if (document.visibilityState === 'visible') void restore();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => document.removeEventListener('visibilitychange', alVolver);
  }, [session.phase, restore]);

  /* --- socket: ofertas y cambios de la carrera propia ---------------------- */

  /**
   * La carrera que este conductor está aceptando. El servidor retira la oferta
   * de todos en cuanto alguien la acepta, y ese aviso llega antes que la
   * respuesta de su propia aceptación: sin esto, al que la tomó le decía
   * «Otro conductor tomó la carrera».
   */
  const aceptando = useRef<string | null>(null);

  const conSesion = session.phase !== 'login';

  /*
   * Mensajes con la oficina (02/12/2026). Con una oferta en pantalla no
   * suenan, no baja la franja y no se abre la conversación: la oferta dura
   * segundos y nada la tapa. Solo sube el contador.
   */
  const mensajes = useMensajes();
  const [verMensajes, setVerMensajes] = useState(false);
  const enOferta = session.phase === 'offer';
  useEffect(() => {
    silenciarMensajes(enOferta);
    if (enOferta) setVerMensajes(false);
  }, [enOferta]);
  useEffect(() => {
    if (!conSesion) {
      olvidarMensajes();
      setVerMensajes(false);
    } else if (!enOferta) {
      // Al entrar y al cambiar de pantalla: abrir o cerrar turno cambia si puede escribir.
      void cargarMensajes();
    }
  }, [conSesion, enOferta, session.phase]);

  useEffect(() => {
    if (!conSesion) return;

    const disconnect = connectDriverSocket({
      onConnectionChange: (connected) => {
        dispatch({ type: 'set_online', online: connected });
        // Al reconectar puede haber una oferta o una carrera que no se vio.
        // Primero lo que quedó en la cola y después el estado: si no, un
        // «Llegué» todavía sin enviar haría retroceder la pantalla.
        if (connected) void flush().finally(() => void restore());
        if (connected) void cargarMensajes();
      },

      onOffer: (push: OfferPush) => {
        if (ofertasRechazadas.has(push.rideId)) return;
        /*
         * Solo se confirma la oferta que de verdad se va a mostrar
         * (03/12/2026). Antes se confirmaban todas, también la que llegaba
         * con otra oferta en pantalla, en carrera o en pausa: el reducer la
         * descarta, pero el panel la daba por entregada y no la reenviaba.
         * Es la misma regla que `offer_received` en el reducer.
         */
        const actual = sesionViva.current;
        const seMuestra =
          actual.phase === 'available' ||
          actual.phase === 'summary' ||
          (actual.phase === 'offer' && actual.offer?.rideId === push.rideId);
        const oferta = offerFromSocket(push);
        if (seMuestra) ofertaRecibida.current = { rideId: push.rideId, en: performance.now() };
        dispatch({ type: 'offer_received', offer: oferta });
        // Se adelanta lo que hará el reducer: si llega otra en el mismo
        // instante, antes de pintar, ya ve esta en pantalla y no se confirma.
        if (seMuestra && actual.phase !== 'offer') sesionViva.current = { ...actual, phase: 'offer', offer: oferta };
        // Con la aplicación abierta, el socket es la entrega: se confirma
        // para que el panel no la cuente como «sin confirmar».
        if (seMuestra && push.offerId && push.firma) confirmarAviso(push.offerId, push.firma);
      },

      onOfferRevoked: (rideId, tomada) => {
        // Llega a todos los conductores; solo importa si es la que se está
        // mirando ahora mismo.
        const actual = sesionViva.current;
        if (aceptando.current === rideId) return;
        if (actual.phase === 'offer' && actual.offer?.rideId === rideId) {
          dispatch({ type: 'offer_rejected' });
          // Solo si otro la aceptó (04/12/2026): antes salía también cuando
          // la oficina la cancelaba.
          setNotice(tomada ? 'Otro conductor tomó la carrera.' : 'La carrera ya no está disponible.');
          // Como al rechazar o vencer (03/12/2026): otra oferta viva que llegó
          // mientras esta estaba en pantalla se descartó; se trae ahora.
          void restore(undefined, true);
        }
      },

      onRideChanged: () => {
        void restore();
      },

      // El servidor cortó el socket y `/me` da 401: el flujo de acceso de siempre.
      onSesionNoValida: () => {
        void restore();
      },

      onMessage: alLlegarMensaje,

      /*
       * Su turno en la cola cambió (etapa 3). Lo que no puede perderse (salió
       * de la cola, quedó suspendido) espera «Entendido»; lo demás es un
       * aviso de un vistazo. Los títulos los pone `turnos.service.ts`.
       */
      onTurno: (aviso) => {
        if (aviso?.texto) {
          if (AVISOS_DE_TURNO_DE_UN_VISTAZO.has(aviso.titulo)) setNotice(aviso.texto);
          else setAvisoImportante({ titulo: aviso.titulo || 'Tu turno', texto: aviso.texto });
        }
        void restore();
      },

      onAviso: ({ rideId, texto, soltada }) => {
        // Solo el de «ya no tienes la carrera» calla el genérico: tras «Sigues
        // con ella», una cancelación después tiene que avisarse.
        if (soltada) avisoDeCarrera.current = { rideId, en: performance.now() };
        setNotice(texto);
      },

      // Le cerraron el turno: otro tomó su móvil o la oficina lo suspendió.
      // Se dice por qué y se vuelve a preguntar el estado, que lo lleva a
      // «fuera de turno» o, si está suspendido, a la pantalla de acceso.
      onShiftClosed: (motivo) => {
        setAvisoImportante({
          titulo: esSuspension(motivo) || motivo.startsWith('Quedaste suspendido') ? 'Estás suspendido' : 'Te cerraron el turno',
          texto: motivo,
        });
        void restore();
      },
      onSessionClosed: (motivo) => {
        /*
         * La credencial NO se borra (03/12/2026). El servidor manda esto en
         * dos casos (`realtime.gateway.ts`): al revocar este celular
         * (`cerrarSesionDe`: código nuevo, la oficina cerró la sesión del
         * celular, baja de la cuenta o entró en otro celular) y en la
         * revisión periódica de sockets, cada cinco minutos, cuando el token
         * ya no resuelve. Eso último también pasa con un conductor que la
         * oficina suspendió o desactivó, y su token vuelve a servir cuando lo
         * habiliten: borrándola, tenía que volver a escribir cédula y código.
         * Al conectar con un token que no vale el servidor solo corta el
         * socket, sin este aviso. Se pregunta el estado y decide un 401 de
         * verdad, igual que en `restore`; si de verdad la revocaron, la API
         * no la acepta nunca más y se ve el acceso con el motivo que dio el
         * servidor.
         */
        socketCerradoPorServidor.current = true;
        void restore(motivo);
      },
    });

    return disconnect;
  }, [conSesion, restore, intentoDeSocket]);

  /* --- posición: solo con turno abierto ------------------------------------ */
  useEffect(() => {
    // También con una oferta en pantalla y en el resumen de la carrera
    // (02/12/2026): antes el vigilante se apagaba en esas dos pantallas, no
    // se enviaba ubicación mientras duraban y al aceptar se empezaba sin
    // ninguna lectura.
    const onShift =
      session.phase === 'available' ||
      session.phase === 'paused' ||
      session.phase === 'busy' ||
      session.phase === 'ride' ||
      session.phase === 'offer' ||
      session.phase === 'summary';

    if (!onShift) {
      positionWatcher.current?.stop();
      positionWatcher.current = undefined;
      setUbicacion('ok');
      return;
    }

    positionWatcher.current ??= watchPosition({
      onError: setNotice,
      onEstado: setUbicacion,
      intervals: () => cadencia.current,
      onPosition: (punto) => {
        recordarPunto(punto);
        const destino = puntoDeRecogida.current;
        if (destino) dispatch({ type: 'approach', meters: haversineKm(punto, destino) * 1000 });
      },
    });
    positionWatcher.current.setRideId(session.phase === 'ride' ? session.offer?.rideId : undefined);

    return () => {
      if (session.phase === 'off_shift' || session.phase === 'login') {
        positionWatcher.current?.stop();
        positionWatcher.current = undefined;
      }
    };
  }, [session.phase, session.offer?.rideId]);

  const yendoAlPunto =
    session.phase === 'ride' &&
    (session.rideStatus === 'ASSIGNED' || session.rideStatus === 'DRIVER_ARRIVED');
  const pickupLat = yendoAlPunto ? session.offer?.pickupPoint?.lat : undefined;
  const pickupLng = yendoAlPunto ? session.offer?.pickupPoint?.lng : undefined;
  useEffect(() => {
    puntoDeRecogida.current =
      pickupLat !== undefined && pickupLng !== undefined ? { lat: pickupLat, lng: pickupLng } : undefined;
    // Si el GPS ya tiene posición, la distancia se pone al día sin esperar
    // a la próxima lectura: al reabrir la aplicación, por ejemplo.
    const ultima = positionWatcher.current?.last();
    if (ultima && puntoDeRecogida.current) {
      dispatch({ type: 'approach', meters: haversineKm(ultima, puntoDeRecogida.current) * 1000 });
    }
  }, [pickupLat, pickupLng]);

  /* --- cola sin conexión --------------------------------------------------- */
  useEffect(() => {
    const unwatchQueue = onQueueChange((pending) => {
      // Solo las etapas de carrera (03/12/2026), como Android: un mensaje a
      // la oficina sin enviar no es «una etapa guardada».
      const etapas = pending.filter((a) => esEtapaDeCarrera(a.path)).length;
      dispatch(etapas > 0 ? { type: 'queued', count: etapas } : { type: 'flush_queue' });
    });
    // Lo que el servidor rechazó al reenviarlo se le dice al conductor, en
    // vez de quedar solo en la consola.
    const unwatchRechazos = onQueueRejected(({ accion, motivo }) => {
      // Un mensaje a la oficina rechazado lo muestra `mensajes.ts` en la
      // conversación (03/12/2026): aquí salía además «No se registró «una
      // acción»» y se recuperaba la sesión sin motivo. Solo etapas de carrera.
      if (!esEtapaDeCarrera(accion.path)) return;
      if (accion.path.endsWith('/finish') && accion.path.includes(`/${finalizadaAqui.current?.id ?? '-'}/`)) {
        finalizadaAqui.current = null;
      }
      setAvisoImportante({
        titulo: `No se registró «${NOMBRE_DE_ETAPA[accion.path.split('/').pop() ?? ''] ?? 'una acción'}»`,
        texto: motivo,
      });
      void restore();
    });
    const unwatchConnection = watchConnection();
    return () => {
      unwatchQueue();
      unwatchRechazos();
      unwatchConnection();
    };
  }, []);

  /* --- la pantalla no se apaga mientras haya turno (Wake Lock API) -------- */

  const enTurno =
    session.phase === 'available' ||
    session.phase === 'paused' ||
    session.phase === 'busy' ||
    session.phase === 'ride' ||
    session.phase === 'offer' ||
    session.phase === 'summary';

  /*
   * Antes solo durante la carrera; ahora todo el turno, y es lo que sostiene
   * el mapa de la oficina.
   *
   * Una PWA no puede leer el GPS con la aplicación cerrada: la API de
   * geolocalización no existe dentro del service worker, así que sin página
   * viva no hay posición que mandar —ni con permiso «siempre», que en la web
   * no existe—. Y en segundo plano Android congela la pestaña a los pocos
   * minutos de taparla. Lo único que sí está en nuestra mano es que la
   * pantalla no se apague sola mientras el conductor tiene turno abierto.
   *
   * El navegador suelta el bloqueo él mismo cada vez que la página se
   * oculta, y NO lo devuelve al volver: de ahí que se vuelva a pedir en cada
   * `visibilitychange`. Sin eso, bloquear el teléfono una sola vez dejaba la
   * pantalla libre para apagarse el resto del turno, que es justo el caso
   * por el que la oficina dejaba de ver al taxi.
   */
  useEffect(() => {
    if (!enTurno) return;
    let sentinel: WakeLockSentinel | undefined;
    let cancelled = false;

    const pedir = () => {
      if (cancelled || sentinel !== undefined || document.visibilityState !== 'visible') return;
      void navigator.wakeLock
        ?.request('screen')
        .then((lock) => {
          if (cancelled) return void lock.release();
          sentinel = lock;
          // Soltado por el navegador al taparse la página: se olvida para
          // poder volver a pedirlo cuando el conductor vuelva.
          lock.addEventListener('release', () => {
            if (sentinel === lock) sentinel = undefined;
          });
        })
        .catch(() => undefined);
    };

    const alVolver = () => {
      if (document.visibilityState !== 'visible') return;
      pedir();
      /*
       * Volver a la vista es el momento en que la oficina lleva más tiempo
       * sin saber nada de este taxi: mientras la página estuvo tapada el
       * navegador pudo congelarla. La posición sale ya, sin esperar a que
       * venza la cadencia.
       */
      positionWatcher.current?.flush();
    };

    pedir();
    document.addEventListener('visibilitychange', alVolver);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', alVolver);
      void sentinel?.release();
    };
  }, [enTurno]);

  /*
   * Avisar a la oficina cuándo sale el conductor de la aplicación
   * (04/12/2026). Tapada, la PWA no puede leer el GPS (ver arriba), y el panel
   * mostraba «Sin señal de GPS» a quien solo había abierto WhatsApp; con este
   * aviso dice «App en segundo plano». Un `fetch` normal y no `keepalive`: al
   * taparse la página sigue viva unos segundos, y `keepalive` con encabezado
   * de sesión no sale en todos los navegadores.
   */
  useEffect(() => {
    if (!enTurno) return;
    const avisar = () => {
      void api.post('/v1/driver/pantalla', { visible: document.visibilityState === 'visible' }).catch(() => undefined);
    };
    avisar();
    document.addEventListener('visibilitychange', avisar);
    return () => document.removeEventListener('visibilitychange', avisar);
  }, [enTurno]);

  /* --- comandos ------------------------------------------------------------ */

  /*
   * Lo que se está enviando, para no mandar dos veces lo mismo: con señal
   * débil el conductor toca otra vez creyendo que no pasó nada.
   */
  const enCurso = useRef(new Set<string>());
  const [enviando, setEnviando] = useState(false);

  const mensajeDe = (error: unknown) =>
    error instanceof ApiError
      ? error.code === 'RIDE_ALREADY_TAKEN'
        ? 'Otro conductor la tomó primero.'
        : error.message
      : 'No se pudo completar la acción.';

  /** Etapas de una carrera suya: si no hay señal, se guardan y la pantalla avanza. */
  const command = useCallback(
    async (path: string, optimistic: () => void, body?: unknown) => {
      if (enCurso.current.has(path)) return;
      enCurso.current.add(path);
      setEnviando(true);
      // De qué carrera es la etapa, para que la recuperación no se adelante.
      const carrera = /^\/v1\/driver\/rides\/([^/]+)\//.exec(path)?.[1];
      if (carrera) etapasEnVuelo.current.set(carrera, (etapasEnVuelo.current.get(carrera) ?? 0) + 1);
      // La etapa salió, pero la carrera ya estaba cerrada (no «Finalizar», que lleva al resumen).
      let releer = false;
      try {
        const result = await send(path, body);
        // Salió detrás de la cola y el servidor la rechazó (03/12/2026): el
        // aviso y la recuperación ya los hizo `onQueueRejected`; la pantalla
        // no avanza.
        if (result.status === 'rejected') return;
        // Solo si el servidor ya la recibió: si quedó en la cola, la cola
        // misma frena la recuperación, y un rechazo posterior la devuelve.
        if (carrera && path.endsWith('/finish') && result.status === 'sent') {
          finalizadaAqui.current = { id: carrera, en: performance.now() };
        }
        optimistic();
        // Si el servidor contesta con la carrera ya terminada por la oficina, se
        // relee (la cancelada da error y la relee el `catch`). Si salió junto con la cola, la respuesta no
        // llega aquí: también se relee, para no quedarse en una carrera cerrada.
        const respuesta = result.status === 'sent' ? (result.data as { status?: string } | undefined) : null;
        releer =
          !path.endsWith('/finish') &&
          respuesta !== null &&
          (respuesta === undefined || ['COMPLETED', 'CANCELLED'].includes(respuesta.status ?? ''));
        if (result.status === 'queued') {
          setNotice('Guardado: se enviará al volver la señal.');
        }
      } catch (error) {
        setNotice(mensajeDe(error));
        void restore();
      } finally {
        if (carrera) {
          const quedan = (etapasEnVuelo.current.get(carrera) ?? 1) - 1;
          if (quedan > 0) etapasEnVuelo.current.set(carrera, quedan);
          else etapasEnVuelo.current.delete(carrera);
        }
        enCurso.current.delete(path);
        setEnviando(enCurso.current.size > 0);
      }
      /*
       * Se vuelve a leer la carrera (14/12/2026) solo si el servidor la
       * devolvió cerrada: la oficina la terminó o la canceló mientras esta
       * etapa iba en vuelo, y el aviso del servidor llegó cuando todavía no
       * se podía mirar. Así el teléfono no se queda en una carrera cerrada.
       */
      if (releer) void restore();
    },
    [restore],
  );

  /**
   * Aceptar una oferta y el turno: directo, sin la cola (17/11/2026). Un
   * «Aceptar» guardado sin señal llevaba al conductor a la pantalla de la
   * carrera sin que el servidor se la hubiera dado; un «Iniciar turno»
   * guardado lo dejaba creyéndose disponible sin recibir nada. Sin señal se
   * le dice, y lo intenta de nuevo.
   */
  const directo = useCallback(
    async (path: string, optimistic: () => void, body?: unknown, sinSenal = 'Sin señal: no se pudo enviar. Inténtalo de nuevo.') => {
      if (enCurso.current.has(path)) return;
      enCurso.current.add(path);
      setEnviando(true);
      try {
        await api.post(path, body);
        optimistic();
      } catch (error) {
        setNotice(error instanceof ApiError && error.isRetryable ? sinSenal : mensajeDe(error));
        if (!(error instanceof ApiError && error.isRetryable)) void restore();
      } finally {
        enCurso.current.delete(path);
        setEnviando(enCurso.current.size > 0);
      }
    },
    [restore],
  );

  const login = useCallback(
    async (code: string, pin: string): Promise<string | null> => {
      try {
        const response = await api.login<{ token: string; driver?: { code: string } }>('/v1/auth/driver', {
          code,
          pin,
          device: navigator.userAgent.slice(0, 100),
          install: installId(),
        });
        /*
         * El dueño de la cola se fija antes de guardar el token (03/12/2026):
         * al entrar se monta el socket y al conectar se vacía la cola. Con el
         * dueño todavía del conductor anterior, sus etapas guardadas salían
         * con el token del que entra. Una API vieja sin `driver` deja solo
         * las acciones sin dueño.
         */
        setQueueOwner(response.driver?.code);
        storeToken(response.token);
        dispatch({ type: 'login' });
        await restore();
        return null;
      } catch (error) {
        // Con el código correcto la API dice hasta cuándo: «código incorrecto»
        // lo mandaría a pedir otro a la oficina sin necesidad.
        if (error instanceof ApiError && error.code === 'DRIVER_SUSPENDED') {
          return error.message;
        }
        if (error instanceof ApiError && error.status === 429) {
          return 'Demasiados intentos. Espera unos minutos y vuelve a probar.';
        }
        /*
         * Sin red, tiempo agotado o el servidor reiniciándose (02/12/2026):
         * antes todo esto decía «Cédula o código incorrectos», y un despliegue
         * mandaba al conductor a pedir un código que no necesitaba.
         */
        if (error instanceof ApiError && error.isRetryable) {
          return 'El servidor no responde. Espera un momento y vuelve a intentar.';
        }
        // Solo el 401 habla de la cédula y el código, con el texto de la API.
        if (error instanceof ApiError && error.status === 401) {
          return error.message || 'Cédula o código incorrectos. Si no tienes tu código, pídelo en la oficina.';
        }
        return 'No se pudo entrar. Vuelve a intentar o llama a la oficina.';
      }
    },
    [restore],
  );

  /*
   * Cambiar de carro y cambiar de conductor (17/11/2026).
   *
   * Directo, sin la cola de sin conexión, como cancelar: hecho más tarde,
   * cuando vuelva la señal, podría caer sobre un turno que ya cambió. Sin
   * señal se le dice y lo intenta de nuevo.
   */
  const cambiarDeCarro = useCallback(
    async (plate: string): Promise<string | null> => {
      try {
        const turno = await api.post<{ plate: string }>('/v1/driver/shift/switch', { plate });
        try {
          window.localStorage.setItem('tax.driver.plate', turno.plate);
        } catch {
          // Sin almacenamiento la escribe la próxima vez.
        }
        setPlacaDelTurno(turno.plate);
        await restore();
        setNotice(`Listo: ahora vas en el ${turno.plate}.`);
        return null;
      } catch (error) {
        if (error instanceof ApiError && error.isOffline) return 'Sin señal: no se pudo cambiar de carro.';
        return error instanceof ApiError ? error.message : 'No se pudo cambiar de carro. Inténtalo de nuevo.';
      }
    },
    [restore],
  );

  const cambiarDeConductor = useCallback(async (): Promise<string | null> => {
    // Lo que el que sale dejó guardado se envía antes; si no se puede, no se
    // cierra la sesión: se perdería, o le llegaría al servidor con el token
    // del que entra.
    await flush();
    // Solo las etapas frenan el cambio (03/12/2026); los mensajes del que
    // sale se borran abajo con `clearQueueOf`, como en Android.
    if (etapasPendientes() > 0) {
      return 'Hay etapas guardadas sin enviar. Espera a tener señal y vuelve a intentarlo.';
    }
    try {
      await api.post('/v1/driver/logout');
    } catch (error) {
      if (error instanceof ApiError && error.isOffline) return 'Sin señal: no se pudo cerrar la sesión.';
      // Con la sesión ya revocada (por ejemplo, otro conductor entró en este
      // celular) no hay nada que cerrar: se sigue a la pantalla de acceso.
      if (!(error instanceof ApiError && error.status === 401)) {
        return error instanceof ApiError ? error.message : 'No se pudo cerrar la sesión. Inténtalo de nuevo.';
      }
    }
    /*
     * La suscripción de push del navegador se conserva: es la de este
     * celular, y la API ya la quitó de la cuenta del que sale. Cuando el que
     * entra abra su turno, se registra a su nombre.
     */
    olvidarCampana();
    storeToken(null);
    // El que entra registra su propia suscripción al abrir su turno.
    avisosRegistradosPara.current = null;
    if (conductor) clearQueueOf(conductor.code);
    setQueueOwner(undefined);
    setConductor(undefined);
    setPlacaDelTurno(undefined);
    // Lo del que sale no queda a la vista mientras entra el otro (13/12/2026).
    setDocumentos([]);
    setExcepciones([]);
    setTurnos(null);
    dispatch({ type: 'logged_out' });
    setNotice('Sesión cerrada. Ahora entra el otro conductor con su cédula y su código.');
    return null;
  }, [conductor]);

  const rideId = session.offer?.rideId;

  /*
   * Antes de entrar, el indicador habla de la red del teléfono; después, del
   * socket, que es lo que de verdad determina si llegarán las ofertas.
   */
  const enLinea = session.phase === 'login' ? redDelNavegador : session.online;

  const chrome = (children: ReactNode) => (
    <MotionConfig reducedMotion="user">
      <div className="relative mx-auto flex h-dvh max-w-md flex-col overflow-hidden bg-canvas">
        {/* Con una oferta en pantalla el aviso espera (03/12/2026): la oferta
            dura segundos y nada la tapa. Se muestra en cuanto la oferta se va. */}
        <AvisoImportante aviso={enOferta ? null : avisoImportante} onEntendido={() => setAvisoImportante(null)} />
        <TopStatus
          franja={
            session.phase === 'offer'
              ? // La de turno va en amarillo y negro (12/12/2026): sin franja naranja.
                session.offer?.turno
                ? undefined
                : BANDA_DE_ESTADO.NOTIFIED
              : session.phase === 'ride'
                ? BANDA_DE_ESTADO[session.rideStatus]
                : undefined
          }
          online={enLinea}
          queued={session.queued}
          notice={notice}
          onDismissNotice={() => setNotice(undefined)}
          offlineHint={
            session.phase === 'login' ? 'revisa los datos del celular para entrar' : undefined
          }
          right={
            <>
              {conSesion ? (
                <BotonDeMensajes sinLeer={mensajes.sinLeer} soloContador={enOferta} onAbrir={() => setVerMensajes(true)} />
              ) : null}
              {conSesion && session.phase !== 'off_shift' ? <BotonDeCampana /> : null}
              {enLinea ? (
                <Wifi className="size-3.5 text-on-ink-muted" />
              ) : (
                <WifiOff className="size-3.5 text-legend-warning" />
              )}
            </>
          }
        />
        {children}
      </div>
    </MotionConfig>
  );

  /*
   * El acceso es otro modo de la aplicación, no un paso del flujo de la
   * carrera: queda fuera del `AnimatePresence` que encadena las pantallas.
   * Mezclarlos hacía que la transición de salida del acceso no terminara
   * nunca y la aplicación se quedara en la pantalla de entrada con la sesión
   * ya abierta por debajo.
   */
  if (session.phase === 'login') {
    return chrome(<Acceso onSubmit={login} />);
  }

  return chrome(
    <>
      {mensajes.pendiente && !verMensajes && !enOferta ? (
        <FranjaDeMensaje mensaje={mensajes.pendiente} puedeResponder={mensajes.puedeEscribir} compacta={session.phase === 'ride' && window.innerHeight < 700} onAbrir={() => setVerMensajes(true)} />
      ) : null}
      {verMensajes && !enOferta ? (
        <div className="absolute inset-x-0 bottom-0 top-[calc(3rem+env(safe-area-inset-top))] z-40 flex flex-col">
          <Mensajes onVolver={() => setVerMensajes(false)} />
        </div>
      ) : null}
      {/*
        * Sin `AnimatePresence`: la pantalla saliente no aporta nada aquí —el
        * conductor mira la que llega— y encadenar salida y entrada deja la
        * puerta abierta a que un render a destiempo congele la transición y
        * el conductor se quede viendo la pantalla anterior con el estado ya
        * cambiado. La dirección de entrada basta para decir si la carrera
        * avanza o retrocede.
        */}
      {/* Con el turno abierto y esperando, la pantalla va sobre el amarillo de
          marca (HU-UI-01), también detrás de las esquinas del pie. */}
      <motion.div
          key={session.phase}
          variants={screenTransition(direction)}
          initial="hidden"
          animate="visible"
          className={cn(
            'flex min-h-0 flex-1 flex-col',
            (session.phase === 'available' || session.phase === 'paused') && 'bg-brand',
            session.phase === 'busy' && 'bg-estado-en-curso',
          )}
        >
            {session.phase === 'off_shift' || session.phase === 'available' || session.phase === 'paused' || session.phase === 'busy' ? (
              <Turno
                documentos={documentos}
                excepciones={excepciones}
                session={session}
                conductor={conductor}
                placaDelTurno={placaDelTurno}
                suspendidoHasta={suspendidoHasta}
                turnos={turnos}
                onTurnos={setTurnos}
                onSwitchVehicle={cambiarDeCarro}
                onChangeDriver={cambiarDeConductor}
                push={push}
                ubicacion={ubicacion}
                onReintentarUbicacion={() => positionWatcher.current?.reintentar()}
                onEnablePush={() => {
                  // Lo primero en el toque, sin esperas: iPhone lo exige (03/12/2026).
                  const permiso = pedirPermisoDeAvisos();
                  activarAvisos(permiso);
                }}
                onStartShift={(plate) => {
                  /*
                   * El permiso se pide aquí y no al abrir la aplicación:
                   * preguntarlo nada más entrar es la forma más rápida de
                   * que lo denieguen, y denegado no se puede volver a
                   * preguntar desde la web.
                   *
                   * Y se pide ANTES de abrir el turno en la API (03/12/2026):
                   * Safari en iPhone solo muestra la pregunta dentro del
                   * toque y sin una espera de red antes; después de la
                   * petición ya no preguntaba nada. La suscripción va luego.
                   */
                  const permiso = pedirPermisoDeAvisos();
                  // Si el turno no se abre, la pantalla igual refleja lo que contestó.
                  void permiso?.then(() => setPush((p) => (p === 'sin-permiso' ? pushSupport() : p)));
                  void directo('/v1/driver/shift/open', () => {
                    dispatch({ type: 'shift_opened' });
                    setPlacaDelTurno(plate);
                    // La recuperación que sigue no la vuelve a registrar.
                    if (conductor) avisosRegistradosPara.current = `${conductor.code}:nuevo`;
                    activarAvisos(permiso);
                  }, { plate });
                }}
                onEndShift={() =>
                  void directo('/v1/driver/shift/close', () => {
                    dispatch({ type: 'end_shift' });
                    setPlacaDelTurno(undefined);
                    // El próximo turno vuelve a registrar la suscripción.
                    avisosRegistradosPara.current = null;
                    // Fuera de turno no llegan ofertas: tampoco avisos. Ya no
                    // hay suscripción confirmada, solo el permiso.
                    void disablePush()
                      .catch(() => undefined)
                      .finally(() => setPush(pushSupport()));
                  })
                }
                onPause={() =>
                  void directo('/v1/driver/shift/pause', () => dispatch({ type: 'pause' }))
                }
                onBusy={() =>
                  void directo('/v1/driver/shift/ocupado', () => dispatch({ type: 'busy' }))
                }
                onResume={() =>
                  void directo('/v1/driver/shift/resume', () => dispatch({ type: 'resume' }))
                }
              />
            ) : null}

            {session.phase === 'offer' && session.offer ? (
              <Oferta
                offer={session.offer}
                onAccept={() => {
                  aceptando.current = rideId ?? null;
                  void directo(
                    `/v1/driver/rides/${rideId}/accept`,
                    () => {
                      /*
                       * Si mientras tanto la pantalla dejó la oferta (la
                       * retiraron, llegó otra cosa), `offer_accepted` pasaba
                       * a 'ride' sin carrera: pantalla en blanco (03/12/2026).
                       * La carrera es suya según el servidor: la recuperación
                       * la trae entera.
                       */
                      const actual = sesionViva.current;
                      if (actual.phase === 'offer' && actual.offer?.rideId === rideId) {
                        dispatch({ type: 'offer_accepted' });
                      }
                      // Con la carrera ya suya llegan el cliente y su teléfono.
                      void restore();
                    },
                    undefined,
                    'Sin señal: no sabemos si quedó aceptada. Toca Aceptar otra vez antes de que venza.',
                  ).finally(() => {
                    aceptando.current = null;
                    // Si no quedó suya porque otro la tomó primero, la oferta ya no sirve.
                    // Sin pisar el aviso de «Sin señal: no sabemos si quedó
                    // aceptada…» si la recuperación tampoco tiene red (03/12/2026).
                    const actual = sesionViva.current;
                    if (actual.phase === 'offer' && actual.offer?.rideId === rideId) void restore(undefined, true);
                  });
                }}
                onReject={() => {
                  if (rideId) ofertasRechazadas.add(rideId);
                  // Sin señal se rechaza igual en la pantalla: la oferta vence sola.
                  void directo(
                    `/v1/driver/rides/${rideId}/reject`,
                    () => dispatch({ type: 'offer_rejected' }),
                    undefined,
                    'Sin señal: no se pudo avisar el rechazo. La oferta vence sola.',
                  ).then(
                    () => {
                      if (sesionViva.current.phase === 'offer' && sesionViva.current.offer?.rideId === rideId) {
                        dispatch({ type: 'offer_rejected' });
                      }
                      // Otra oferta viva que llegó mientras esta estaba en
                      // pantalla se descartó: se trae ahora (03/12/2026).
                      // Sin red no pisa el aviso del rechazo sin enviar.
                      void restore(undefined, true);
                    },
                  );
                }}
                onExpire={() => {
                  // Con «Aceptar» en vuelo no se quita (03/12/2026): si el
                  // servidor la acepta, la pantalla tiene que seguir en ella;
                  // si no, el `finally` de aceptar recupera la sesión.
                  if (aceptando.current === rideId) return;
                  dispatch({ type: 'offer_expired' });
                  // Como al rechazar: puede haber otra oferta viva esperando.
                  void restore();
                }}
              />
            ) : null}

            {session.phase === 'ride' && session.offer ? (
              <Carrera
                offer={session.offer}
                status={session.rideStatus}
                metersToPickup={session.metersToPickup}
                minRideMinutes={session.minRideMinutes}
                radioLlegada={session.radioLlegada}
                enviando={enviando}
                onArrived={() =>
                  void command(
                    `/v1/driver/rides/${rideId}/arrived`,
                    () => dispatch({ type: 'arrived' }),
                    { at: positionWatcher.current?.last() },
                  )
                }
                onBoard={() =>
                  void command(
                    `/v1/driver/rides/${rideId}/board`,
                    () => dispatch({ type: 'passenger_on_board' }),
                    { at: positionWatcher.current?.last() },
                  )
                }
                onFinish={() =>
                  void command(
                    `/v1/driver/rides/${rideId}/finish`,
                    () => dispatch({ type: 'finish' }),
                    { at: positionWatcher.current?.last() },
                  )
                }
                onCancel={async (motivo, detalle) => {
                  /*
                   * Directo, sin la cola de sin conexión: cancelar más tarde,
                   * cuando vuelva la señal, podría caer sobre una carrera que
                   * ya cambió. Sin señal se le dice, y que llame a la oficina.
                   *
                   * Pero nunca delante de las etapas de esta carrera que
                   * siguen en la cola (03/12/2026), igual que Android: si
                   * «Llegué» quedó guardado sin señal y cancelar se adelantaba,
                   * la API veía la carrera sin llegada y rechazaba «el cliente
                   * no aparece»; el «Llegué» que salía después chocaba con una
                   * carrera ya cancelada.
                   */
                  /*
                   * Tampoco delante de una etapa de esta carrera que sigue en
                   * vuelo (03/12/2026): un «Llegué» enviado directo no está en
                   * la cola mientras espera la respuesta, y `flush` no lo
                   * esperaba. Se espera a que termine (el envío directo se
                   * corta a los 12 s); si falló por señal, quedó en la cola
                   * y la sale con `flush`. En Android las etapas siempre van
                   * por la cola, que ya se espera.
                   */
                  const enVuelo = () => (rideId ? (etapasEnVuelo.current.get(rideId) ?? 0) : 0) > 0;
                  const enVueloHasta = Date.now() + 15_000;
                  while (enVuelo() && Date.now() < enVueloHasta) {
                    await new Promise((listo) => window.setTimeout(listo, 200));
                  }
                  if (enVuelo()) {
                    return 'Todavía se está enviando una etapa de esta carrera. Espera unos segundos y vuelve a intentarlo.';
                  }
                  await flush();
                  if (hayPendientesDe(`/v1/driver/rides/${rideId}/`)) {
                    return 'Hay etapas de esta carrera guardadas sin enviar. Espera a tener señal y vuelve a intentarlo.';
                  }
                  try {
                    const cancelada = await api.post<{ sancion?: { minutos: number; hasta: string } | null }>(
                      `/v1/driver/rides/${rideId}/cancel`,
                      { motivo, detalle, at: positionWatcher.current?.last() },
                    );
                    const code = session.offer?.code;
                    if (cancelada?.sancion) {
                      /*
                       * Sancionado (03/12/2026): el turno sigue abierto, en
                       * pausa. Al cumplirse la sanción el servidor lo vuelve a
                       * poner disponible solo; aquí se espera y se pregunta.
                       */
                      const hasta = new Date(cancelada.sancion.hasta).getTime();
                      setSuspendidoHasta(hasta);
                      dispatch({ type: 'back_to_available' });
                      dispatch({ type: 'pause' });
                      setAvisoImportante({
                        titulo: 'Estás suspendido',
                        texto: `Quedaste suspendido ${cancelada.sancion.minutos} minutos por cancelar la carrera ${code ?? ''} que ya habías aceptado. A las ${horaCorta(hasta)} vuelves a recibir carreras solo.`,
                      });
                      void restore();
                      return null;
                    }
                    dispatch({ type: 'back_to_available' });
                    setNotice(
                      motivo === 'cliente_no_aparece'
                        ? `Cancelaste la carrera ${code ?? ''}. La oficina ya tiene el motivo.`
                        : `Soltaste la carrera ${code ?? ''}. Al cliente ya le estamos buscando otro taxi.`,
                    );
                    return null;
                  } catch (error) {
                    if (error instanceof ApiError && error.isOffline) {
                      return 'Sin señal: no se pudo cancelar. Si es urgente, llama a la oficina.';
                    }
                    void restore();
                    return error instanceof ApiError ? error.message : 'No se pudo cancelar. Inténtalo de nuevo.';
                  }
                }}
              />
            ) : null}

            {session.phase === 'summary' ? (
              <Resumen
                offer={session.offer}
                session={session}
                onContinue={() => dispatch({ type: 'back_to_available' })}
              />
            ) : null}
        </motion.div>
    </>,
  );
}
