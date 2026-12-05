import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { Callejero, type DatosDelCallejero } from '../modules/pricing/callejero';
import type { Point } from '@tax/shared';
import type { CallejeroService } from '../modules/pricing/callejero.service';
import { GeocodingService } from '../modules/pricing/geocoding.service';
import type { ZonesService } from '../modules/pricing/zones.service';
import { CAJA_DEL_MUNICIPIO } from '../db/limite-municipal';

/**
 * El callejero de Sogamoso (05/12/2026), probado con un plano de mentira:
 * una cuadrícula de calles 10 a 14 y carreras 9 a 13, con cuadras de unos
 * 110 m, alrededor de la Plaza de la Villa. Así cada distancia se sabe de
 * antemano y no depende de cómo esté hoy OpenStreetMap.
 */

const O = { lat: 5.7148, lng: -72.9279 };
const PASO = 0.001;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const latDeCalle = (n: number) => r6(O.lat + (n - 12) * PASO);
const lngDeCarrera = (k: number) => r6(O.lng + (k - 10) * PASO);
/** La transversal 20 cruza la calle 13 entre la carrera 12 y la 13. */
const LNG_TRANSVERSAL_20 = r6(O.lng + 2.5 * PASO);
/** Las calles del sur, debajo de la calle 10. */
const latDeCalleSur = (n: number) => r6(O.lat - 3 * PASO - (n - 16) * PASO);

const metros = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  Math.hypot((a.lat - b.lat) * 110_574, (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180));

function plano(): DatosDelCallejero {
  const vias: DatosDelCallejero['vias'] = [];
  let id = 1;
  for (let n = 10; n <= 14; n++) {
    const lngs = [8, 9, 10, 11, 12, 13, 14].map(lngDeCarrera);
    if (n === 13) lngs.push(LNG_TRANSVERSAL_20);
    lngs.sort((a, b) => a - b);
    vias.push({ id: id++, nombre: `Calle ${n}`, g: lngs.map((lng) => [latDeCalle(n), lng]) });
  }
  for (let k = 9; k <= 13; k++) {
    const lats = [9, 10, 11, 12, 13, 14, 15].map(latDeCalle);
    // La carrera 11 sigue al sur y cruza las calles 16 Sur y 17 Sur.
    if (k === 11) lats.push(latDeCalleSur(16), latDeCalleSur(17), latDeCalleSur(18));
    lats.sort((a, b) => a - b);
    vias.push({ id: id++, nombre: `Carrera ${k}`, g: lats.map((lat) => [lat, lngDeCarrera(k)]) });
  }
  vias.push({ id: id++, nombre: 'Transversal 20', g: [[latDeCalle(12.5), LNG_TRANSVERSAL_20], [latDeCalle(13), LNG_TRANSVERSAL_20], [latDeCalle(13.5), LNG_TRANSVERSAL_20]] });
  for (const n of [16, 17]) {
    vias.push({ id: id++, nombre: `Calle ${n} Sur`, g: [10, 11, 12].map((k) => [latDeCalleSur(n), lngDeCarrera(k)]) });
  }
  // Un tramo con un nombre alterno que contradice a una vía principal: no cuenta.
  vias.push({ id: id++, nombre: 'Calle 30', alternos: ['Carrera 10'], g: [[latDeCalle(30), lngDeCarrera(5)], [latDeCalle(30), lngDeCarrera(6)]] });
  // Un barrio junto a la carrera 13 con calle 10, para desempatar por el nombre.
  return { vias, lugares: [{ nombre: 'Barrio El Recreo', lat: latDeCalle(10) + 0.0002, lng: lngDeCarrera(13) - 0.0002 }] };
}

const ESQUINA_13_10 = { lat: latDeCalle(13), lng: lngDeCarrera(10) };

