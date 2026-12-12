import { describe, expect, it, vi } from 'vitest';
import type { Point } from '@tax/shared';
import { CERCA_DEL_PUNTO_DE_GOOGLE_M, ubicarRecogida, type AyudasParaUbicar } from '../modules/rides/ubicar-recogida';
import type { DireccionResuelta, MotivoGeocodificacion } from '../modules/pricing/geocoding.service';

/**
 * Quién ubica una recogida escrita: Google o el catálogo (02/12/2026).
 *
 * Es la función que comparten crear la carrera y corregirle la dirección.
 * Antes, con nomenclatura en el texto, Google ganaba siempre, aunque su
 * punto fuera aproximado y la oficina tuviera el sitio marcado a mano.
 */

const PLAZA: Point = { lat: 5.7148, lng: -72.9279 };
/** Unos 110 m al norte de la plaza. */
const A_UNA_CUADRA: Point = { lat: 5.7158, lng: -72.9279 };
/** Unos 3 km al norte: el otro lado del casco. */
const LEJOS: Point = { lat: 5.742, lng: -72.9279 };

const HOSPITAL = { id: 'lugar-1', name: 'Hospital Regional', point: A_UNA_CUADRA };

function ayudas(opciones: {
  google?: DireccionResuelta | null;
  motivo?: MotivoGeocodificacion;
  lugar?: { id: string; name: string; point: Point } | null;
}) {
  const google = vi.fn(async () => ({
    resuelta: opciones.google ?? null,
    motivo: opciones.motivo ?? (opciones.google ? ('google' as const) : ('sin_resultado' as const)),
  }));
  const lugar = vi.fn(async () => opciones.lugar ?? null);
  const contarUso = vi.fn(async () => undefined);
  return { google, lugar, contarUso } satisfies AyudasParaUbicar;
}

const DE_GOOGLE = (point: Point, exacta: boolean): DireccionResuelta => ({ point, formatted: 'Cl. 25 #18-40, Sogamoso', exacta });

describe('el nivel del punto (11/12/2026)', () => {
  it('lo que ubican el DANE y el mapa trae su propio nivel', async () => {
    for (const nivel of ['verificada', 'confiable', 'aproximada'] as const) {
      const a = ayudas({ google: { ...DE_GOOGLE(PLAZA, nivel !== 'aproximada'), nivel }, motivo: 'dane' });
      expect((await ubicarRecogida('Calle 25 # 18-40', null, a)).hallazgo?.nivel, nivel).toBe(nivel);
    }
  });

  it('lo de Google es confiable si dio el sitio exacto y aproximado si no', async () => {
    expect((await ubicarRecogida('Calle 25 # 18-40', null, ayudas({ google: DE_GOOGLE(PLAZA, true) }))).hallazgo?.nivel).toBe('confiable');
    expect((await ubicarRecogida('Calle 25 # 18-40', null, ayudas({ google: DE_GOOGLE(PLAZA, false) }))).hallazgo?.nivel).toBe('aproximada');
  });

  it('un lugar del catálogo, que marcó la oficina, es verificado', async () => {
    expect((await ubicarRecogida('frente al hospital', null, ayudas({ lugar: HOSPITAL }))).hallazgo).toMatchObject({ source: 'catalogo', nivel: 'verificada' });
  });
});

