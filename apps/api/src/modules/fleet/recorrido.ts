import { haversineKm } from '@tax/shared';

/**
 * Las cuentas del rastreo (02/12/2026): de las lecturas del GPS de un turno
 * o de una carrera, lo que la oficina necesita ver —por dónde pasó, cuánto
 * recorrió, dónde se quedó quieto y cuándo dejó de reportar—.
 *
 * Aquí no hay base ni reloj: solo funciones sobre listas, para poder
 * probarlas con un turno armado a propósito. Tres reglas las atraviesan:
 *
 *  - Una lectura imprecisa o un salto imposible no es recorrido: se descarta.
 *  - Un rato sin lecturas es un HUECO y se devuelve como hueco. Nunca se une
 *    con una recta ni suma kilómetros: nadie sabe por dónde anduvo.
 *  - Un taxi quieto no recorre nada, aunque el GPS baile unos metros.
 */

export interface Lectura {
  lat: number;
  lng: number;
  /** Milisegundos desde 1970. */
  t: number;
  /** Metros de precisión que dijo el teléfono; nulo si no lo dijo. */
  precision: number | null;
  rideId: string | null;
}

export interface Intervalo {
  desde: number;
  hasta: number;
}

/** Peor que esto, la lectura no sirve para dibujar ni para medir. */
export const PRECISION_MAXIMA_M = 100;
/** Más rápido que esto entre dos lecturas es un salto del GPS, no un taxi. */
export const VELOCIDAD_MAXIMA_KMH = 150;
/** Sin lecturas por más de esto, hay un hueco (quieto se guarda cada 10 s en carrera y cada 30 s fuera; andando, cada 20 m). */
export const HUECO_EN_CARRERA_MS = 90_000;
export const HUECO_LIBRE_MS = 180_000;
/** Menos que esto desde el último punto firme es el GPS bailando, no movimiento. */
export const MOVIMIENTO_MINIMO_M = 25;
/** Quieto en este radio por este tiempo, y libre: una parada larga. */
export const RADIO_DE_PARADA_M = 80;
export const PARADA_LARGA_MS = 10 * 60_000;

const metros = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => haversineKm(a, b) * 1000;

/**
 * ¿Se guarda esta lectura en el histórico? (02/12/2026)
 *
 * El teléfono manda una cada dos segundos y guardarlas todas llenaría la base
 * con taxis parados. Guardar solo por tiempo (cada 10 o 30 s) dejaba puntos a
 * 250 metros uno del otro y la línea del rastreo cortaba las manzanas. Ahora
 * se guarda por las dos cosas: cuando el taxi se alejó `cadaMetros` del último
 * punto guardado —así la línea dobla en la esquina— o cuando pasó `cadaSegundos`
 * sin guardar nada, que es lo que dice «sigue con señal» de un taxi quieto.
 *
 * Una lectura imprecisa no cuenta como movimiento: tiene que haberse alejado
 * más que su propio margen de error, o un GPS bailando bajo techo guardaría
 * un punto cada dos segundos.
 */
export function tocaGuardar(o: {
  ahora: number;
  punto: { lat: number; lng: number };
  precision?: number | null;
  ultima: { t: number; lat: number; lng: number } | null;
  cadaSegundos: number;
  /** Cero apaga el guardado por distancia. */
  cadaMetros: number;
}): boolean {
  if (!o.ultima) return true;
  if (o.ahora - o.ultima.t >= o.cadaSegundos * 1000) return true;
  if (o.cadaMetros <= 0) return false;
  if (o.precision != null && o.precision > PRECISION_MAXIMA_M) return false;
  return metros(o.ultima, o.punto) >= Math.max(o.cadaMetros, o.precision ?? 0);
}

/** Quita las lecturas imprecisas y los saltos imposibles. Devuelve también cuántas quitó. */
export function limpiar(lecturas: Lectura[]): { buenas: Lectura[]; descartadas: number } {
  const buenas: Lectura[] = [];
  let descartadas = 0;
  for (const lectura of [...lecturas].sort((a, b) => a.t - b.t)) {
    if (lectura.precision !== null && lectura.precision > PRECISION_MAXIMA_M) {
      descartadas += 1;
      continue;
    }
    const anterior = buenas.at(-1);
    if (anterior) {
      const segundos = (lectura.t - anterior.t) / 1000;
      if (segundos <= 0) {
        descartadas += 1;
        continue;
      }
      const kmh = (haversineKm(anterior, lectura) / segundos) * 3600;
      // Solo entre lecturas cercanas en el tiempo: tras un hueco largo, un
      // punto lejano es donde de verdad apareció.
      if (kmh > VELOCIDAD_MAXIMA_KMH && segundos < 300) {
        descartadas += 1;
        continue;
      }
    }
    buenas.push(lectura);
  }
  return { buenas, descartadas };
}

