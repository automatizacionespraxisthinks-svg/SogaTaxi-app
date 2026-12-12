import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { leerDireccion, type Point } from '@tax/shared';
import { Callejero, type DatosDelCallejero, type UbicadaPorElCallejero } from '../modules/pricing/callejero';
import type { CallejeroService } from '../modules/pricing/callejero.service';
import { DireccionesDane, type DatosDelDane, type FilaDelDane, type UbicadaPorElDane } from '../modules/pricing/direcciones-dane';
import type { DireccionesDaneService } from '../modules/pricing/direcciones-dane.service';
import { GeocodingService } from '../modules/pricing/geocoding.service';
import { Barrios } from '../modules/pricing/barrios';
import type { BarriosService } from '../modules/pricing/barrios.service';
import { unirFuentes } from '../modules/pricing/unir-fuentes';
import type { ZonesService } from '../modules/pricing/zones.service';
import { CAJA_DEL_MUNICIPIO } from '../db/limite-municipal';

/**
 * Las direcciones del DANE y su unión con el mapa de calles (11/12/2026),
 * probadas con un barrio de mentira: la misma cuadrícula de `callejero.spec`
 * —calles 10 a 14 y carreras 9 a 13, cuadras de unos 110 m— con unas pocas
 * puertas puestas a mano. Así cada distancia se sabe de antemano y no depende
 * de la versión del archivo del DANE.
 */

const O = { lat: 5.7148, lng: -72.9279 };
const PASO = 0.001;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const latDeCalle = (n: number) => r6(O.lat + (n - 12) * PASO);
const lngDeCarrera = (k: number) => r6(O.lng + (k - 10) * PASO);
/** Las calles del sur quedan debajo de la calle 10, a más de 700 m de su tocaya del norte. */
const latDeCalleSur = (n: number) => r6(O.lat - 3 * PASO - (n - 16) * PASO);
const UN_METRO_LNG = 1 / (111_320 * Math.cos((O.lat * Math.PI) / 180));
const UN_METRO_LAT = 1 / 110_574;

const metros = (a: Point, b: Point) => Math.hypot((a.lat - b.lat) * 110_574, (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180));

/** Una puerta sobre una calle: a `placa` metros de la carrera, 10 m adentro del predio. */
const enCalle = (lat: number, carrera: number, placa: number, cuadrante = ''): FilaDelDane => [carrera, '', 0, cuadrante, placa, r6(lat + 10 * UN_METRO_LAT), r6(lngDeCarrera(carrera) + placa * UN_METRO_LNG)];
/** Una puerta sobre una carrera: a `placa` metros de la calle. */
const enCarrera = (carrera: number, latDeLaCalle: number, calle: number, placa: number, cuadrante = ''): FilaDelDane => [calle, '', 0, cuadrante, placa, r6(latDeLaCalle + placa * UN_METRO_LAT), r6(lngDeCarrera(carrera) + 10 * UN_METRO_LNG)];
const puntoDe = (f: FilaDelDane): Point => ({ lat: f[5], lng: f[6] });

const C13 = latDeCalle(13);
const PUERTA_13_10_25 = enCalle(C13, 10, 25);
const PUERTA_SUR = enCalle(latDeCalleSur(16), 11, 17);
const PUERTA_NORTE = enCalle(latDeCalle(16), 11, 17);
const PUERTA_DIAGONAL = enCalle(latDeCalle(14), 9, 33);

