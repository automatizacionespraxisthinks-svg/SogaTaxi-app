import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { desempacar, empacar, type PuntoGuardado } from '../modules/fleet/empaque';

/*
 * Un turno de dos horas por Sogamoso: una lectura cada pocos segundos, con el
 * temblor de un GPS de verdad, dos carreras y lecturas sin precisión.
 */
function turno(): PuntoGuardado[] {
  const puntos: PuntoGuardado[] = [];
  let t = Date.UTC(2026, 11, 1, 13, 0, 0, 123);
  let lat = 5.7148123456;
  let lng = -72.9279876543;
  let semilla = 7;
  const azar = () => ((semilla = (semilla * 16807) % 2147483647) / 2147483647) - 0.5;
  for (let i = 0; i < 2500; i += 1) {
    t += 2000 + Math.round(azar() * 8000);
    lat += 0.00018 * Math.cos(i / 40) + azar() * 0.00004;
    lng += 0.00018 * Math.sin(i / 40) + azar() * 0.00004;
    const rideId =
      i > 300 && i < 700 ? '01a20fc9-2fce-7eeb-ace3-732ae6b8364d' : i > 1500 && i < 1800 ? '01a20000-0000-7000-8000-00000000abcd' : null;
    puntos.push({ t, lat, lng, precision: i % 97 === 0 ? null : 4 + Math.round(Math.abs(azar()) * 20), rideId });
  }
  return puntos;
}

describe('recorrido empacado', () => {
  it('se recupera punto por punto: misma hora, misma carrera, misma precisión', () => {
    const original = turno();
    const vuelta = desempacar(empacar(original));
    expect(vuelta).toHaveLength(original.length);
    vuelta.forEach((p, i) => {
      const o = original[i]!;
      expect(p.t).toBe(o.t);
      expect(p.rideId).toBe(o.rideId);
      expect(p.precision).toBe(o.precision);
    });
  });

  it('las coordenadas quedan a menos de un centímetro', () => {
    const original = turno();
    const vuelta = desempacar(empacar(original));
    let peor = 0;
    vuelta.forEach((p, i) => {
      const o = original[i]!;
      peor = Math.max(peor, Math.abs(p.lat - o.lat) * 111_320, Math.abs(p.lng - o.lng) * 111_320);
    });
    expect(peor).toBeLessThan(0.01);
  });

  it('ocupa una fracción de lo que ocupa hoy (181 bytes por punto)', () => {
    const original = turno();
    const porPunto = empacar(original).length / original.length;
    expect(porPunto).toBeLessThan(15);
  });

  it('un turno sin lecturas, y uno de una sola', () => {
    expect(desempacar(empacar([]))).toEqual([]);
    const uno: PuntoGuardado = { t: 1_764_600_000_000, lat: 5.7, lng: -72.9, precision: null, rideId: null };
    expect(desempacar(empacar([uno]))).toEqual([uno]);
  });

  it('un formato desconocido se rechaza en vez de dibujar cualquier cosa', () => {
    const datos = empacar(turno());
    const crudo = inflateRawSync(datos);
    crudo[0] = 9;
    expect(() => desempacar(deflateRawSync(crudo))).toThrow(/formato desconocido/);
  });
});
