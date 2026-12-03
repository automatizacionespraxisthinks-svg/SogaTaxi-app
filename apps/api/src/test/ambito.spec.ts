import { describe, expect, it } from 'vitest';
import {
  AJUSTES_DESPACHO_DE_FABRICA,
  ajustesDespachoSchema,
  ambitoDelPunto,
  ambitoDelTexto,
  poligonoCircular,
} from '@tax/shared';

/**
 * Casco urbano o vereda (03/12/2026): toda carrera es de uno de los dos y de
 * uno solo. Ningún punto queda por fuera y ninguno en los dos.
 */
describe('casco urbano o vereda', () => {
  const circulo = (lat: number, lng: number, r: number) =>
    poligonoCircular(lat, lng, r).coordinates[0]!.map(([x, y]) => ({ lat: y, lng: x }));
  // El Centro de Sogamoso, de 2 km, como está sembrado.
  const centro = { kind: 'urbano', polygon: circulo(5.7148, -72.9279, 2) };
  // Morcá, vereda al oriente, 1,5 km de radio.
  const morca = { kind: 'rural', polygon: circulo(5.721, -72.8909, 1.5) };
  // Una vereda dibujada tan grande que pisa el Centro.
  const pisa = { kind: 'rural', polygon: circulo(5.7148, -72.9, 3) };

  it('dentro del casco es urbano', () => {
    expect(ambitoDelPunto({ lat: 5.7148, lng: -72.9279 }, [centro, morca])).toBe('urbano');
    expect(ambitoDelPunto({ lat: 5.725, lng: -72.93 }, [centro, morca])).toBe('urbano');
  });

  it('dentro de una vereda es rural', () => {
    expect(ambitoDelPunto({ lat: 5.721, lng: -72.8909 }, [centro, morca])).toBe('rural');
  });

  it('pegado al casco (hasta 1 km de su borde) sigue siendo urbano', () => {
    // 2,6 km al sur del centro: a 600 m del borde.
    expect(ambitoDelPunto({ lat: 5.6914, lng: -72.9279 }, [centro, morca])).toBe('urbano');
  });

  it('el campo sin zona dibujada es rural, no «sin zona»', () => {
    // 6 km al sur: ni casco ni vereda dibujada.
    expect(ambitoDelPunto({ lat: 5.6608, lng: -72.9279 }, [centro, morca])).toBe('rural');
    // Y sin ninguna zona en el sistema, también.
    expect(ambitoDelPunto({ lat: 5.6608, lng: -72.9279 }, [])).toBe('rural');
  });

  it('donde se pisan un casco y una vereda, manda el casco', () => {
    // 1,8 km al oriente del centro: dentro del Centro y dentro de la vereda grande.
    const punto = { lat: 5.7148, lng: -72.9116 };
    expect(ambitoDelPunto(punto, [centro, pisa])).toBe('urbano');
    expect(ambitoDelPunto(punto, [pisa, centro])).toBe('urbano');
  });

  it('dentro de una vereda y además pegado al casco: es de la vereda', () => {
    // 2,5 km al oriente: fuera del Centro (a 500 m de su borde) y dentro de la vereda grande.
    expect(ambitoDelPunto({ lat: 5.7148, lng: -72.9053 }, [centro, pisa])).toBe('rural');
  });

  it('cada punto de una malla sobre el municipio cae en uno, y siempre el mismo', () => {
    for (let lat = 5.6; lat <= 5.85; lat += 0.01) {
      for (let lng = -73.0; lng <= -72.8; lng += 0.01) {
        const a = ambitoDelPunto({ lat, lng }, [centro, morca, pisa]);
        expect(['urbano', 'rural']).toContain(a);
        expect(ambitoDelPunto({ lat, lng }, [pisa, morca, centro])).toBe(a);
      }
    }
  });

  it('una dirección sin ubicar se decide por lo escrito', () => {
    expect(ambitoDelTexto('Vereda Morcá, sector la capilla')).toBe('rural');
    expect(ambitoDelTexto('vda. Monquirá finca El Recuerdo')).toBe('rural');
    expect(ambitoDelTexto('Km 3 vía a Iza')).toBe('rural');
    expect(ambitoDelTexto('Kilómetro 5 via al lago')).toBe('rural');
    expect(ambitoDelTexto('Calle 15 # 11-20')).toBe('urbano');
    expect(ambitoDelTexto('Cra 11 con 14, barrio El Laguito')).toBe('urbano');
    // «km» pegado a otra palabra no cuenta.
    expect(ambitoDelTexto('Edificio Kmart, calle 12')).toBe('urbano');
  });

  it('las veredas traen sus propias rondas, más anchas que las del casco', () => {
    const f = AJUSTES_DESPACHO_DE_FABRICA;
    expect(f.rondasRurales).toHaveLength(3);
    expect(f.rondasRurales[0]!.radiusKm).toBeGreaterThan(f.rondas[0]!.radiusKm);
    expect(f.rondasRurales[2]!.radiusKm).toBeGreaterThan(f.rondas[2]!.radiusKm);
  });

  it('un panel viejo que no manda las rondas rurales no las rompe', () => {
    const { rondasRurales: _fuera, ...viejo } = AJUSTES_DESPACHO_DE_FABRICA;
    const leido = ajustesDespachoSchema.parse(viejo);
    expect(leido.rondasRurales).toEqual(AJUSTES_DESPACHO_DE_FABRICA.rondasRurales);
  });
});
