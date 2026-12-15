import { haversineKm, type Point } from '@tax/shared';
import type { UbicadaPorElCallejero } from './callejero';
import type { UbicadaPorElDane } from './direcciones-dane';

/**
 * Qué punto vale cuando responden el DANE y el mapa de calles, y con qué
 * confianza (método aprobado el 10/12/2026, `estandar-direcciones.md` §3 y §4).
 *
 *  - `verificada`: las dos fuentes dan la puerta y coinciden.
 *  - `confiable`: una sola fuente precisa (la puerta del DANE, la puerta
 *    calculada por el mapa o una esquina del mapa).
 *  - `aproximada`: el punto se dedujo —la esquina de la cuadra, la vía que
 *    cruza, las cuadras vecinas—. Sirve para asignar el taxi; el conductor
 *    llega con la dirección escrita.
 *
 * Cuando las dos dan la puerta y no coinciden, manda el DANE: su punto es el
 * del predio en el catastro, y el del mapa es un cálculo de metros desde la
 * esquina. Medido el 10/12/2026 contra recogidas reales, el DANE quedó a 27 m
 * de mediana.
 */

export type NivelDeUbicacion = 'verificada' | 'confiable' | 'aproximada';

export interface PuntoUnido {
  point: Point;
  nivel: NivelDeUbicacion;
  fuente: 'dane' | 'callejero' | 'dane+callejero';
  /** Cómo se llegó, para el registro. */
  como: string;
}

/** Hasta esta distancia, dos fuentes dicen el mismo sitio. */
export const DOS_FUENTES_COINCIDEN_M = 60;
/** Una estimación del DANE a más de esto le quita confianza a la puerta calculada por el mapa. */
export const LA_ESTIMACION_CONTRADICE_M = 300;

const m = (a: Point, b: Point) => haversineKm(a, b) * 1000;

export function unirFuentes(delDane: UbicadaPorElDane | null, mapa: UbicadaPorElCallejero | null): PuntoUnido | null {
  // Lo deducido de una cuadra lejana no discute con el mapa: solo entra cuando el mapa no responde.
  const dane = delDane?.deLejos && mapa ? null : delDane;
  const danePreciso = dane && dane.precision !== 'aproximada' ? dane : null;
  // Del mapa es precisa la esquina y la puerta calculada entre dos esquinas; la puerta dejada en la esquina, no.
  const mapaPreciso = mapa && mapa.como !== 'placa_en_esquina' ? mapa : null;

  if (danePreciso) {
    if (mapaPreciso && m(danePreciso.point, mapaPreciso.point) <= DOS_FUENTES_COINCIDEN_M) {
      /*
       * Coinciden: vale el punto del mapa, que está sobre la vía, donde se
       * detiene el taxi. El del DANE es el centro del predio, unos metros
       * adentro (medido el 11/12/2026: 13 m de mediana contra 27 m).
       */
      return { point: mapaPreciso.point, nivel: 'verificada', fuente: 'dane+callejero', como: `${danePreciso.como}, y el mapa de calles coincide` };
    }
    return { point: danePreciso.point, nivel: 'confiable', fuente: 'dane', como: danePreciso.como };
  }

  if (mapaPreciso) {
    if (dane && m(dane.point, mapaPreciso.point) <= DOS_FUENTES_COINCIDEN_M) {
      return { point: mapaPreciso.point, nivel: 'verificada', fuente: 'dane+callejero', como: `${mapaPreciso.como} del mapa de calles, y el DANE coincide` };
    }
    if (dane && m(dane.point, mapaPreciso.point) > LA_ESTIMACION_CONTRADICE_M) {
      return { point: mapaPreciso.point, nivel: 'aproximada', fuente: 'callejero', como: `${mapaPreciso.como} del mapa de calles, lejos de lo que estima el DANE` };
    }
    return { point: mapaPreciso.point, nivel: 'confiable', fuente: 'callejero', como: `${mapaPreciso.como} del mapa de calles` };
  }

  /*
   * Ninguna da la puerta. Si el DANE tiene la puerta sobre la diagonal o
   * transversal del mismo número, esa; si no, la esquina de la cuadra en el
   * mapa, que es un punto real, antes que un cálculo del DANE.
   */
  if (dane?.dePuerta) return { point: dane.point, nivel: 'aproximada', fuente: 'dane', como: dane.como };
  if (mapa) return { point: mapa.point, nivel: 'aproximada', fuente: 'callejero', como: 'esquina de la cuadra en el mapa de calles' };
  if (dane) return { point: dane.point, nivel: 'aproximada', fuente: 'dane', como: dane.como };
  return null;
}