describe('Callejero', () => {
  const c = new Callejero(plano(), () => true);

  it('una esquina es el punto donde se cruzan, exacta', () => {
    for (const t of ['calle 13 con carrera 10', 'carrera 10 con calle 13', 'calle 13 con decima', 'cl13 k10']) {
      const r = c.ubicar(t);
      expect(r, t).toMatchObject({ point: ESQUINA_13_10, exacta: true, como: 'esquina' });
    }
  });

  it('una placa queda a esos metros de la esquina, por la vía, hacia la siguiente', () => {
    const r = c.ubicar('calle 13 # 10-25')!;
    expect(r).toMatchObject({ exacta: false, como: 'placa' });
    expect(metros(r.point, ESQUINA_13_10)).toBeCloseTo(25, 0);
    expect(r.point.lat).toBeCloseTo(latDeCalle(13), 6);
    expect(r.point.lng).toBeGreaterThan(ESQUINA_13_10.lng);
    expect(r.formatted).toBe('calle 13 # 10-25 (aproximada: a 25 m de la carrera 10 hacia la carrera 11)');
  });

  it('sin la esquina siguiente, camina la puerta alejándose de la anterior', () => {
    // La carrera 14 no existe en el plano: se sigue al oriente desde la 13.
    const r = c.ubicar('calle 13 # 13-30')!;
    const esquina = { lat: latDeCalle(13), lng: lngDeCarrera(13) };
    expect(r.como).toBe('placa');
    expect(metros(r.point, esquina)).toBeCloseTo(30, 0);
    expect(r.point.lng).toBeGreaterThan(esquina.lng);
  });

  it('«calle 13 con 20»: si la carrera 20 no existe, la vía 20 que la cruza', () => {
    expect(c.ubicar('calle 13 con 20')).toMatchObject({
      point: { lat: latDeCalle(13), lng: LNG_TRANSVERSAL_20 },
      formatted: 'calle 13 con transversal 20',
      exacta: true,
    });
  });

  it('«transversal 20 con 13»: la otra vía sin tipo se busca entre las que la cruzan', () => {
    expect(c.ubicar('transversal 20 con 13')).toMatchObject({ point: { lat: latDeCalle(13), lng: LNG_TRANSVERSAL_20 }, formatted: 'transversal 20 con calle 13' });
  });

  it('sin tipo de vía, solo si una lectura existe', () => {
    // La calle 14 con carrera 9 existe; la carrera 14 no.
    expect(c.ubicar('la 14 con 9')).toMatchObject({ point: { lat: latDeCalle(14), lng: lngDeCarrera(9) }, formatted: 'calle 14 con carrera 9' });
    // Existen la calle 13 con carrera 10 y la carrera 13 con calle 10: no se adivina.
    expect(c.ubicar('la 13 con 10')).toBeNull();
    expect(c.ubicar('13 # 10-25')).toBeNull();
    expect(c.ubicar('14 # 9-20')).toMatchObject({ como: 'placa', formatted: 'calle 14 # 9-20 (aproximada: a 20 m de la carrera 9 hacia la carrera 10)' });
  });

  it('«la 13 con 10» sirve para dos sitios: deciden las pistas, si señalan uno con claridad', () => {
    const otra = { lat: latDeCalle(10), lng: lngDeCarrera(13) };
    // Una recogida anterior del cliente a media cuadra de la calle 13 con carrera 10.
    expect(c.ubicar('la 13 con 10', [{ lat: ESQUINA_13_10.lat, lng: ESQUINA_13_10.lng + 0.0004 }])).toMatchObject({ point: ESQUINA_13_10, formatted: 'calle 13 con carrera 10' });
    expect(c.ubicar('la 13 con 10', [{ lat: otra.lat + 0.0003, lng: otra.lng }])).toMatchObject({ point: otra, formatted: 'carrera 13 con calle 10' });
    // Pistas junto a las dos, o lejos de las dos: no se adivina.
    expect(c.ubicar('la 13 con 10', [ESQUINA_13_10, otra])).toBeNull();
    expect(c.ubicar('la 13 con 10', [{ lat: O.lat + 0.03, lng: O.lng }])).toBeNull();
    // El barrio nombrado en el texto también es pista.
    expect(c.ubicar('la 13 con 10, barrio el recreo')).toMatchObject({ point: otra });
    expect(c.lugaresEn('portón verde en El Recreo')).toHaveLength(1);
    expect(c.lugaresEn('frente al recreo de los niños')).toHaveLength(0);
  });

  it('el sur de una placa es de la vía que cruza: «carrera 11 # 16-20 sur»', () => {
    const r = c.ubicar('carrera 11 # 16-20 sur')!;
    const esquina = { lat: latDeCalleSur(16), lng: lngDeCarrera(11) };
    expect(r.como).toBe('placa');
    expect(metros(r.point, esquina)).toBeCloseTo(20, 0);
    // Hacia la 17 Sur, que queda más al sur.
    expect(r.point.lat).toBeLessThan(esquina.lat);
    // Pegado al número también («16-20sur»).
    expect(c.ubicar('carrera 11 # 16-20sur apto 2')!.point).toEqual(r.point);
  });

  it('lo que no está en el plano no se inventa', () => {
    expect(c.ubicar('calle 40 con carrera 10')).toBeNull();
    expect(c.ubicar('calle 13 # 40-10')).toBeNull();
    expect(c.ubicar('frente al parque')).toBeNull();
    expect(c.ubicar('torre 3 con 2')).toBeNull();
  });

  it('un nombre alterno no le gana a la vía que lo lleva como principal', () => {
    // El tramo «Calle 30» dice que también es la carrera 10: si contara, la carrera 10 cruzaría la calle 30.
    expect(c.ubicar('calle 30 con carrera 10')).toBeNull();
    expect(c.ubicar('calle 13 con carrera 10')).toMatchObject({ point: ESQUINA_13_10 });
  });

  it('solo cuenta lo que queda en Sogamoso: la misma esquina en otro pueblo no la vuelve dudosa', () => {
    const datos = plano();
    // Otra «calle 13 con carrera 10» cinco kilómetros al norte (otro municipio).
    const lejos = 0.05;
    datos.vias.push(
      { id: 900, nombre: 'Calle 13', g: [[r6(O.lat + lejos), r6(O.lng - PASO)], [r6(O.lat + lejos), r6(O.lng)], [r6(O.lat + lejos), r6(O.lng + PASO)]] },
      { id: 901, nombre: 'Carrera 10', g: [[r6(O.lat + lejos - PASO), r6(O.lng)], [r6(O.lat + lejos), r6(O.lng)], [r6(O.lat + lejos + PASO), r6(O.lng)]] },
    );
    expect(new Callejero(datos, () => true).ubicar('calle 13 con carrera 10')).toBeNull();
    const soloSogamoso = new Callejero(datos, (p) => p.lat < O.lat + 0.02);
    expect(soloSogamoso.ubicar('calle 13 con carrera 10')).toMatchObject({ point: ESQUINA_13_10 });
  });
});

