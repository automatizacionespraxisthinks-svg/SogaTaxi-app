import { api } from './client';

/**
 * Reporte de posición (§6, §9.2).
 *
 * Solo con turno abierto, y a la cadencia que manda la API en `/me`
 * (`POSITION_REPORT_*`, dos segundos por defecto). Esa cadencia es la del
 * mapa de la oficina: cada envío se reparte por el socket en cuanto llega,
 * así que el taxi se mueve en el panel al ritmo que se mande. Aquí no hay
 * número propio, para que cambiarlo en el servidor no deje a la PWA mandando
 * a otro ritmo ni obligue a recompilarla.
 *
 * Lo que se decide aquí es cada cuánto se ENVÍA, que es lo que gasta batería
 * y datos del conductor. Cada cuánto se guarda en la base lo decide el
 * servidor, y no es lo mismo: el panel puede ir a dos segundos sin que el
 * histórico del recorrido crezca por ello.
 */

export interface PositionIntervals {
  /** Segundos entre envíos con una carrera en curso. */
  ride: number;
  /** Segundos entre envíos en espera o en pausa. */
  idle: number;
}

/**
 * Último recurso, para una API que no mande `rules.positionSeconds`. No es
 * «la regla»: la regla vive en el entorno de la API. Esto solo evita que la
 * PWA se quede sin mandar nada si no la recibe.
 */
export const CADENCIA_POR_DEFECTO: PositionIntervals = { ride: 2, idle: 2 };

export interface PositionWatcher {
  stop: () => void;
  setRideId: (rideId: string | undefined) => void;
  /**
   * Manda la última posición ya, sin esperar la cadencia. Se usa al volver a
   * la aplicación: la oficina lleva un rato sin saber nada de ese taxi.
   */
  flush: () => void;
  /** Última posición conocida, para adjuntarla a los comandos de la carrera. */
  last: () => { lat: number; lng: number } | undefined;
  /**
   * Vuelve a pedirle la ubicación al teléfono (02/12/2026): el conductor dice
   * que ya la activó en Ajustes, y el vigilante que falló por falta de
   * permiso no se entera solo.
   */
  reintentar: () => void;
}

/**
 * Cómo está la ubicación del conductor (02/12/2026). Antes solo salía un
 * mensaje que se iba, y la pantalla seguía diciendo «Esperando carrera»
 * aunque sin ubicación no le llegara ninguna.
 *
 *  - `negada`: el teléfono no deja leerla; hay que ir a Ajustes.
 *  - `sin_senal`: hay permiso, pero no llega ninguna lectura.
 */
export type EstadoDeUbicacion = 'ok' | 'negada' | 'sin_senal';

/** Cuánto sin una sola lectura, con la pantalla a la vista, es «sin señal». */
// Un minuto, como en Android (03/12/2026): con 30 s avisaba por un túnel.
const SIN_SENAL_MS = 60_000;

/** Punto de respaldo SOLO en desarrollo, cuando el navegador niega el GPS. */
const DEV_FALLBACK = { lat: 5.7148, lng: -72.9279 };

