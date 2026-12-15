import { createHmac } from 'node:crypto';
import { safeEqual } from '../../common/crypto';

/**
 * El enlace de «Compartir mi viaje»: el id de la carrera y una firma. No se
 * guarda nada: sin el secreto del servidor nadie arma el de otra carrera.
 */
const firma = (rideId: string, secreto: string) =>
  createHmac('sha256', secreto).update(`viaje:${rideId}`).digest('base64url').slice(0, 24);

export function enlaceDelViaje(rideId: string, secreto: string): string {
  return `${Buffer.from(rideId.replace(/-/g, ''), 'hex').toString('base64url')}${firma(rideId, secreto)}`;
}

export function viajeDelEnlace(enlace: string, secreto: string): string | null {
  if (!/^[\w-]{46}$/.test(enlace)) return null;
  const hex = Buffer.from(enlace.slice(0, 22), 'base64url').toString('hex');
  if (hex.length !== 32) return null;
  const rideId = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return safeEqual(firma(rideId, secreto), enlace.slice(22)) ? rideId : null;
}