function barrio(): DatosDelDane {
  return {
    version: 'de prueba',
    vias: {
      // La calle 13: las cuadras de la carrera 10, la 11 y la 13. La de la 12 falta.
      'CL 13': [enCalle(C13, 10, 12), PUERTA_13_10_25, enCalle(C13, 10, 40), enCalle(C13, 10, 61), enCalle(C13, 11, 10), enCalle(C13, 11, 30), enCalle(C13, 13, 8), enCalle(C13, 13, 22)],
      // La carrera 12 sí tiene puertas contra la calle 13: empiezan en esa esquina.
      'KR 12': [enCarrera(12, C13, 13, 5), enCarrera(12, C13, 13, 15)],
      // La calle 16 y la calle 16 sur, con la misma placa.
      'CL 16': [PUERTA_NORTE],
      'CL 16 SUR': [PUERTA_SUR, enCalle(latDeCalleSur(16), 11, 30)],
      // La carrera 11 cruza las dos: el «sur» lo lleva el cruce.
      'KR 11': [enCarrera(11, latDeCalle(16), 16, 20), enCarrera(11, latDeCalleSur(16), 16, 20, 'SUR')],
      // Lo que la gente llama calle 14 figura como diagonal en esa cuadra.
      'DG 14': [PUERTA_DIAGONAL],
      // Dos sectores con la misma nomenclatura, a un kilómetro uno del otro.
      'CL 10': [enCalle(latDeCalle(10), 9, 20), enCalle(latDeCalle(10) + 0.009, 9, 20)],
      // Una vía de otro municipio que la descarga alcanzó a traer.
      'CL 50': [[9, '', 0, '', 20, O.lat + 0.5, O.lng]],
    },
  };
}

const dane = new DireccionesDane(barrio(), (p) => p.lat < O.lat + 0.1);
const ubicar = (texto: string) => dane.ubicar(leerDireccion(texto)!);

