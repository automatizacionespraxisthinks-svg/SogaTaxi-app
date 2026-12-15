import { createHash } from 'node:crypto';
import type { EstadoEnElMapa, RideStatus } from '@tax/shared';

/**
 * El mapa de taxis conectados de la aplicación del conductor (12/12/2026).
 * Lo puro: el rumbo, el estado y el nombre de día de cada taxi.
 */

/** Por debajo de esto el GPS tiembla: el rumbo no se cambia. */
export const MOVIMIENTO_PARA_RUMBO_M = 15;

/** Un taxi sin aviso de posición en este tiempo no sale en el mapa. */
export const POSICION_VIGENTE_MS = 10 * 60_000;

/** Grados desde el norte, de 0 a 359, de `a` hacia `b`. */
export function rumboEntre(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const f1 = a.lat * rad;
  const f2 = b.lat * rad;
  const dl = (b.lng - a.lng) * rad;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return Math.round(((Math.atan2(y, x) / rad) % 360 + 360) % 360);
}

/** Peor precisión del GPS con la que el punto todavía cuenta para el rumbo. */
export const PRECISION_PARA_RUMBO_M = 25;

/** Por debajo de esta velocidad (≈ 3,6 km/h) el tramo es corrimiento del GPS de un taxi parado: no lo gira. */
export const VELOCIDAD_DE_QUIETO_MS = 1;

/** Pasado esto sin un punto bueno, el ancla vieja ya no sirve: se empieza de nuevo sin girar. */
export const ANCLA_VENCIDA_MS = 60_000;

/** Un giro mayor que esto (una esquina, una U) se confirma con el tramo siguiente: un salto del GPS no lo da. */
export const GIRO_QUE_SE_CONFIRMA = 45;

/** Lo que se guarda del rumbo de un taxi entre una posición y la siguiente. */
export interface MemoriaDelRumbo {
  /** Hacia dónde apunta el carro; nulo si aún no se ha movido. */
  rumbo: number | null;
  /** Último punto bueno desde donde se mide el tramo, con su hora y su precisión. */
  ancla: { lat: number; lng: number; t: number; p?: number | null } | null;
  /** Un giro grande visto una vez, que espera confirmación. */
  vuelta: number | null;
  /** A cuántos metros del ancla se vio ese giro: para confirmarlo hay que seguir alejándose. */
  vueltaM?: number | null;
  /** Si ese giro llegó de un brinco desde el aviso anterior (puede ser un salto del GPS) o andando. */
  vueltaDeBrinco?: boolean | null;
}

const diferenciaDeRumbo = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** Para confirmar un giro pendiente hay que alejarse esto más que cuando se vio. */
export const AVANCE_PARA_CONFIRMAR_M = 5;

/**
 * El rumbo con la posición nueva (14/12/2026). Todo se mide contra el ancla,
 * el último punto bueno, y su hora:
 * - un punto con precisión peor de 25 m no cuenta para nada;
 * - si el ancla tiene más de un minuto (hueco sin señal, pausa), se empieza de
 *   nuevo en el punto sin girar: una recta de kilómetros no es la calle;
 * - mientras el tramo no pase de 15 m (ni del doble de la precisión de sus
 *   puntas) no pasa nada, y en un trancón los metros se van sumando;
 * - un tramo hecho a menos de 3,6 km/h es el GPS que se corre con el taxi
 *   parado: el ancla pasa al punto y el carro no gira. Pero si el punto llegó
 *   de golpe desde el aviso anterior (arrancó, o el GPS saltó), se mide desde
 *   ese aviso;
 * - un giro de más de 45° (esquina, U) queda pendiente y se cree solo si el
 *   taxi sigue alejándose en esa dirección: un salto del GPS, que no avanza,
 *   no lo confirma. Cuesta un aviso (2–3 s) de retraso en cada esquina. Si
 *   el taxi para enseguida, el giro cuenta cuando llegó andando, aviso tras
 *   aviso, y no de un brinco: doblar y arrimarse a recoger al cliente.
 */
