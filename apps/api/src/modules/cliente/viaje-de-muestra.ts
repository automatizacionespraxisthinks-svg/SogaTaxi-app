import { etapaViva, type EtapaDelViaje, type Point, type ViajeDelCliente } from '@tax/shared';

/**
 * El viaje de muestra (27/12/2026): lo que ve quien entra con el celular de
 * muestra, el revisor de Google Play sobre todo. Pide, ve llegar el taxi,
 * cancela o termina, y nada de eso existe: no crea una carrera ni le llega a
 * ningún conductor. Las etapas salen solo de cuánto hace que lo pidió.
 */
export interface Muestra {
  id: string;
  /** Milisegundos. */
  pedidoEn: number;
  canceladoEn?: number;
  direccion: string;
  indicacion: string | null;
  punto: Point;
  medioPago: ViajeDelCliente['medioPago'];
  servicio: ViajeDelCliente['servicio'];
}

/** En qué segundo empieza cada etapa. */
const EN_CAMINO_S = 12;
const LLEGO_S = 60;
const EN_CARRERA_S = 85;
const TERMINADO_S = 140;

/** De dónde sale el taxi y para dónde sigue, en grados desde la recogida. */
const VIENE_DE: Point = { lat: 0.007, lng: 0.004 };
const VA_PARA: Point = { lat: 0.009, lng: -0.006 };

const entre = (punto: Point, hacia: Point, k: number) => ({
  lat: punto.lat + hacia.lat * k,
  lng: punto.lng + hacia.lng * k,
});
const rumboDe = (p: Point) => Math.round(((Math.atan2(p.lng, p.lat) * 180) / Math.PI + 360) % 360);

export function etapaDeMuestra(m: Muestra, ahora: number): EtapaDelViaje {
  if (m.canceladoEn) return 'cancelado';
  const s = (ahora - m.pedidoEn) / 1000;
  if (s < EN_CAMINO_S) return 'buscando';
  if (s < LLEGO_S) return 'en_camino';
  if (s < EN_CARRERA_S) return 'llego';
  return s < TERMINADO_S ? 'en_carrera' : 'terminado';
}

export function viajeDeMuestra(m: Muestra, ahora: number, enlace: string): ViajeDelCliente {
  const etapa = etapaDeMuestra(m, ahora);
  const s = (ahora - m.pedidoEn) / 1000;
  const cerrado = m.canceladoEn ?? m.pedidoEn + TERMINADO_S * 1000;
  const posicion =
    etapa === 'en_camino'
      ? {
          ...entre(m.punto, VIENE_DE, (LLEGO_S - s) / (LLEGO_S - EN_CAMINO_S)),
          rumbo: rumboDe({ lat: -VIENE_DE.lat, lng: -VIENE_DE.lng }),
        }
      : etapa === 'llego'
        ? { ...m.punto, rumbo: null }
        : etapa === 'en_carrera'
          ? { ...entre(m.punto, VA_PARA, (s - EN_CARRERA_S) / (TERMINADO_S - EN_CARRERA_S)), rumbo: rumboDe(VA_PARA) }
          : null;
  return {
    id: m.id,
    etapa,
    pedidoEn: new Date(m.pedidoEn).toISOString(),
    cerradoEn: etapaViva(etapa) ? null : new Date(cerrado).toISOString(),
    recogida: m.direccion,
    indicacion: m.indicacion,
    punto: m.punto,
    medioPago: m.medioPago,
    servicio: m.servicio,
    taxi: etapa === 'buscando' || etapa === 'cancelado' ? null : { movil: '000', placa: 'GGL000', conductor: 'Conductor de muestra', posicion },
    minutos: etapa === 'en_camino' ? Math.max(1, Math.ceil((LLEGO_S - s) / 12)) : null,
    canceladoPor: etapa === 'cancelado' ? 'customer' : null,
    enlace,
    muestra: true,
  };
}