describe('DireccionesDane', () => {
  it('una placa que está es ese punto, sea como sea que la escriban', () => {
    for (const t of ['calle 13 # 10-25', 'Cll 13 No. 10 - 25', 'cl13 10-25, barrio Centro']) {
      expect(ubicar(t), t).toMatchObject({ point: puntoDe(PUERTA_13_10_25), precision: 'placa' });
    }
  });

  it('si no está ese número, la puerta más parecida del mismo lado de la cuadra', () => {
    expect(ubicar('calle 13 # 10-27')).toMatchObject({ point: puntoDe(PUERTA_13_10_25), precision: 'cuadra' });
    // El 38 es par: gana el 40, no el 25 que queda más cerca en número.
    expect(ubicar('calle 13 # 10-36')).toMatchObject({ point: puntoDe(enCalle(C13, 10, 40)), precision: 'cuadra' });
  });

  it('un número muy distinto de los de la cuadra deja el punto en aproximado', () => {
    expect(ubicar('calle 13 # 11-95')).toMatchObject({ precision: 'aproximada' });
  });

  it('el «sur» no se cambia: la calle 16 sur no es la calle 16', () => {
    const sur = ubicar('calle 16 sur # 11-17')!;
    const norte = ubicar('calle 16 # 11-17')!;
    expect(sur).toMatchObject({ point: puntoDe(PUERTA_SUR), precision: 'placa' });
    expect(norte).toMatchObject({ point: puntoDe(PUERTA_NORTE), precision: 'placa' });
    expect(metros(sur.point, norte.point)).toBeGreaterThan(700);
    // Escrito al final también es de la vía.
    expect(ubicar('calle 16 # 11-17 sur')).toMatchObject({ point: puntoDe(PUERTA_SUR) });
  });

  it('el «sur» puede ser del cruce: carrera 11 # 16-20 sur', () => {
    const sur = ubicar('carrera 11 # 16-20 sur')!;
    const norte = ubicar('carrera 11 # 16-20')!;
    expect(sur.precision).toBe('placa');
    expect(norte.precision).toBe('placa');
    expect(sur.point.lat).toBeLessThan(latDeCalle(10));
    expect(norte.point.lat).toBeGreaterThan(latDeCalle(14));
  });

  it('una calle que solo existe con «sur» no se ubica si no lo dijeron', () => {
    const soloSur = new DireccionesDane({ vias: { 'CL 16 SUR': [PUERTA_SUR] } }, () => true);
    expect(soloSur.ubicar(leerDireccion('calle 16 # 11-17')!)).toBeNull();
    expect(soloSur.ubicar(leerDireccion('calle 16 # 11-17 sur')!)).not.toBeNull();
  });

  it('la cuadra que falta se deduce de las vecinas y de la vía que cruza, como aproximada', () => {
    const r = ubicar('calle 13 # 12-30')!;
    expect(r.precision).toBe('aproximada');
    // Queda sobre la calle 13, a menos de una cuadra de la esquina con la carrera 12.
    expect(metros(r.point, { lat: C13, lng: lngDeCarrera(12) })).toBeLessThan(80);
  });

  it('con una sola pista —la vía que cruza— también, y nunca más que aproximada', () => {
    const soloLaOtra = new DireccionesDane({ vias: { 'KR 12': barrio().vias['KR 12']! } }, () => true);
    const r = soloLaOtra.ubicar(leerDireccion('calle 13 # 12-30')!)!;
    expect(r).toMatchObject({ precision: 'aproximada', como: 'esquina hallada por la vía que cruza' });
    expect(metros(r.point, { lat: C13, lng: lngDeCarrera(12) })).toBeLessThan(40);
  });

  it('no estima desde un cruce lejano', () => {
    // De la calle 13 solo se conoce la cuadra de la carrera 10: la de la 20 no se inventa.
    const una = new DireccionesDane({ vias: { 'CL 13': [PUERTA_13_10_25] } }, () => true);
    expect(una.ubicar(leerDireccion('calle 13 # 20-15')!)).toBeNull();
    // La de al lado sí, como aproximada.
    expect(una.ubicar(leerDireccion('calle 13 # 11-15')!)).toMatchObject({ precision: 'aproximada', como: 'cuadra vecina de la misma vía' });
  });

  it('lo que llaman calle y figura como diagonal se halla, como aproximada pero con puerta', () => {
    expect(ubicar('calle 14 # 9-33')).toMatchObject({ point: puntoDe(PUERTA_DIAGONAL), precision: 'aproximada', dePuerta: true });
    // Y al derecho se ubica sin más.
    expect(ubicar('diagonal 14 # 9-33')).toMatchObject({ point: puntoDe(PUERTA_DIAGONAL), precision: 'placa' });
  });

  it('la misma placa en dos sectores no se escoge', () => {
    expect(ubicar('calle 10 # 9-20')).toBeNull();
    // Ni se estima desde las cuadras vecinas: sería escoger un sector sin decirlo.
    const conVecinas = new DireccionesDane({ vias: { 'CL 10': [...barrio().vias['CL 10']!, enCalle(latDeCalle(10), 8, 15), enCalle(latDeCalle(10), 10, 15)] } }, () => true);
    expect(conVecinas.ubicar(leerDireccion('calle 10 # 9-44')!)).toBeNull();
  });

  it('una esquina que el mapa no tenga sale de las puertas de las dos vías', () => {
    const r = ubicar('calle 13 con carrera 12')!;
    expect(r.precision).toBe('aproximada');
    expect(metros(r.point, { lat: C13, lng: lngDeCarrera(12) })).toBeLessThan(40);
  });

  it('solo cuenta lo que queda en el municipio', () => {
    expect(ubicar('calle 50 # 9-20')).toBeNull();
    expect(dane.tamano).toBe(Object.values(barrio().vias).flat().length - 1);
  });

  it('lo que no es calle, carrera, diagonal ni transversal no se busca', () => {
    expect(dane.ubicar({ via: { tipo: 'circular', numero: 3 }, cruce: { numero: 10 }, puerta: 25, nucleo: 'circular 3 # 10-25' })).toBeNull();
  });
});

/* ------------------------------------------------------------------ unión */

const P: Point = { lat: C13, lng: lngDeCarrera(10) };
const a = (metrosAlEste: number): Point => ({ lat: P.lat, lng: r6(P.lng + metrosAlEste * UN_METRO_LNG) });
const delDane = (point: Point, precision: UbicadaPorElDane['precision'], extra: Partial<UbicadaPorElDane> = {}): UbicadaPorElDane => ({ point, precision, como: 'de prueba', ...extra });
const delMapa = (point: Point, como: UbicadaPorElCallejero['como']): UbicadaPorElCallejero => ({ point, formatted: 'de prueba', exacta: como === 'esquina', como });