export function watchPosition(options: {
  onError?: (message: string) => void;
  /** Cada cambio de estado de la ubicación, una vez por cambio. */
  onEstado?: (estado: EstadoDeUbicacion) => void;
  /** Cada lectura del GPS, también las que no toca enviar. */
  onPosition?: (point: { lat: number; lng: number }) => void;
  /**
   * La cadencia que dijo la API. Es una función y no un número porque se lee
   * en cada envío: el vigilante se crea al abrir el turno y vive hasta
   * cerrarlo, así que una reconexión que traiga otra cadencia manda desde el
   * envío siguiente sin tener que recrearlo.
   */
  intervals: () => PositionIntervals;
}): PositionWatcher {
  let rideId: string | undefined;
  let lastPoint: { lat: number; lng: number } | undefined;
  let lastAccuracy: number | undefined;
  /** Cuándo se tomó `lastPoint`: al volver al frente solo se reenvía si es reciente. */
  let lastPointAt = 0;
  let lastSentAt = 0;
  let watchId: number | undefined;
  let fallbackTimer: number | undefined;
  /** Cuándo llegó la última lectura del GPS, y si hay una consulta en vuelo. */
  let lastReadingAt = 0;
  let consultando = false;
  let latido: number | undefined;
  let iniciadoEn = Date.now();
  let estado: EstadoDeUbicacion = 'ok';

  const pasarA = (nuevo: EstadoDeUbicacion) => {
    if (nuevo === estado) return;
    estado = nuevo;
    options.onEstado?.(nuevo);
  };

  const intervalMs = () =>
    (rideId ? options.intervals().ride : options.intervals().idle) * 1000;

  /** Velocidad (m/s) y rumbo del GPS (15/12/2026): orientan el carro del mapa. Nulos o NaN si no los da. */
  const midio = (valor: number | null | undefined, tope: number) =>
    typeof valor === 'number' && valor >= 0 && valor <= tope ? valor : undefined;

  const enviar = (point: { lat: number; lng: number }, accuracyMeters?: number, gps?: GeolocationCoordinates) => {
    lastSentAt = Date.now();

    void api
      .post('/v1/driver/position', {
        point,
        // El servidor rechaza más de 5000 m; recortado, como en Android: sin
        // el tope, un teléfono ubicado solo por antenas no enviaba ninguna.
        accuracyMeters: accuracyMeters ? Math.min(5000, Math.round(accuracyMeters)) : undefined,
        speedMps: midio(gps?.speed, 100),
        headingDegrees: midio(gps?.heading, 360),
        rideId,
      })
      .catch(() => {
        // Una posición perdida no se reintenta: la siguiente llega en
        // segundos y vale más que la vieja. Encolarlas llenaría la cola de
        // datos ya caducados.
      });
  };

  /** `real`: salió del GPS. El punto fijo de desarrollo no cuenta como señal. */
  const report = (lat: number, lng: number, accuracyMeters?: number, real = true, gps?: GeolocationCoordinates) => {
    // Se recuerda siempre, aunque toque no enviarla todavía: los comandos de
    // la carrera la necesitan para registrar dónde estaba el conductor.
    lastPoint = { lat, lng };
    lastPointAt = Date.now();
    lastAccuracy = accuracyMeters;
    if (real) {
      lastReadingAt = Date.now();
      pasarA('ok');
    }
    options.onPosition?.(lastPoint);

    if (Date.now() - lastSentAt < intervalMs()) return;
    enviar(lastPoint, accuracyMeters, gps);
  };

  const vigilar = () =>
    navigator.geolocation.watchPosition(
      (position) =>
        report(position.coords.latitude, position.coords.longitude, position.coords.accuracy, true, position.coords),
      (error) => {
        // Sin permiso o sin GPS, la última lectura deja de valer (02/12/2026):
        // antes se seguía adjuntando a «Llegué» y reenviando al volver a la
        // pantalla como si fuera de ahora. Un tiempo agotado no la borra: con
        // el taxi quieto pasa sin que el GPS esté fallando.
        if (error.code !== error.TIMEOUT) lastPoint = undefined;
        // Ya no es un mensaje que se va: la pantalla del turno lo dice
        // mientras dure, con lo que hay que hacer.
        if (error.code === error.PERMISSION_DENIED) pasarA('negada');
        else if (error.code === error.POSITION_UNAVAILABLE) pasarA('sin_senal');

        // En desarrollo se reporta un punto fijo para poder probar el
        // despacho sin GPS. En producción no: una posición inventada haría
        // que el despacho ofreciera carreras a quien no está ahí.
        if (import.meta.env.DEV && fallbackTimer === undefined) {
          fallbackTimer = window.setInterval(
            () => report(DEV_FALLBACK.lat, DEV_FALLBACK.lng, undefined, false),
            5_000,
          );
          report(DEV_FALLBACK.lat, DEV_FALLBACK.lng, undefined, false);
        }
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 15_000 },
    );

  if ('geolocation' in navigator) {
    watchId = vigilar();
    /*
     * Con el taxi quieto el navegador puede pasar minutos sin entregar una
     * lectura —solo avisa cuando la posición cambia—, y entonces no se
     * enviaba nada (02/12/2026). El conductor parqueado, con la aplicación
     * abierta, se iba quedando con la ubicación vieja, y a los veinte minutos
     * se le cerraba el turno. Si pasan diez segundos sin lectura y la
     * pantalla está a la vista, se le pide una al GPS: es una lectura de
     * verdad, no la anterior repetida.
     */
    latido = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      // Medio minuto sin una sola lectura, con la pantalla a la vista y el
      // permiso dado: se le dice al conductor. Se quita con la primera que llegue.
      if (estado === 'ok' && Date.now() - Math.max(lastReadingAt, iniciadoEn) > SIN_SENAL_MS) {
        pasarA('sin_senal');
      }
      if (consultando) return;
      if (Date.now() - lastReadingAt < 10_000) return;
      consultando = true;
      navigator.geolocation.getCurrentPosition(
        (position) => {
          consultando = false;
          report(position.coords.latitude, position.coords.longitude, position.coords.accuracy, true, position.coords);
        },
        () => {
          // Los errores ya los cuenta el vigilante de arriba.
          consultando = false;
        },
        { enableHighAccuracy: true, maximumAge: 5_000, timeout: 10_000 },
      );
    }, 5_000);
  } else {
    options.onError?.('Este dispositivo no tiene ubicación.');
  }

  return {
    stop: () => {
      if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
      if (fallbackTimer !== undefined) window.clearInterval(fallbackTimer);
      if (latido !== undefined) window.clearInterval(latido);
    },
    setRideId: (next) => {
      rideId = next;
      // Al entrar en carrera puede cambiar la cadencia: se fuerza el próximo
      // envío para no arrastrar la espera de la anterior.
      lastSentAt = 0;
    },
    flush: () => {
      /*
       * Solo si la lectura es de hace menos de 15 s (03/12/2026). Al volver
       * de minutos con la pantalla tapada, la última lectura es de donde
       * estaba entonces: reenviarla ponía el taxi en el mapa donde ya no
       * está, y el despacho le ofrecía carreras con esa posición vieja.
       */
      if (lastPoint && Date.now() - lastPointAt < 15_000) enviar(lastPoint, lastAccuracy);
      // Sin lectura reciente: que salga sola la primera nueva que llegue.
      else lastSentAt = 0;
    },
    last: () => lastPoint,
    reintentar: () => {
      if (!('geolocation' in navigator)) return;
      if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
      // El plazo de «sin señal» vuelve a contar desde ahora.
      iniciadoEn = Date.now();
      consultando = false;
      watchId = vigilar();
    },
  };
}
