import { useCallback, useEffect, useRef, useState } from 'react';
import { etapaViva, haversineKm, type Point, type ViajeDelCliente } from '@tax/shared';
import { guardar, leer } from '../api/almacen';
import { ErrorDeRed, pedir } from '../api/red';

/* --------------------------------------------------------- pantallas */

export type Pantalla =
  | { p: 'inicio' }
  | { p: 'escribir'; para: 'recogida' | 'lugar' }
  | { p: 'confirmar' }
  | { p: 'taxi'; id: string }
  | { p: 'menu' }
  | { p: 'viajes' }
  | { p: 'viaje'; id: string }
  | { p: 'lugares' }
  | { p: 'lugar'; nombre: string };

interface Entrada {
  pantalla: Pantalla;
  n: number;
}

/** Las pantallas van en el historial: así el botón «atrás» del celular vuelve en vez de cerrar la aplicación. */
export function usePantallas() {
  const [actual, setActual] = useState<Entrada>(() => {
    const entrada: Entrada = { pantalla: { p: 'inicio' }, n: (window.history.state as Entrada | null)?.n ?? 0 };
    window.history.replaceState(entrada, '');
    return entrada;
  });
  useEffect(() => {
    const alCambiar = (e: PopStateEvent) => setActual((e.state as Entrada | null) ?? { pantalla: { p: 'inicio' }, n: 0 });
    window.addEventListener('popstate', alCambiar);
    return () => window.removeEventListener('popstate', alCambiar);
  }, []);
  const ir = useCallback((pantalla: Pantalla) => {
    const entrada = { pantalla, n: ((window.history.state as Entrada | null)?.n ?? 0) + 1 };
    window.history.pushState(entrada, '');
    setActual(entrada);
  }, []);
  // Sin recibir nada (24/12/2026): va tal cual a los botones, y con el evento del
  // toque como número de pasos el navegador recargaba la página y se perdía lo escrito.
  const volver = useCallback(() => window.history.back(), []);
  const alInicio = useCallback(() => {
    const n = (window.history.state as Entrada | null)?.n ?? 0;
    if (n > 0) window.history.go(-n);
    setActual({ pantalla: { p: 'inicio' }, n: 0 });
  }, []);
  return { pantalla: actual.pantalla, ir, volver, alInicio };
}

/* ------------------------------------------------------------ viajes */

const CADA_MS = 5000;
/** Mientras se busca el taxi (24/12/2026): «su taxi va en camino» tardaba hasta cinco segundos en salir. */
const BUSCANDO_MS = 2000;