describe('unirFuentes', () => {
  it('las dos dan la puerta y coinciden: verificada, con el punto sobre la vía', () => {
    expect(unirFuentes(delDane(a(0), 'placa'), delMapa(a(40), 'placa'))).toMatchObject({ nivel: 'verificada', fuente: 'dane+callejero', point: a(40) });
    expect(unirFuentes(delDane(a(0), 'cuadra'), delMapa(a(40), 'placa'))).toMatchObject({ nivel: 'verificada' });
  });

  it('no coinciden: manda la puerta del DANE, confiable', () => {
    expect(unirFuentes(delDane(a(0), 'placa'), delMapa(a(200), 'placa'))).toMatchObject({ nivel: 'confiable', fuente: 'dane', point: a(0) });
  });

  it('una sola fuente precisa es confiable', () => {
    expect(unirFuentes(delDane(a(0), 'placa'), null)).toMatchObject({ nivel: 'confiable', fuente: 'dane' });
    expect(unirFuentes(null, delMapa(a(0), 'placa'))).toMatchObject({ nivel: 'confiable', fuente: 'callejero' });
    expect(unirFuentes(null, delMapa(a(0), 'esquina'))).toMatchObject({ nivel: 'confiable', fuente: 'callejero' });
    // La puerta del DANE vale más que la puerta que el mapa dejó en la esquina.
    expect(unirFuentes(delDane(a(0), 'placa'), delMapa(a(30), 'placa_en_esquina'))).toMatchObject({ nivel: 'confiable', fuente: 'dane', point: a(0) });
  });

  it('la puerta del mapa con una estimación del DANE: sube si coinciden, baja si se contradicen', () => {
    expect(unirFuentes(delDane(a(30), 'aproximada'), delMapa(a(0), 'placa'))).toMatchObject({ nivel: 'verificada', point: a(0) });
    expect(unirFuentes(delDane(a(150), 'aproximada'), delMapa(a(0), 'placa'))).toMatchObject({ nivel: 'confiable', fuente: 'callejero' });
    expect(unirFuentes(delDane(a(500), 'aproximada'), delMapa(a(0), 'placa'))).toMatchObject({ nivel: 'aproximada', fuente: 'callejero', point: a(0) });
  });

  it('ninguna da la puerta: aproximada, y nunca más', () => {
    // La esquina de la cuadra en el mapa antes que un cálculo del DANE…
    expect(unirFuentes(delDane(a(90), 'aproximada'), delMapa(a(0), 'placa_en_esquina'))).toMatchObject({ nivel: 'aproximada', fuente: 'callejero', point: a(0) });
    // …salvo que el DANE tenga la puerta sobre la diagonal del mismo número.
    expect(unirFuentes(delDane(a(90), 'aproximada', { dePuerta: true }), delMapa(a(0), 'placa_en_esquina'))).toMatchObject({ nivel: 'aproximada', fuente: 'dane', point: a(90) });
    expect(unirFuentes(delDane(a(90), 'aproximada'), null)).toMatchObject({ nivel: 'aproximada', fuente: 'dane' });
    expect(unirFuentes(null, delMapa(a(0), 'placa_en_esquina'))).toMatchObject({ nivel: 'aproximada', fuente: 'callejero' });
  });

  it('sin ninguna de las dos no hay punto', () => {
    expect(unirFuentes(null, null)).toBeNull();
  });
});

/* --------------------------------------------------------- geocodificador */