/** Los ratos sin lecturas, entre lecturas ya limpias y dentro de `[desde, hasta]`. */
export function huecosDe(buenas: Lectura[], desde: number, hasta: number): Intervalo[] {
  const huecos: Intervalo[] = [];
  let anterior: { t: number; enCarrera: boolean } = { t: desde, enCarrera: false };
  const cerrar = (t: number, enCarrera: boolean) => {
    const tope = anterior.enCarrera || enCarrera ? HUECO_EN_CARRERA_MS : HUECO_LIBRE_MS;
    if (t - anterior.t > tope) huecos.push({ desde: anterior.t, hasta: t });
  };
  for (const lectura of buenas) {
    if (lectura.t < desde || lectura.t > hasta) continue;
    cerrar(lectura.t, lectura.rideId !== null);
    anterior = { t: lectura.t, enCarrera: lectura.rideId !== null };
  }
  cerrar(hasta, false);
  return huecos;
}

const dentro = (t: number, intervalos: Intervalo[]) => intervalos.some((i) => t >= i.desde && t <= i.hasta);

/**
 * Kilómetros recorridos, sin contar los huecos ni el baile del GPS. `conPasajero`
 * son los que caen en los ratos en que llevaba a alguien.
 */
export function kilometros(
  buenas: Lectura[],
  huecos: Intervalo[],
  conPasajeroEn: Intervalo[] = [],
): { total: number; conPasajero: number } {
  let total = 0;
  let conPasajero = 0;
  let firme: Lectura | undefined;
  for (const lectura of buenas) {
    if (!firme) {
      firme = lectura;
      continue;
    }
    // Entre los dos hubo un hueco: se empieza de nuevo desde aquí.
    if (huecos.some((h) => h.desde >= firme!.t && h.hasta <= lectura.t)) {
      firme = lectura;
      continue;
    }
    const m = metros(firme, lectura);
    // Un salto menor que el error del propio GPS no es camino andado: es baile.
    if (m < Math.max(MOVIMIENTO_MINIMO_M, lectura.precision ?? 0)) continue;
    total += m;
    if (dentro((firme.t + lectura.t) / 2, conPasajeroEn)) conPasajero += m;
    firme = lectura;
  }
  return { total: total / 1000, conPasajero: conPasajero / 1000 };
}

export interface Parada extends Intervalo {
  lat: number;
  lng: number;
}

/**
 * Paradas largas: quieto en un mismo sitio, en los ratos en que estaba libre
 * (`ocupadoEn` son las carreras y las pausas, que ya se explican solas). Un
 * hueco corta la parada: sin lecturas no se sabe si siguió ahí.
 */
export function paradasLargas(buenas: Lectura[], huecos: Intervalo[], ocupadoEn: Intervalo[]): Parada[] {
  const paradas: Parada[] = [];
  let ancla: Lectura | undefined;
  let ultima: Lectura | undefined;
  const cerrar = () => {
    if (ancla && ultima && ultima.t - ancla.t >= PARADA_LARGA_MS) {
      paradas.push({ desde: ancla.t, hasta: ultima.t, lat: ancla.lat, lng: ancla.lng });
    }
    ancla = undefined;
    ultima = undefined;
  };
  for (const lectura of buenas) {
    if (dentro(lectura.t, ocupadoEn)) {
      cerrar();
      continue;
    }
    if (ancla && ultima) {
      const huboHueco = huecos.some((h) => h.desde >= ultima!.t && h.hasta <= lectura.t);
      if (huboHueco || metros(ancla, lectura) > RADIO_DE_PARADA_M) cerrar();
    }
    if (!ancla) ancla = lectura;
    ultima = lectura;
  }
  cerrar();
  return paradas;
}

/** `ocupado` (15/12/2026): con un pasajero que consiguió por su cuenta. */
export type TipoDeTramo = 'libre' | 'en_camino' | 'en_lugar' | 'en_curso' | 'ocupado' | 'pausa' | 'parada' | 'hueco';

export interface Tramo extends Intervalo {
  tipo: TipoDeTramo;
  /** La carrera del tramo, si es de una. */
  rideId?: string;
}

/** Quién manda cuando dos cosas pasan a la vez: una carrera se ve aunque haya un hueco. */
const PESO: Record<TipoDeTramo, number> = {
  en_curso: 7,
  en_lugar: 6,
  en_camino: 5,
  ocupado: 4,
  pausa: 4,
  hueco: 3,
  parada: 2,
  libre: 1,
};

