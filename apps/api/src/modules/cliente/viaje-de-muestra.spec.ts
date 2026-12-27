import { describe, expect, it } from 'vitest';
import { etapaDeMuestra, viajeDeMuestra, type Muestra } from './viaje-de-muestra';

const PEDIDO = Date.parse('2026-12-27T15:00:00Z');
const punto = { lat: 5.70819, lng: -72.92323 };
const m: Muestra = { id: 'x', pedidoEn: PEDIDO, direccion: 'Terminal', indicacion: null, punto, medioPago: 'efectivo', servicio: null };
const a = (s: number) => PEDIDO + s * 1000;

describe('viaje de muestra', () => {
  it('pasa por todas las etapas sola', () => {
    expect([0, 11, 12, 59, 60, 84, 85, 139, 140, 9999].map((s) => etapaDeMuestra(m, a(s)))).toEqual([
      'buscando', 'buscando', 'en_camino', 'en_camino', 'llego', 'llego', 'en_carrera', 'en_carrera', 'terminado', 'terminado',
    ]);
  });

  it('el taxi se acerca hasta el punto y los minutos bajan', () => {
    const lejos = viajeDeMuestra(m, a(15), 'e');
    const cerca = viajeDeMuestra(m, a(55), 'e');
    const d = (v: typeof lejos) => Math.abs(v.taxi!.posicion!.lat - punto.lat);
    expect(d(cerca)).toBeLessThan(d(lejos));
    expect(lejos.minutos!).toBeGreaterThan(cerca.minutos!);
    expect(viajeDeMuestra(m, a(65), 'e').taxi!.posicion).toMatchObject(punto);
  });

  it('va marcado, y buscando o terminado no muestra dónde anda el taxi', () => {
    for (const s of [0, 30, 70, 100, 200]) expect(viajeDeMuestra(m, a(s), 'e').muestra).toBe(true);
    expect(viajeDeMuestra(m, a(0), 'e').taxi).toBeNull();
    expect(viajeDeMuestra(m, a(200), 'e').taxi!.posicion).toBeNull();
  });

  it('cancelado se queda cancelado', () => {
    const v = viajeDeMuestra({ ...m, canceladoEn: a(20) }, a(500), 'e');
    expect(v.etapa).toBe('cancelado');
    expect(v.canceladoPor).toBe('customer');
    expect(v.cerradoEn).toBe(new Date(a(20)).toISOString());
  });
});