function plano(): DatosDelCallejero {
  const vias: DatosDelCallejero['vias'] = [];
  let id = 1;
  for (let n = 10; n <= 14; n++) vias.push({ id: id++, nombre: `Calle ${n}`, g: [8, 9, 10, 11, 12, 13, 14].map((k) => [latDeCalle(n), lngDeCarrera(k)]) });
  for (let k = 9; k <= 13; k++) vias.push({ id: id++, nombre: `Carrera ${k}`, g: [9, 10, 11, 12, 13, 14, 15].map((n) => [latDeCalle(n), lngDeCarrera(k)]) });
  return { vias };
}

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
const callejero = new Callejero(plano(), () => true);
const servicioDelCallejero = { ubicar: (t: string, pistas?: Point[]) => callejero.ubicar(t, pistas), lugaresEn: () => [] } as unknown as CallejeroService;
const daneDeLaPrueba = new DireccionesDane(barrio(), () => true);
const servicioDelDane = { ubicar: (l: Parameters<DireccionesDane['ubicar']>[0], b?: (p: Point) => boolean) => daneDeLaPrueba.ubicar(l, b) } as unknown as DireccionesDaneService;

const NADA = { status: 'ZERO_RESULTS', results: [] };
const google = (cuerpo: unknown) => vi.fn(async () => ({ ok: true, status: 200, json: async () => cuerpo })) as never;
const fetchOriginal = globalThis.fetch;

describe('GeocodingService con las direcciones del DANE', () => {
  beforeEach(() => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'clave-de-prueba-suficientemente-larga';
  });
  afterEach(() => {
    globalThis.fetch = fetchOriginal;
    vi.restoreAllMocks();
  });

  it('la placa que conocen el DANE y el mapa queda verificada, sin preguntarle a Google', async () => {
    const g = google(NADA);
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane);

    const r = await servicio.resolverConMotivo('Cll 13 No. 10-25, barrio Centro');

    expect(r).toMatchObject({ motivo: 'dane', resuelta: { exacta: true, nivel: 'verificada', fuente: 'dane+callejero', formatted: 'calle 13 # 10-25' } });
    // El punto es el del mapa: sobre la calle 13, a 25 m de la carrera 10.
    expect(metros(r.resuelta!.point, { lat: C13, lng: lngDeCarrera(10) + 25 * UN_METRO_LNG })).toBeLessThan(3);
    expect(g).not.toHaveBeenCalled();
    expect((await servicio.estado()).hoy).toMatchObject({ delCallejero: 1, consultasAGoogle: 0 });
  });

  it('lo que solo se puede deducir sale como aproximado, y dice cómo', async () => {
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane);

    const r = await servicio.resolverConMotivo('diagonal 14 # 9-99');

    expect(r.resuelta).toMatchObject({ exacta: false, nivel: 'aproximada' });
    expect(r.resuelta!.formatted).toMatch(/^diagonal 14 # 9-99 \(aproximada: /);
  });

  it('una dirección que ninguna de las dos conoce queda sin ubicar: a Google no se le pregunta', async () => {
    const g = google({ status: 'OK', results: [{ formatted_address: 'Cl. 99 #80-10, Sogamoso', types: ['street_address'], geometry: { location: O, location_type: 'ROOFTOP' } }] });
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane);

    expect(await servicio.resolverConMotivo('calle 99 # 80-10')).toMatchObject({ resuelta: null, motivo: 'sin_resultado' });
    expect(g).not.toHaveBeenCalled();
  });

  it('un sitio con nombre sí se le sigue preguntando a Google', async () => {
    const g = google(NADA);
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane);

    await servicio.resolverConMotivo('frente al hospital regional');

    expect(g).toHaveBeenCalled();
  });

  it('con UBICACION_HIBRIDA=false todo vuelve a ser como antes', async () => {
    const puerta = { lat: O.lat + 0.0001, lng: O.lng + 0.0002 };
    const g = google({ status: 'OK', results: [{ formatted_address: 'Cl. 13 #10-25, Sogamoso, Boyacá, Colombia', types: ['street_address'], geometry: { location: puerta, location_type: 'ROOFTOP' } }] });
    globalThis.fetch = g;
    const servicio = new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane);
    // La configuración se lee una vez por proceso: aquí se le cambia solo a este servicio.
    const conEnv = servicio as unknown as { env: Record<string, unknown> };
    conEnv.env = { ...conEnv.env, UBICACION_HIBRIDA: false };

    const r = await servicio.resolverConMotivo('calle 13 # 10-25');

    expect(r).toMatchObject({ motivo: 'google', resuelta: { point: puerta, exacta: true } });
    expect(r.resuelta!.nivel).toBeUndefined();
  });
});