/**
 * La línea de tiempo: `[desde, hasta]` partido en tramos seguidos, sin
 * solaparse. Lo que no es nada de lo dado queda «libre».
 */
export function lineaDeTiempo(desde: number, hasta: number, dados: Tramo[]): Tramo[] {
  if (hasta <= desde) return [];
  const recortados = dados
    .map((t) => ({ ...t, desde: Math.max(t.desde, desde), hasta: Math.min(t.hasta, hasta) }))
    .filter((t) => t.hasta > t.desde);
  const cortes = [...new Set([desde, hasta, ...recortados.flatMap((t) => [t.desde, t.hasta])])].sort((a, b) => a - b);

  const tramos: Tramo[] = [];
  for (let i = 0; i < cortes.length - 1; i += 1) {
    const a = cortes[i]!;
    const b = cortes[i + 1]!;
    const medio = (a + b) / 2;
    const gana = recortados
      .filter((t) => medio >= t.desde && medio <= t.hasta)
      .sort((x, y) => PESO[y.tipo] - PESO[x.tipo])[0];
    const tipo = gana?.tipo ?? 'libre';
    const rideId = gana?.rideId;
    const previo = tramos.at(-1);
    if (previo && previo.tipo === tipo && previo.rideId === rideId) previo.hasta = b;
    else tramos.push({ tipo, desde: a, hasta: b, ...(rideId ? { rideId } : {}) });
  }
  return tramos;
}

/** Cuánto tiempo de cada cosa, en milisegundos. */
export function tiempos(tramos: Tramo[]): Record<TipoDeTramo, number> {
  const suma: Record<TipoDeTramo, number> = { libre: 0, en_camino: 0, en_lugar: 0, en_curso: 0, ocupado: 0, pausa: 0, parada: 0, hueco: 0 };
  for (const t of tramos) suma[t.tipo] += t.hasta - t.desde;
  return suma;
}

/**
 * Menos puntos para dibujar, sin cambiar el dibujo (Douglas-Peucker). Nunca
 * quita los extremos ni los puntos pegados a un hueco: de ahí sale la línea
 * punteada.
 */
export function simplificar(buenas: Lectura[], huecos: Intervalo[], toleranciaM = 8): Lectura[] {
  if (buenas.length <= 2) return buenas;
  const fijo = (l: Lectura) => huecos.some((h) => h.desde === l.t || h.hasta === l.t);
  const conservar = new Array<boolean>(buenas.length).fill(false);
  conservar[0] = true;
  conservar[buenas.length - 1] = true;
  buenas.forEach((l, i) => {
    if (fijo(l)) conservar[i] = true;
  });

  // Distancia de un punto a un segmento, en metros, sobre un plano local.
  const aPlano = (l: Lectura, origen: Lectura) => ({
    x: (l.lng - origen.lng) * 111_320 * Math.cos((origen.lat * Math.PI) / 180),
    y: (l.lat - origen.lat) * 110_540,
  });
  const distancia = (p: Lectura, a: Lectura, b: Lectura) => {
    const P = aPlano(p, a);
    const B = aPlano(b, a);
    const largo2 = B.x * B.x + B.y * B.y;
    if (largo2 === 0) return Math.hypot(P.x, P.y);
    const u = Math.max(0, Math.min(1, (P.x * B.x + P.y * B.y) / largo2));
    return Math.hypot(P.x - u * B.x, P.y - u * B.y);
  };

  const pila: [number, number][] = [];
  let inicio = 0;
  for (let i = 1; i < buenas.length; i += 1) {
    if (conservar[i]) {
      pila.push([inicio, i]);
      inicio = i;
    }
  }
  while (pila.length) {
    const [a, b] = pila.pop()!;
    let lejos = -1;
    let maxima = toleranciaM;
    for (let i = a + 1; i < b; i += 1) {
      const d = distancia(buenas[i]!, buenas[a]!, buenas[b]!);
      if (d > maxima) {
        maxima = d;
        lejos = i;
      }
    }
    if (lejos >= 0) {
      conservar[lejos] = true;
      pila.push([a, lejos], [lejos, b]);
    }
  }
  return buenas.filter((_, i) => conservar[i]);
}

/** La lectura más cercana en el tiempo a `t`, si hay alguna a menos de `margenMs`. */
export function lecturaCercana(buenas: Lectura[], t: number, margenMs = 60_000): Lectura | null {
  let mejor: Lectura | null = null;
  for (const l of buenas) {
    if (!mejor || Math.abs(l.t - t) < Math.abs(mejor.t - t)) mejor = l;
  }
  return mejor && Math.abs(mejor.t - t) <= margenMs ? mejor : null;
}
