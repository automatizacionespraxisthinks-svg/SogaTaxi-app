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