/* ------------------------------------------------------------ geocodificador */

function hacerRedis() {
  const almacen = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  return {
    get: async (k: string) => almacen.get(k) ?? null,
    set: async (k: string, v: string) => (almacen.set(k, v), 'OK'),
    hgetall: async (k: string) => ({ ...(hashes.get(k) ?? {}) }),
    multi: () => {
      const ops: Array<() => void> = [];
      const m = {
        hincrby: (k: string, campo: string, n: number) =>
          (ops.push(() => {
            const h = hashes.get(k) ?? {};
            h[campo] = String(Number(h[campo] ?? 0) + n);
            hashes.set(k, h);
          }),
          m),
        expire: () => m,
        exec: async () => ops.map((op) => [null, op()]),
      };
      return m;
    },
  } as unknown as Redis;
}

const zonas = { boundingBox: () => CAJA_DEL_MUNICIPIO, classify: () => ({ id: 'z1', name: 'Centro', kind: 'urbano' }) } as unknown as ZonesService;
const callejero = new Callejero(plano());
const servicioDelCallejero = {
  ubicar: (t: string, pistas?: Point[]) => callejero.ubicar(t, pistas),
  lugaresEn: (t: string) => callejero.lugaresEn(t),
} as unknown as CallejeroService;

function google(cuerpo: unknown, ok = true) {
  return vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => cuerpo })) as never;
}
const NADA = { status: 'ZERO_RESULTS', results: [] };
const fetchOriginal = globalThis.fetch;

