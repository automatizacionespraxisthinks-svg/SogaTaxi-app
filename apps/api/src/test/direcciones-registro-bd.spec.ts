import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { inArray } from 'drizzle-orm';
import type { Point } from '@tax/shared';
import * as schema from '../db/schema';
import type { Database } from '../db/db.module';
import type { BarriosService } from '../modules/pricing/barrios.service';
import type { AuditService } from '../modules/audit/audit.service';
import type { GeocodingService } from '../modules/pricing/geocoding.service';
import { claveDeDireccion } from '../modules/rides/direcciones-aprendidas';
import { DireccionesConProblemasService } from '../modules/rides/direcciones-con-problemas';
import { DireccionesFijadasService } from '../modules/rides/direcciones-fijadas';

/**
 * El registro de direcciones con problemas y las guardadas por la oficina,
 * contra PostgreSQL de verdad (11/12/2026): las reglas están en las
 * sentencias (quién pisa a quién, cuándo vuelve una fila a la lista), y un
 * doble de la base no las probaría.
 *
 * Necesita la base de desarrollo levantada y migrada.
 */

let pool: Pool;
let db: NodePgDatabase<typeof schema>;
let registro: DireccionesConProblemasService;
let fijadas: DireccionesFijadasService;

const A: Point = { lat: 5.7148, lng: -72.9279 };
const B: Point = { lat: 5.7201, lng: -72.9301 };
const C: Point = { lat: 5.7099, lng: -72.9255 };
const OPERADORA = { kind: 'operator' as const, name: 'Operadora de prueba' };

const anotadas: string[] = [];
const bitacora: { action: string; entityId?: string }[] = [];
/** Dónde dicen las fuentes que queda lo que se pregunte; null si no la conocen. */
let segunLasFuentes: Point | null = null;
let dentro = true;

/** Una dirección que no existe, distinta en cada prueba. */
function inventada(): { texto: string; clave: string } {
  const n = () => 100 + Math.floor(Math.random() * 800);
  const texto = `Calle ${n()} # ${n()}-${10 + Math.floor(Math.random() * 80)}`;
  const { clave } = claveDeDireccion(texto);
  anotadas.push(clave);
  return { texto, clave };
}

const fila = async (clave: string) =>
  (await db.select().from(schema.direccionesConProblemas).where(inArray(schema.direccionesConProblemas.clave, [clave])))[0];
const enLaLista = async (clave: string) => (await registro.porRevisar()).find((f) => f.direccion === clave);

beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://tax:tax_dev_password@localhost:55432/tax', max: 4 });
  db = drizzle(pool, { schema });
  const audit = { record: async (e: { action: string; entityId?: string }) => void bitacora.push(e) } as unknown as AuditService;
  const geocoding = {
    cobertura: async () => ({ dentro, municipio: dentro ? 'Sogamoso' : 'Duitama' }),
    resolverConMotivo: async () => ({ resuelta: segunLasFuentes ? { point: segunLasFuentes, formatted: '', exacta: true } : null, motivo: 'dane' }),
  } as unknown as GeocodingService;
  registro = new DireccionesConProblemasService(db as unknown as Database, audit, { barrioDe: () => null } as unknown as BarriosService);
  fijadas = new DireccionesFijadasService(db as unknown as Database, audit, geocoding, registro);
});

afterAll(async () => {
  if (anotadas.length) {
    await db.delete(schema.direccionesConProblemas).where(inArray(schema.direccionesConProblemas.clave, anotadas));
    await db.delete(schema.direccionesFijadas).where(inArray(schema.direccionesFijadas.clave, anotadas));
  }
  await pool.end();
});