export function siguienteRumbo(
  antes: MemoriaDelRumbo,
  punto: { lat: number; lng: number },
  ahora: number,
  distanciaM: (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => number,
  precisionM?: number,
  previo?: { lat: number; lng: number; t: number } | null,
): MemoriaDelRumbo {
  if (precisionM != null && precisionM > PRECISION_PARA_RUMBO_M) return antes;
  const aqui = { lat: punto.lat, lng: punto.lng, t: ahora, p: precisionM ?? null };
  const quieto: MemoriaDelRumbo = { rumbo: antes.rumbo, ancla: aqui, vuelta: null, vueltaM: null, vueltaDeBrinco: null };
  const gira = (rumbo: number): MemoriaDelRumbo => ({ rumbo, ancla: aqui, vuelta: null, vueltaM: null, vueltaDeBrinco: null });
  let ancla = antes.ancla;
  if (!ancla || !(ahora - ancla.t >= 0) || ahora - ancla.t > ANCLA_VENCIDA_MS) return quieto;
  const umbral = Math.max(MOVIMIENTO_PARA_RUMBO_M, 2 * Math.max(precisionM ?? 0, ancla.p ?? 0));
  let metros = distanciaM(ancla, punto);
  // Volvió junto al ancla: un giro pendiente era un salto del GPS, se olvida.
  if (metros < umbral) return antes.vuelta == null ? antes : { ...antes, vuelta: null, vueltaM: null, vueltaDeBrinco: null };
  const despacio = (m: number, desde: number) => ahora > desde && m / ((ahora - desde) / 1000) < VELOCIDAD_DE_QUIETO_MS;
  let pendiente = { rumbo: antes.vuelta, metros: antes.vueltaM ?? 0, andando: antes.vueltaDeBrinco === false };
  // ¿Este punto llegó de un brinco desde el aviso anterior? Sin aviso anterior, se supone que sí.
  const desdeElPrevio = previo && previo.t >= ancla.t ? distanciaM(previo, punto) : null;
  const deBrinco = desdeElPrevio == null || desdeElPrevio >= umbral;
  if (despacio(metros, ancla.t)) {
    if (!previo || desdeElPrevio == null || !deBrinco || despacio(desdeElPrevio, previo.t)) {
      /*
       * Despacio no gira, salvo un giro pendiente en esa dirección que siga
       * alejándose, o que llegó andando (dobló y paró a recoger al cliente).
       */
      const nuevo = rumboEntre(ancla, punto) % 360;
      const sigue =
        pendiente.rumbo != null &&
        diferenciaDeRumbo(pendiente.rumbo, nuevo) <= GIRO_QUE_SE_CONFIRMA &&
        (pendiente.andando || metros >= pendiente.metros + AVANCE_PARA_CONFIRMAR_M);
      return sigue ? gira(nuevo) : quieto;
    }
    // Llegó de golpe desde el aviso anterior: arrancó o el GPS saltó. Se mide desde ese aviso.
    ancla = { lat: previo.lat, lng: previo.lng, t: previo.t, p: null };
    metros = desdeElPrevio;
    pendiente = { rumbo: null, metros: 0, andando: false };
  }
  const nuevo = rumboEntre(ancla, punto) % 360;
  if (antes.rumbo == null || diferenciaDeRumbo(antes.rumbo, nuevo) <= GIRO_QUE_SE_CONFIRMA) return gira(nuevo);
  if (pendiente.rumbo != null && diferenciaDeRumbo(pendiente.rumbo, nuevo) <= GIRO_QUE_SE_CONFIRMA) {
    if (metros >= pendiente.metros + AVANCE_PARA_CONFIRMAR_M) return gira(nuevo);
    // Repite el giro sin avanzar (un salto que se queda): sigue pendiente, sin moverse.
    return { rumbo: antes.rumbo, ancla, vuelta: pendiente.rumbo, vueltaM: pendiente.metros, vueltaDeBrinco: !pendiente.andando };
  }
  // Sin confirmar, el ancla no se mueve al punto dudoso: el tramo siguiente se mide desde la buena.
  return { rumbo: antes.rumbo, ancla, vuelta: nuevo, vueltaM: metros, vueltaDeBrinco: deBrinco };
}

/** A más de esto (≈ 7 km/h) el rumbo del GPS del teléfono es de fiar. */
export const VELOCIDAD_PARA_RUMBO_DEL_TELEFONO_MS = 2;

/** Si el teléfono dice «quieto» pero entre dos avisos anduvo a más de esto, su velocidad no sirve. */
export const VELOCIDAD_QUE_LO_DESMIENTE_MS = 3;

/** Con un tramo así desde el aviso anterior, en otra dirección que el rumbo del teléfono, manda el tramo. */
export const TRAMO_QUE_LO_CONTRADICE_M = 10;
export const DIFERENCIA_QUE_LO_CONTRADICE = 60;

/**
 * El rumbo con lo que dice el GPS del teléfono (15/12/2026). Solo con puntos
 * no se distingue un taxi que dobla despacio y para de un GPS que se corre:
 * - andando, vale el rumbo del teléfono, sin esperar el aviso siguiente;
 * - quieto, el carro no gira;
 * - a velocidad de paso, sin el dato (aplicación vieja, lectura de antenas) o
 *   en un celular que diga siempre cero, sigue la regla de los puntos.
 * Solo orienta el carro del mapa: la velocidad no se guarda ni se muestra.
 */
export function rumboConElTelefono(
  telefono: { velocidadMs?: number | null; rumbo?: number | null },
  ...datos: Parameters<typeof siguienteRumbo>
): MemoriaDelRumbo {
  const [antes, punto, ahora, distanciaM, precisionM, previo] = datos;
  const { velocidadMs, rumbo } = telefono;
  if (velocidadMs == null || (precisionM != null && precisionM > PRECISION_PARA_RUMBO_M)) return siguienteRumbo(...datos);
  const aqui = { lat: punto.lat, lng: punto.lng, t: ahora, p: precisionM ?? null };
  const queda = (hacia: number | null): MemoriaDelRumbo => ({ rumbo: hacia, ancla: aqui, vuelta: null, vueltaM: null, vueltaDeBrinco: null });
  // Un 0 exacto es lo que dice un GPS que no mide el rumbo, no el norte.
  if (velocidadMs >= VELOCIDAD_PARA_RUMBO_DEL_TELEFONO_MS && rumbo != null && rumbo !== 0) {
    // Y uno que no va con el camino recién hecho tampoco se cree.
    const contradice =
      previo != null &&
      ahora - previo.t <= ANCLA_VENCIDA_MS &&
      distanciaM(previo, punto) >= TRAMO_QUE_LO_CONTRADICE_M &&
      diferenciaDeRumbo(rumboEntre(previo, punto), rumbo) > DIFERENCIA_QUE_LO_CONTRADICE;
    if (!contradice) return queda(Math.round(rumbo) % 360);
  }
  if (velocidadMs < VELOCIDAD_DE_QUIETO_MS) {
    const segundos = previo ? (ahora - previo.t) / 1000 : 0;
    const desmentido = previo != null && segundos > 0 && distanciaM(previo, punto) / segundos >= VELOCIDAD_QUE_LO_DESMIENTE_MS;
    if (!desmentido) return queda(antes.rumbo);
  }
  return siguienteRumbo(...datos);
}

/** El estado del taxi en el mapa, del estado de su carrera viva; sin carrera, libre. */
export function estadoEnElMapa(carrera: RideStatus | null | undefined): EstadoEnElMapa {
  if (carrera === 'IN_PROGRESS') return 'en_curso';
  if (carrera === 'DRIVER_ARRIVED') return 'en_el_lugar';
  if (carrera === 'ASSIGNED') return 'en_camino';
  return 'libre';
}

/** Un nombre que no dice quién es y cambia cada día. */
export function idDelDia(driverId: string, dia: string): string {
  return createHash('sha256').update(`${dia}:${driverId}`).digest('hex').slice(0, 12);
}
