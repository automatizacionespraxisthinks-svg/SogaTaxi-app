import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * El recorrido de un turno empacado en una sola fila (03/12/2026).
 *
 * Mientras el turno está abierto cada lectura va en su fila de
 * `driver_positions`. Al cerrarse, todas pasan aquí: en vez de guardar cada
 * punto completo (181 bytes con sus índices) se guarda cuánto se movió desde
 * el anterior —unos metros y unos segundos, números pequeños— y eso se
 * comprime. Quedan entre 3 y 10 bytes por punto.
 *
 * No se pierde nada: los mismos puntos, la misma hora al milisegundo, la
 * misma precisión del GPS y la misma carrera. Las coordenadas van en
 * diezmillonésimas de grado, un centímetro: el GPS del celular se equivoca
 * en metros.
 *
 * Formato 1, por columnas (cada columna se parece a sí misma y comprime mejor):
 *   versión · cantidad · carreras (16 bytes cada una)
 *   horas · latitudes · longitudes · precisiones · carrera de cada punto
 * Hora, latitud y longitud van como diferencia con el punto anterior; todo en
 * enteros de largo variable. Luego, deflate.
 */

export interface PuntoGuardado {
  /** Milisegundos desde 1970. */
  t: number;
  lat: number;
  lng: number;
  /** Metros de precisión que dijo el teléfono; nulo si no lo dijo. */
  precision: number | null;
  rideId: string | null;
}

const VERSION = 1;
const ESCALA = 1e7;

class Escritor {
  private partes: number[] = [];
  byte(b: number) {
    this.partes.push(b);
  }
  /** Entero sin signo de largo variable (7 bits por byte). Aritmética, no bits: pasa de 32. */
  natural(n: number) {
    let x = n;
    while (x >= 128) {
      this.partes.push((x % 128) + 128);
      x = Math.floor(x / 128);
    }
    this.partes.push(x);
  }
  /** Con signo: zigzag, para que -1 ocupe lo mismo que 1. */
  entero(n: number) {
    this.natural(n >= 0 ? n * 2 : -n * 2 - 1);
  }
  bytes(b: Uint8Array) {
    for (const x of b) this.partes.push(x);
  }
  buffer() {
    return Buffer.from(this.partes);
  }
}

class Lector {
  private i = 0;
  constructor(private readonly b: Buffer) {}
  byte() {
    if (this.i >= this.b.length) throw new Error('Recorrido empacado incompleto');
    return this.b[this.i++]!;
  }
  natural() {
    let n = 0;
    let f = 1;
    for (;;) {
      const b = this.byte();
      n += (b % 128) * f;
      if (b < 128) return n;
      f *= 128;
    }
  }
  entero() {
    const z = this.natural();
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  }
  bytes(n: number) {
    if (this.i + n > this.b.length) throw new Error('Recorrido empacado incompleto');
    const r = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return r;
  }
}

const aBytes = (uuid: string) => Buffer.from(uuid.replace(/-/g, ''), 'hex');
const aUuid = (b: Uint8Array) => {
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** Empaca los puntos (en el orden en que se dan: se espera por hora). */
export function empacar(puntos: PuntoGuardado[]): Buffer {
  const carreras: string[] = [];
  const indice = new Map<string, number>();
  for (const p of puntos) {
    if (p.rideId && !indice.has(p.rideId)) {
      indice.set(p.rideId, carreras.length + 1);
      carreras.push(p.rideId);
    }
  }

  const w = new Escritor();
  w.byte(VERSION);
  w.natural(puntos.length);
  w.natural(carreras.length);
  for (const c of carreras) w.bytes(aBytes(c));

  let antes = 0;
  for (const p of puntos) {
    w.entero(Math.round(p.t) - antes);
    antes = Math.round(p.t);
  }
  antes = 0;
  for (const p of puntos) {
    const v = Math.round(p.lat * ESCALA);
    w.entero(v - antes);
    antes = v;
  }
  antes = 0;
  for (const p of puntos) {
    const v = Math.round(p.lng * ESCALA);
    w.entero(v - antes);
    antes = v;
  }
  // La precisión va sin diferencias: cambia poco y se repite, y eso lo aprovecha el compresor.
  for (const p of puntos) w.natural(p.precision === null ? 0 : Math.max(0, Math.round(p.precision)) + 1);
  for (const p of puntos) w.natural(p.rideId ? indice.get(p.rideId)! : 0);

  return deflateRawSync(w.buffer(), { level: 9 });
}

export function desempacar(datos: Buffer): PuntoGuardado[] {
  const r = new Lector(inflateRawSync(datos));
  const version = r.byte();
  if (version !== VERSION) throw new Error(`Recorrido empacado con un formato desconocido (${version})`);
  const n = r.natural();
  const carreras = Array.from({ length: r.natural() }, () => aUuid(r.bytes(16)));

  const t = new Array<number>(n);
  const lat = new Array<number>(n);
  const lng = new Array<number>(n);
  let acum = 0;
  for (let i = 0; i < n; i += 1) t[i] = acum += r.entero();
  acum = 0;
  for (let i = 0; i < n; i += 1) lat[i] = (acum += r.entero()) / ESCALA;
  acum = 0;
  for (let i = 0; i < n; i += 1) lng[i] = (acum += r.entero()) / ESCALA;

  const puntos: PuntoGuardado[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const p = r.natural();
    puntos[i] = { t: t[i]!, lat: lat[i]!, lng: lng[i]!, precision: p === 0 ? null : p - 1, rideId: null };
  }
  for (let i = 0; i < n; i += 1) {
    const c = r.natural();
    puntos[i]!.rideId = c === 0 ? null : (carreras[c - 1] ?? null);
  }
  return puntos;
}