describe('el registro de direcciones con problemas', () => {
  it('cuenta las veces y guarda el punto de las fuentes', async () => {
    const { texto, clave } = inventada();
    await registro.registrar({ texto, nivel: 'en_duda', motivo: 'sin_resultado' });
    expect(await fila(clave)).toMatchObject({ veces: 1, nivel: 'en_duda', lat: null, sugeridoPor: null });

    await registro.registrar({ texto: texto.toUpperCase(), nivel: 'aproximada', punto: A, ubicadaComo: `${clave} (aproximada: esquina por la vía que cruza)` });
    expect(await fila(clave)).toMatchObject({ veces: 2, nivel: 'aproximada', lat: A.lat, sugeridoPor: 'fuentes', ubicadaComo: 'esquina por la vía que cruza' });
    expect(await enLaLista(clave)).toMatchObject({ puntoSugerido: A, veces: 2 });
  });

  it('la sugerencia de una persona vale más que la de las fuentes, y la del cliente más que la del conductor', async () => {
    const { texto, clave } = inventada();
    await registro.registrar({ texto, nivel: 'aproximada', punto: A });
    await registro.sugerir(texto, B, 'conductor');
    expect(await fila(clave)).toMatchObject({ lat: B.lat, sugeridoPor: 'conductor' });

    // Se vuelve a pedir: las fuentes no pisan lo del conductor.
    await registro.registrar({ texto, nivel: 'aproximada', punto: A });
    expect(await fila(clave)).toMatchObject({ veces: 2, lat: B.lat, sugeridoPor: 'conductor' });

    await registro.sugerir(texto, C, 'cliente');
    expect(await fila(clave)).toMatchObject({ lat: C.lat, sugeridoPor: 'cliente' });
    await registro.sugerir(texto, B, 'conductor');
    expect(await fila(clave)).toMatchObject({ lat: C.lat, sugeridoPor: 'cliente' });
  });

  it('una sugerencia no crea filas: solo mejora lo que ya está en la lista', async () => {
    const { texto, clave } = inventada();
    await registro.sugerir(texto, B, 'cliente');
    expect(await fila(clave)).toBeUndefined();
  });

  it('sale sola cuando el sistema ya la ubica, y vuelve si deja de ubicarla', async () => {
    const { texto, clave } = inventada();
    await registro.registrar({ texto, nivel: 'en_duda' });
    await registro.registrar({ texto, nivel: 'verificada', punto: A });
    expect((await fila(clave))?.resueltaEn).toBeInstanceOf(Date);
    expect(await enLaLista(clave)).toBeUndefined();

    await registro.registrar({ texto, nivel: 'en_duda' });
    expect(await fila(clave)).toMatchObject({ veces: 2, resueltaEn: null });
    expect(await enLaLista(clave)).toBeDefined();
  });

  it('descartada no vuelve aunque se pida otra vez, y queda en la bitácora', async () => {
    const { texto, clave } = inventada();
    await registro.registrar({ texto, nivel: 'en_duda' });
    const id = (await fila(clave))!.id;
    await registro.descartar(id, OPERADORA);
    expect(await enLaLista(clave)).toBeUndefined();
    expect(bitacora.some((b) => b.action === 'Descartó una dirección con problemas' && b.entityId === clave)).toBe(true);

    await registro.registrar({ texto, nivel: 'en_duda' });
    expect(await enLaLista(clave)).toBeUndefined();
  });
});

describe('recogidas lejos del punto de una dirección que el sistema ubica bien', () => {
  const lejos = (texto: string, conductor: string, punto: Point = B) =>
    (registro as unknown as { recogidaLejos(t: string, p: Point, c: string, r: string): Promise<void> }).recogidaLejos(texto, punto, conductor, UNA_CARRERA);
  // No hace falta una carrera de verdad: la columna admite nulo si la carrera no existe… pero tiene llave foránea.
  let UNA_CARRERA: string;

  beforeAll(async () => {
    const [ride] = await db.select({ id: schema.rides.id }).from(schema.rides).limit(1);
    if (!ride) throw new Error('Hace falta al menos una carrera en la base de desarrollo');
    UNA_CARRERA = ride.id;
  });

  it('un solo conductor no la manda a la lista; dos distintos, sí', async () => {
    const { texto, clave } = inventada();
    await lejos(texto, 'conductor-1');
    await lejos(texto, 'conductor-1');
    expect(await fila(clave)).toMatchObject({ nivel: 'recogida_lejos', conductoresLejos: ['conductor-1'], veces: 2 });
    expect(await enLaLista(clave)).toBeUndefined();

    await lejos(texto, 'conductor-2', C);
    expect(await enLaLista(clave)).toMatchObject({ nivel: 'recogida_lejos', conductoresLejos: 2, puntoSugerido: C, sugeridoPor: 'conductor' });
  });

  it('que el sistema la siga ubicando con precisión no la saca: de eso se trata', async () => {
    const { texto, clave } = inventada();
    await lejos(texto, 'conductor-1');
    await lejos(texto, 'conductor-2');
    await registro.registrar({ texto, nivel: 'confiable', punto: A });
    expect(await enLaLista(clave)).toBeDefined();
  });

  it('si la dirección ya está en la lista por no ubicarse, no se toca', async () => {
    const { texto, clave } = inventada();
    await registro.registrar({ texto, nivel: 'en_duda' });
    await lejos(texto, 'conductor-1');
    expect(await fila(clave)).toMatchObject({ nivel: 'en_duda', conductoresLejos: [] });
  });

  it('guardada por la oficina sale de la lista, y la cuenta de conductores empieza de nuevo', async () => {
    const { texto, clave } = inventada();
    await lejos(texto, 'conductor-1');
    await lejos(texto, 'conductor-2');
    await fijadas.guardar({ texto, point: B, confirmado: true }, OPERADORA);
    expect(await enLaLista(clave)).toBeUndefined();

    await lejos(texto, 'conductor-3');
    expect(await fila(clave)).toMatchObject({ conductoresLejos: ['conductor-3'], veces: 1, resueltaEn: null });
    expect(await enLaLista(clave)).toBeUndefined();
  });
});