/**
 * El barrio que dijo el cliente (11/12/2026, estándar §5). Barrios de mentira
 * sobre la misma cuadrícula: un cuadro de 150 m de lado alrededor de un punto.
 */
const cuadro = (centro: Point, ladoM = 150): [number, number][] => {
  const dy = (ladoM / 2) * UN_METRO_LAT;
  const dx = (ladoM / 2) * UN_METRO_LNG;
  return [
    [centro.lat - dy, centro.lng - dx],
    [centro.lat - dy, centro.lng + dx],
    [centro.lat + dy, centro.lng + dx],
    [centro.lat + dy, centro.lng - dx],
  ];
};
/** Las dos puertas «calle 10 # 9-20» del barrio de prueba: la misma placa en dos sectores. */
const LAS_DOS = barrio().vias['CL 10']!.filter((f) => f[0] === 9 && f[4] === 20).map(puntoDe);
const LEJOS_DE_TODO = { lat: O.lat + 0.02, lng: O.lng + 0.02 };
const barriosDeLaPrueba = new Barrios({
  barrios: [
    { nombre: 'San Roque', confiable: true, poligono: cuadro(puntoDe(PUERTA_13_10_25)) },
    { nombre: 'Santa Bárbara', confiable: true, poligono: cuadro(LEJOS_DE_TODO) },
    { nombre: 'El Trazo Dudoso', confiable: false, poligono: cuadro(LEJOS_DE_TODO) },
    { nombre: 'Villa Uno', confiable: true, poligono: cuadro(LAS_DOS[0]!) },
    { nombre: 'Villa Dos', confiable: true, poligono: cuadro(LAS_DOS[1]!) },
  ],
});
const servicioDeBarrios = {
  nombrados: (t: string) => barriosDeLaPrueba.nombrados(t),
  dentroDe: (p: Point, n: string) => barriosDeLaPrueba.dentroDe(p, n),
  comprobar: (p: Point, d: Parameters<Barrios['comprobar']>[1]) => barriosDeLaPrueba.comprobar(p, d),
  barrioDe: (p: Point) => barriosDeLaPrueba.barrioDe(p),
  centroDe: (n: string) => barriosDeLaPrueba.centroDe(n),
} as unknown as BarriosService;