describe('GeocodingService con el callejero', () => {
  beforeEach(() => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'clave-de-prueba-suficientemente-larga';
  });
  afterEach(() => {
    globalThis.fetch = fetchOriginal;
    vi.restoreAllMocks();
  });

  it('una esquina sale del callejero, sin pagarle a Google', async () => {
    const g = google(NADA);
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero);

    const r = await servicio.resolverConMotivo('calle 13 con decima');

    expect(r).toMatchObject({ motivo: 'callejero', resuelta: { point: ESQUINA_13_10, exacta: true, formatted: 'calle 13 con carrera 10' } });
    expect(g).not.toHaveBeenCalled();
    expect((await servicio.estado()).hoy).toMatchObject({ delCallejero: 1, consultasAGoogle: 0, ubicadas: 0 });
  });

  it('una placa se le pregunta primero a Google: si conoce la puerta, gana Google', async () => {
    const puerta = { lat: O.lat + 0.0001, lng: O.lng + 0.0002 };
    globalThis.fetch = google({ status: 'OK', results: [{ formatted_address: 'Cl. 13 #10-25, Sogamoso, Boyacá, Colombia', types: ['street_address'], geometry: { location: puerta, location_type: 'ROOFTOP' } }] });
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero);

    expect(await servicio.resolverConMotivo('calle 13 # 10-25')).toMatchObject({ motivo: 'google', resuelta: { point: puerta, exacta: true } });
  });

  it('si Google no conoce la puerta, el callejero la calcula sin pagar las esquinas', async () => {
    const g = google(NADA);
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero);

    const r = await servicio.resolverConMotivo('calle 13 # 10-25');

    expect(r.motivo).toBe('callejero');
    expect(r.resuelta!.exacta).toBe(false);
    expect(metros(r.resuelta!.point, ESQUINA_13_10)).toBeCloseTo(25, 0);
    // Solo la puerta: antes se pagaban también las dos esquinas.
    expect(g).toHaveBeenCalledTimes(1);

    // La segunda vez, el «no» de Google sale de la caché y tampoco se paga.
    const otraVez = await servicio.resolverConMotivo('calle 13 # 10-25');
    expect(otraVez.motivo).toBe('callejero');
    expect(g).toHaveBeenCalledTimes(1);
  });

  it('sin clave de Google o con Google caído, el callejero sigue ubicando', async () => {
    globalThis.fetch = google({}, false);
    const caido = await new GeocodingService(hacerRedis(), zonas, servicioDelCallejero).resolverConMotivo('calle 13 # 10-25');
    expect(caido.motivo).toBe('callejero');

    // La configuración se lee una vez por proceso: sin clave hay que recargar el módulo.
    vi.resetModules();
    delete process.env.GOOGLE_GEOCODING_API_KEY;
    const { GeocodingService: SinClave } = await import('../modules/pricing/geocoding.service');
    const sinClave = new SinClave(hacerRedis(), zonas, servicioDelCallejero);
    expect((await sinClave.resolverConMotivo('calle 13 # 10-25')).motivo).toBe('callejero');
    expect((await sinClave.resolverConMotivo('frente al parque')).motivo).toBe('sin_clave');
  });

  it('«la 13 con 10» sin pistas no se adivina, y tampoco se le pregunta a Google, que adivinaría', async () => {
    const g = google(NADA);
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero);
    const r = await servicio.resolverConMotivo('la 13 con 10');
    expect(r.resuelta).toBeNull();
    expect(g).not.toHaveBeenCalled();
    // Con una recogida anterior del cliente junto a una de las dos, se ubica.
    const conPista = await servicio.resolverConMotivo('la 13 con 10', { pistas: [ESQUINA_13_10] });
    expect(conPista).toMatchObject({ motivo: 'callejero', resuelta: { point: ESQUINA_13_10 } });
    expect(g).not.toHaveBeenCalled();
  });
});