describe('direcciones guardadas por la oficina', () => {
  it('guardar la saca de la lista y desde ahí se ubica con ese punto, escrita como sea', async () => {
    const { texto, clave } = inventada();
    segunLasFuentes = null;
    await registro.registrar({ texto, nivel: 'en_duda' });
    const guardada = await fijadas.guardar({ texto, point: B, nota: 'Portón verde' }, OPERADORA);
    expect(guardada).toMatchObject({ direccion: clave, point: B, nota: 'Portón verde', guardadaPorNombre: 'Operadora de prueba' });
    expect(await enLaLista(clave)).toBeUndefined();
    expect((await fijadas.buscar(texto.toLowerCase().replace('calle', 'cll')))?.point).toEqual(B);
    expect((await fijadas.listar()).some((f) => f.id === guardada.id)).toBe(true);
  });

  it('guardar otra vez la misma dirección le corrige el punto: nunca hay dos', async () => {
    const { texto, clave } = inventada();
    const una = await fijadas.guardar({ texto, point: A }, OPERADORA);
    const otra = await fijadas.guardar({ texto: `${texto} casa azul`, point: B }, OPERADORA);
    expect(otra.id).toBe(una.id);
    expect((await fijadas.buscar(texto))?.point).toEqual(B);
    expect(bitacora.some((b) => b.action === 'Corrigió una dirección guardada' && b.entityId === clave)).toBe(true);
  });

  it('a más de 300 m de las fuentes avisa, y con la confirmación guarda', async () => {
    const { texto } = inventada();
    segunLasFuentes = A;
    // B queda a unos 640 m de A.
    await expect(fijadas.guardar({ texto, point: B }, OPERADORA)).rejects.toMatchObject({ code: 'FAR_FROM_SOURCES' });
    expect(await fijadas.buscar(texto)).toBeNull();
    await fijadas.guardar({ texto, point: B, confirmado: true }, OPERADORA);
    expect((await fijadas.buscar(texto))?.point).toEqual(B);
    segunLasFuentes = null;
  });

  it('cerca de las fuentes guarda sin avisar', async () => {
    const { texto } = inventada();
    segunLasFuentes = { lat: B.lat + 0.0005, lng: B.lng };
    await fijadas.guardar({ texto, point: B }, OPERADORA);
    expect(await fijadas.buscar(texto)).not.toBeNull();
    segunLasFuentes = null;
  });

  it('un punto fuera del área de servicio no se guarda', async () => {
    const { texto } = inventada();
    dentro = false;
    await expect(fijadas.guardar({ texto, point: B }, OPERADORA)).rejects.toMatchObject({ code: 'OUT_OF_COVERAGE' });
    dentro = true;
    expect(await fijadas.buscar(texto)).toBeNull();
  });

  it('lo que no identifica un sitio no se guarda', async () => {
    await expect(fijadas.guardar({ texto: 'casa', point: B }, OPERADORA)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('quitarla la devuelve a las fuentes, y queda en la bitácora', async () => {
    const { texto, clave } = inventada();
    const guardada = await fijadas.guardar({ texto, point: B }, OPERADORA);
    await fijadas.quitar(guardada.id, OPERADORA);
    expect(await fijadas.buscar(texto)).toBeNull();
    expect(bitacora.some((b) => b.action === 'Quitó una dirección guardada' && b.entityId === clave)).toBe(true);
    await expect(fijadas.quitar(guardada.id, OPERADORA)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