describe('el punto contra el barrio que dijo el cliente', () => {
  const servicio = () => new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane, servicioDeBarrios);
  beforeEach(() => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'clave-de-prueba-suficientemente-larga';
  });
  afterEach(() => {
    globalThis.fetch = fetchOriginal;
    vi.restoreAllMocks();
  });

  it('hay dos sectores con esa placa', () => {
    expect(LAS_DOS).toHaveLength(2);
    expect(metros(LAS_DOS[0]!, LAS_DOS[1]!)).toBeGreaterThan(300);
  });

  it('si la dirección cae en el barrio que dijo, queda como estaba', async () => {
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25, barrio San Roque');
    expect(r.resuelta).toMatchObject({ exacta: true, nivel: 'verificada', formatted: 'calle 13 # 10-25' });
  });

  it('si cae fuera, el punto se conserva pero baja a aproximada, y dice por qué', async () => {
    const sin = await servicio().resolverConMotivo('Cll 13 No. 10-25');
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25, barrio Santa Bárbara');
    expect(r.motivo).toBe('dane');
    expect(r.resuelta).toMatchObject({ exacta: false, nivel: 'aproximada', point: sin.resuelta!.point });
    expect(r.resuelta!.formatted).toMatch(/^calle 13 # 10-25 \(aproximada: queda a \d+ m del barrio Santa Bárbara, que fue el que dijo el cliente\)$/);
  });

  it('el barrio también vale si viene en la referencia', async () => {
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25', { contexto: 'casa de rejas blancas, barrio Santa Bárbara' });
    expect(r.resuelta).toMatchObject({ nivel: 'aproximada' });
  });

  it('con un límite mal trazado no se le rebaja nada a nadie', async () => {
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25, barrio El Trazo Dudoso');
    expect(r.resuelta).toMatchObject({ exacta: true, nivel: 'verificada' });
  });

  it('la misma placa en dos sectores se escoge por el barrio', async () => {
    // Sin barrio, el DANE no escoge entre los dos sectores: solo queda lo que diga el mapa.
    expect((await servicio().resolverConMotivo('calle 10 # 9-20')).resuelta?.fuente).not.toBe('dane');
    const uno = await servicio().resolverConMotivo('calle 10 # 9-20 barrio Villa Uno');
    const dos = await servicio().resolverConMotivo('calle 10 # 9-20', { contexto: 'Villa Dos' });
    expect(uno.resuelta).toMatchObject({ exacta: true });
    expect(dos.resuelta).toMatchObject({ exacta: true });
    expect(metros(uno.resuelta!.point, LAS_DOS[0]!)).toBeLessThan(60);
    expect(metros(dos.resuelta!.point, LAS_DOS[1]!)).toBeLessThan(60);
  });

  it('si las dos fuentes no coinciden, vale la que cae en el barrio dicho', async () => {
    const enSanRoque = puntoDe(PUERTA_13_10_25);
    const fuentes = (dane: Point, mapa: Point) =>
      new GeocodingService(
        hacerRedis(),
        zonas,
        { ubicar: () => ({ point: mapa, como: 'placa', exacta: true, formatted: 'calle 13 # 10-25' }), lugaresEn: () => [] } as unknown as CallejeroService,
        { ubicar: () => ({ point: dane, precision: 'placa', como: 'puerta del DANE' }) } as unknown as DireccionesDaneService,
        servicioDeBarrios,
      );
    // El DANE la pone lejos y el mapa en el barrio: vale el mapa.
    const mapaDentro = await fuentes(LEJOS_DE_TODO, enSanRoque).resolverConMotivo('calle 13 # 10-25 barrio San Roque');
    expect(mapaDentro.resuelta).toMatchObject({ point: enSanRoque, nivel: 'confiable' });
    // Al revés: vale el DANE.
    const daneDentro = await fuentes(enSanRoque, LEJOS_DE_TODO).resolverConMotivo('calle 13 # 10-25 barrio San Roque');
    expect(daneDentro.resuelta).toMatchObject({ point: enSanRoque, nivel: 'confiable' });
    // Sin barrio manda el DANE, como antes.
    const sinBarrio = await fuentes(LEJOS_DE_TODO, enSanRoque).resolverConMotivo('calle 13 # 10-25');
    expect(sinBarrio.resuelta).toMatchObject({ point: LEJOS_DE_TODO });
    // Las dos fuera: se conserva el punto, pero aproximado.
    const fuera = await fuentes(LEJOS_DE_TODO, LEJOS_DE_TODO).resolverConMotivo('calle 13 # 10-25 barrio San Roque');
    expect(fuera.resuelta).toMatchObject({ nivel: 'aproximada' });
  });

  it('un sitio que Google pone fuera del barrio dicho se descarta', async () => {
    const sitio = { status: 'OK', results: [{ formatted_address: 'Hotel de Prueba, Sogamoso', types: ['premise'], geometry: { location: O, location_type: 'ROOFTOP' } }] };
    globalThis.fetch = google(sitio);
    expect(await servicio().resolverConMotivo('hotel de prueba')).toMatchObject({ motivo: 'google', resuelta: { exacta: true } });
    globalThis.fetch = google(sitio);
    const r = await servicio().resolverConMotivo('hotel de prueba, barrio Santa Bárbara');
    expect(r).toMatchObject({ resuelta: null, motivo: 'descartada' });
    expect(r.detalle).toMatch(/barrio Santa Bárbara/);
  });
});