/** Los viajes abiertos y los recién cerrados. Con un taxi pedido, pregunta cada cinco segundos; cada dos mientras se busca. */
export function useViajes(activo: boolean, alVencer: () => void) {
  const [viajes, setViajes] = useState<ViajeDelCliente[] | null>(null);
  const [sinRed, setSinRed] = useState(false);
  /** Al cerrar la aplicación quedó un taxi pedido: mientras no se sepa de él, no se ofrece pedir otro. */
  const [habiaTaxi] = useState(() => leer('con-taxi', false));
  const turno = useRef(0);
  const enCamino = useRef(0);
  const vencer = useRef(alVencer);
  vencer.current = alVencer;

  const poner = useCallback((nuevos: ViajeDelCliente[] | null) => {
    // Lo que venga en camino de antes ya es viejo.
    turno.current += 1;
    setViajes(nuevos);
    setSinRed(false);
  }, []);

  /** Devuelve los viajes, o nulo si no se supo o ya había algo más nuevo. */
  const actualizar = useCallback(async (): Promise<ViajeDelCliente[] | null> => {
    const mio = ++turno.current;
    enCamino.current += 1;
    try {
      const r = await pedir<{ viajes: ViajeDelCliente[] }>('/v1/cliente/viajes?vivos=1');
      if (mio !== turno.current) return null;
      setViajes(r.viajes);
      setSinRed(false);
      return r.viajes;
    } catch (e) {
      if (mio !== turno.current) return null;
      if (e instanceof ErrorDeRed && e.status === 401) vencer.current();
      else setSinRed(true);
      return null;
    } finally {
      enCamino.current -= 1;
    }
  }, []);
  useEffect(() => {
    if (viajes) guardar('con-taxi', viajes.some((v) => etapaViva(v.etapa)));
  }, [viajes]);

  const vigilar = activo && (sinRed || viajes === null || viajes.some((v) => etapaViva(v.etapa)));
  useEffect(() => {
    if (!activo) return;
    void actualizar();
    const alVolver = () => {
      if (document.visibilityState === 'visible') void actualizar();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => document.removeEventListener('visibilitychange', alVolver);
  }, [activo, actualizar]);
  const cada = !sinRed && viajes?.some((v) => v.etapa === 'buscando') ? BUSCANDO_MS : CADA_MS;
  useEffect(() => {
    if (!vigilar) return;
    const reloj = window.setInterval(() => {
      // Con la señal lenta, la siguiente pregunta espera a la anterior (24/12/2026):
      // si no, cada una dejaba vieja la respuesta que venía y la pantalla se congelaba.
      if (document.visibilityState === 'visible' && enCamino.current === 0) void actualizar();
    }, cada);
    return () => window.clearInterval(reloj);
  }, [vigilar, cada, actualizar]);

  return { viajes, sinRed, poner, actualizar, averiguando: habiaTaxi && viajes === null };
}

/* ------------------------------------------------- dónde lo recogemos */

export interface Recogida {
  direccion: string;
  barrio: string | null;
  punto: Point;
  /** El municipio, si hasta allá no llega el servicio. */
  fuera: string | null;
  /** Se está averiguando cómo se llama ese punto. */
  cargando?: boolean;
  /** Lo escogió por su nombre: correr el pin unos metros no se lo cambia. */
  conNombre?: Point;
  /** Escribió la dirección y solo se sabe por dónde queda: al correr el mapa se conserva lo que escribió. */
  escrita?: Point;
  /** Solo se sabe el barrio: falta mover el mapa. */
  aproximado?: boolean;
  indicacion?: string;
}

const CORRER_SIN_PERDER_EL_NOMBRE_KM = 0.08;
/** Más lejos que esto de donde se calculó, ya está marcando otro sitio. */
const CORRER_SIN_PERDER_LO_ESCRITO_KM = 2;
/** Peor que esto (la «ubicación aproximada» de Android), el punto no sirve hasta que lo corrija. */
const GPS_INUTIL_M = 200;

/** El punto que se escoge en el mapa y su dirección. Se usa para pedir y para guardar un lugar. */
export function useRecogida() {
  const [valor, setValor] = useState<Recogida | null>(null);
  const actual = useRef(valor);
  actual.current = valor;
  const turno = useRef(0);
  const reloj = useRef(0);
  const [gps, setGps] = useState<'nada' | 'buscando' | 'negado' | 'impreciso'>('nada');

  const poner = useCallback((r: Recogida | null) => {
    turno.current += 1;
    window.clearTimeout(reloj.current);
    setGps('nada');
    setValor(r);
  }, []);

  const mover = useCallback((punto: Point, esperar = 700, aproximado = false) => {
    const antes = actual.current;
    if (antes?.conNombre && haversineKm(antes.conNombre, punto) < CORRER_SIN_PERDER_EL_NOMBRE_KM) {
      setValor({ ...antes, punto });
      return;
    }
    // Es otro sitio: la indicación del anterior («portón verde») no se le pega (27/12/2026).
    // El conductor necesita la dirección que escribió la persona, no la que se
    // calcula para el punto (27/12/2026).
    const escrita = antes?.escrita && haversineKm(antes.escrita, punto) < CORRER_SIN_PERDER_LO_ESCRITO_KM ? { direccion: antes.direccion, escrita: antes.escrita } : null;
    const mio = ++turno.current;
    window.clearTimeout(reloj.current);
    setValor({ direccion: '', ...escrita, barrio: null, punto, fuera: null, cargando: true });
    // Se espera a que deje quieto el mapa: cada consulta cuesta.
    reloj.current = window.setTimeout(() => {
      void pedir<{ direccion: string | null; barrio: string | null; fuera: string | null }>('/v1/cliente/direccion', { body: { punto } })
        .catch(() => ({ direccion: null, barrio: null, fuera: null }))
        .then((r) => {
          if (mio !== turno.current) return;
          setValor({
            direccion: r.direccion ?? (r.barrio ? `Punto en el mapa, barrio ${r.barrio}` : 'Punto marcado en el mapa'),
            barrio: r.barrio,
            fuera: r.fuera,
            punto,
            aproximado,
            ...escrita,
          });
        });
    }, esperar);
  }, []);

  const ubicarme = useCallback(() => {
    if (!('geolocation' in navigator)) return setGps('negado');
    setGps('buscando');
    const mio = turno.current;
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        // Mientras llegaba, la persona escogió otra cosa: manda ella.
        if (mio !== turno.current) return setGps('nada');
        setGps(coords.accuracy > 100 ? 'impreciso' : 'nada');
        if (actual.current) actual.current = { ...actual.current, conNombre: undefined, escrita: undefined };
        mover({ lat: coords.latitude, lng: coords.longitude }, 0, coords.accuracy > GPS_INUTIL_M);
      },
      () => setGps('negado'),
      { enableHighAccuracy: true, timeout: 12_000, maximumAge: 20_000 },
    );
  }, [mover]);

  /** Movió el mapa con la mano: lo que se dijo del GPS ya no aplica. */
  const moverMapa = useCallback(
    (punto: Point) => {
      setGps((antes) => (antes === 'buscando' ? antes : 'nada'));
      mover(punto);
    },
    [mover],
  );

  return { valor, poner, mover: moverMapa, ubicarme, gps };
}
export type EstadoDeRecogida = ReturnType<typeof useRecogida>;

/* ------------------------------------------------------ mis lugares */

/** Casa, Trabajo y los demás: viven solo en este celular. */
export interface Lugar {
  nombre: string;
  direccion: string;
  barrio: string | null;
  punto: Point;
  indicacion?: string;
}

export function useLugares() {
  const [lugares, setLugares] = useState<Lugar[]>(() => leer('lugares', []));
  const [recientes, setRecientes] = useState<Lugar[]>(() => leer('recientes', []));
  useEffect(() => guardar('lugares', lugares), [lugares]);
  useEffect(() => guardar('recientes', recientes), [recientes]);
  return {
    lugares,
    recientes,
    guardarLugar: (l: Lugar) => setLugares((antes) => [...antes.filter((x) => x.nombre !== l.nombre), l]),
    quitarLugar: (nombre: string) => setLugares((antes) => antes.filter((x) => x.nombre !== nombre)),
    recordar: (l: Lugar) => setRecientes((antes) => [l, ...antes.filter((x) => haversineKm(x.punto, l.punto) > 0.03)].slice(0, 5)),
    olvidarTodo: () => {
      setLugares([]);
      setRecientes([]);
    },
  };
}
export type Lugares = ReturnType<typeof useLugares>;

export const deLugar = (l: Lugar): Recogida => ({
  direccion: l.direccion,
  barrio: l.barrio,
  punto: l.punto,
  fuera: null,
  conNombre: l.punto,
  indicacion: l.indicacion,
});