describe('ubicar una recogida escrita', () => {
  describe('con nomenclatura', () => {
    const TEXTO = 'Calle 25 # 18-40';

    it('la puerta exacta de Google gana, y el catálogo ni se mira', async () => {
      const a = ayudas({ google: DE_GOOGLE(PLAZA, true), lugar: HOSPITAL });

      const r = await ubicarRecogida(TEXTO, 'frente al hospital', a);

      expect(r.hallazgo).toEqual({ point: PLAZA, source: 'geocodificada', direccion: 'Cl. 25 #18-40, Sogamoso', nivel: 'confiable' });
      expect(r.motivoDeGoogle).toBe('google');
      expect(a.lugar).not.toHaveBeenCalled();
      expect(a.contarUso).not.toHaveBeenCalled();
    });

    it('con un punto aproximado de Google, gana el sitio del catálogo si queda cerca', async () => {
      const a = ayudas({ google: DE_GOOGLE(PLAZA, false), lugar: HOSPITAL });

      const r = await ubicarRecogida(TEXTO, 'frente al hospital', a);

      expect(r.hallazgo).toEqual({ point: A_UNA_CUADRA, source: 'catalogo', direccion: 'Hospital Regional', nivel: 'verificada' });
      // Al catálogo le llega también la referencia, y se pregunta una sola vez.
      expect(a.lugar).toHaveBeenCalledTimes(1);
      expect(a.lugar).toHaveBeenCalledWith('Calle 25 # 18-40. frente al hospital');
      expect(a.contarUso).toHaveBeenCalledTimes(1);
      expect(a.contarUso).toHaveBeenCalledWith('lugar-1');
    });

    it('una palabra genérica del catálogo no le gana a una puerta calculada al otro lado del municipio', async () => {
      const a = ayudas({ google: DE_GOOGLE(PLAZA, false), lugar: { id: 'lugar-2', name: 'Centro', point: LEJOS } });

      const r = await ubicarRecogida(TEXTO, 'voy para el centro', a);

      expect(r.hallazgo).toMatchObject({ point: PLAZA, source: 'geocodificada' });
      // El lugar no ubicó la carrera: no se le cuenta el uso.
      expect(a.contarUso).not.toHaveBeenCalled();
    });

    it('el tope es de 400 m', async () => {
      expect(CERCA_DEL_PUNTO_DE_GOOGLE_M).toBe(400);
      // 0,0035° de latitud son unos 387 m; 0,0038°, unos 420 m.
      const dentro = ayudas({ google: DE_GOOGLE(PLAZA, false), lugar: { ...HOSPITAL, point: { lat: PLAZA.lat + 0.0035, lng: PLAZA.lng } } });
      const fuera = ayudas({ google: DE_GOOGLE(PLAZA, false), lugar: { ...HOSPITAL, point: { lat: PLAZA.lat + 0.0038, lng: PLAZA.lng } } });

      expect((await ubicarRecogida(TEXTO, undefined, dentro)).hallazgo?.source).toBe('catalogo');
      expect((await ubicarRecogida(TEXTO, undefined, fuera)).hallazgo?.source).toBe('geocodificada');
    });

    it('con un punto aproximado y sin lugar en el catálogo, queda el aproximado', async () => {
      const a = ayudas({ google: DE_GOOGLE(PLAZA, false), lugar: null });

      expect((await ubicarRecogida(TEXTO, undefined, a)).hallazgo).toMatchObject({ point: PLAZA, source: 'geocodificada' });
      expect(a.contarUso).not.toHaveBeenCalled();
    });

    it('si Google no la ubica, queda el catálogo, como antes', async () => {
      const a = ayudas({ google: null, motivo: 'descartada', lugar: { ...HOSPITAL, point: LEJOS } });

      const r = await ubicarRecogida(TEXTO, 'frente al hospital', a);

      expect(r.hallazgo).toMatchObject({ point: LEJOS, source: 'catalogo' });
      expect(r.motivoDeGoogle).toBe('descartada');
      expect(a.contarUso).toHaveBeenCalledTimes(1);
    });

    it('si ninguno la ubica, no hay hallazgo y queda el motivo de Google', async () => {
      const a = ayudas({ google: null, motivo: 'sin_clave', lugar: null });

      expect(await ubicarRecogida(TEXTO, undefined, a)).toEqual({ hallazgo: null, motivoDeGoogle: 'sin_clave' });
    });
  });

  describe('sin nomenclatura', () => {
    it('manda el catálogo, y a Google ni se le pregunta', async () => {
      const a = ayudas({ google: DE_GOOGLE(PLAZA, true), lugar: { ...HOSPITAL, point: LEJOS } });

      const r = await ubicarRecogida('frente al hospital', undefined, a);

      expect(r).toEqual({ hallazgo: { point: LEJOS, source: 'catalogo', direccion: 'Hospital Regional', nivel: 'verificada' } });
      expect(a.google).not.toHaveBeenCalled();
      expect(a.contarUso).toHaveBeenCalledTimes(1);
    });

    it('si el catálogo no lo reconoce, Google', async () => {
      const a = ayudas({ google: DE_GOOGLE(PLAZA, false), lugar: null });

      const r = await ubicarRecogida('Hotel Lanceros', undefined, a);

      expect(r.hallazgo).toMatchObject({ point: PLAZA, source: 'geocodificada' });
      expect(a.lugar).toHaveBeenCalledTimes(1);
    });
  });
});