/**
 * Direcciones de Nobsa, Nazareth y Firavitoba (pieza 6, 11/12/2026). El DANE
 * y el mapa de la prueba conocen la «calle 13 # 10-25» de Sogamoso: una
 * dirección igual pero de Nobsa no puede acabar ahí.
 */
describe('una dirección que nombra otro pueblo', () => {
  const PLAZA_DE_NOBSA = { lat: 5.7697, lng: -72.9401 };
  const servicio = () => new GeocodingService(hacerRedis(), zonas, servicioDelCallejero, servicioDelDane, servicioDeBarrios);
  const puerta = (en: Point) => ({
    status: 'OK',
    results: [{ formatted_address: 'Cl. 13 #10-25, Nobsa, Boyacá', types: ['street_address'], geometry: { location: en, location_type: 'ROOFTOP' } }],
  });
  beforeEach(() => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'clave-de-prueba-suficientemente-larga';
  });
  afterEach(() => {
    globalThis.fetch = fetchOriginal;
    vi.restoreAllMocks();
  });

  it('la misma dirección sin el pueblo es la de Sogamoso', async () => {
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25');
    expect(r.resuelta).toMatchObject({ nivel: 'verificada' });
    expect(metros(r.resuelta!.point, puntoDe(PUERTA_13_10_25))).toBeLessThan(60);
  });

  it('con «Nobsa» se le pregunta a Google por Nobsa y vale lo que caiga allá', async () => {
    const llamadas = google(puerta(PLAZA_DE_NOBSA));
    globalThis.fetch = llamadas;
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25 Nobsa');
    expect(r).toMatchObject({ motivo: 'google', resuelta: { point: PLAZA_DE_NOBSA, exacta: true } });
    const url = String((llamadas as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0]);
    expect(decodeURIComponent(url).replace(/\+/g, ' ')).toContain('calle 13 # 10-25, Nobsa, Boyacá');
  });

  it('si Google contesta con un punto de Sogamoso, no vale: nunca sale el taxi para la dirección de acá', async () => {
    globalThis.fetch = google(puerta(puntoDe(PUERTA_13_10_25)));
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25 Nobsa');
    expect(r.resuelta).toBeNull();
    expect(r.detalle).toMatch(/^La dirección es de Nobsa/);
  });

  it('si Google no la conoce queda sin ubicar, para pedirle la ubicación al cliente', async () => {
    globalThis.fetch = google(NADA);
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25, Firavitoba');
    expect(r.resuelta).toBeNull();
    expect(r.detalle).toMatch(/^La dirección es de Firavitoba/);
  });

  it('Nazareth se busca como «Nazareth, Nobsa», y el barrio de Sogamoso que venga en la referencia no cuenta', async () => {
    const enNazareth = { lat: 5.7682, lng: -72.8965 };
    const llamadas = google(puerta(enNazareth));
    globalThis.fetch = llamadas;
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25 Nazareth', { contexto: 'barrio Santa Bárbara' });
    expect(r.resuelta).toMatchObject({ point: enNazareth });
    const url = String((llamadas as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0]);
    expect(decodeURIComponent(url).replace(/\+/g, ' ')).toContain('Nazareth, Nobsa, Boyacá');
  });

  it('solo «Nobsa», sin calle ni sitio, no se le pregunta a nadie', async () => {
    const llamadas = google(NADA);
    globalThis.fetch = llamadas;
    const r = await servicio().resolverConMotivo('en Nobsa');
    expect(r.resuelta).toBeNull();
    expect(llamadas).not.toHaveBeenCalled();
  });

  it('«vía a Nobsa» sigue siendo una dirección de Sogamoso', async () => {
    const r = await servicio().resolverConMotivo('Cll 13 No. 10-25, por la vía a Nobsa');
    expect(r.resuelta).toMatchObject({ nivel: 'verificada' });
  });
});
