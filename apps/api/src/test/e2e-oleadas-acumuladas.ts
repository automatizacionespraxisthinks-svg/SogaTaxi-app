import 'dotenv/config';
import { createHash } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { and, eq, isNull } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import * as schema from '../db/schema';

/**
 * Nadie en el radio se queda fuera (prueba de producción del 3/11/2026, con
 * varios taxis en el mismo punto; despacho por turnos desde el 12/12/2026).
 *
 *  1. Un conductor con el GPS viejo —teléfono bloqueado— recibe la carrera
 *     igual que los que lo tienen al día, mientras no pase del tope de
 *     «posición» de los ajustes.
 *  5. Lo que no se ubica sale del punto de partida que elige la oficina.
 *
 * (Los casos 2 a 4 eran de las rondas que se quitaron; lo equivalente del
 * despacho por turnos está en e2e-turnos.ts.)
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-oleadas-acumuladas.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const PIN = 'SG4821';
const CONDUCTORES = [
  { code: '101', plate: 'UBP472' },
  { code: '102', plate: 'TQR118' },
  { code: '103', plate: 'SVM903' },
];
/** Los tres en el mismo punto, a unos 300 m del centro de la zona. */
const PUNTO = { lat: 5.7151, lng: -72.9307 };
const RECOGIDA = { lat: 5.7148, lng: -72.9279 };
const TOKEN_OFICINA = 'token-prueba-oleadas-acumuladas';
const OFICINA_ID = '01a20000-0000-7000-8000-00000000c001';

interface Json {
  [k: string]: unknown;
}

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ✓ ${msg}`);
}

async function call(
  path: string,
  o: { method?: string; body?: unknown; token?: string; apiKey?: boolean; oficina?: boolean } = {},
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey && API_KEY) headers['x-api-key'] = API_KEY;
  if (o.oficina) headers.cookie = `tax_session=${TOKEN_OFICINA}`;
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  return { status: r.status, body: t ? (JSON.parse(t) as Json) : {} };
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const telefono = () => `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL ?? 'postgres://tax:tax_dev_password@localhost:55432/tax',
    max: 2,
  });
  const db = drizzle(pool, { schema, casing: 'snake_case' });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379');

  const [centro] = await db.select().from(schema.zones).where(eq(schema.zones.name, 'Centro')).limit(1);
  if (!centro) throw new Error('No está la zona Centro de la siembra');
  let ajustesOriginales: unknown;
  const creadas: string[] = [];
  const tokens: string[] = [];

  /** Las ofertas de la carrera, de la base: lo que de verdad decide quién puede aceptar. */
  const ofertas = async (rideId: string) =>
    db
      .select({
        driverId: schema.rideOffers.driverId,
        wave: schema.rideOffers.wave,
        response: schema.rideOffers.response,
        expiresAt: schema.rideOffers.expiresAt,
      })
      .from(schema.rideOffers)
      .where(eq(schema.rideOffers.rideId, rideId));

  try {
    /* Una sesión de oficina para cambiar las oleadas, y nadie más en turno. */
    await db.delete(schema.sessions).where(eq(schema.sessions.userId, OFICINA_ID));
    await db.delete(schema.users).where(eq(schema.users.id, OFICINA_ID));
    await db.insert(schema.users).values({
      id: OFICINA_ID,
      email: 'prueba-oleadas-acumuladas@sogataxi.local',
      name: 'Prueba Oleadas',
      passwordHash: 'x',
      role: 'administrador',
      totpEnabled: true,
    });
    await db.insert(schema.sessions).values({
      id: uuidv7(),
      userId: OFICINA_ID,
      tokenHash: createHash('sha256').update(TOKEN_OFICINA).digest('hex'),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const activas = await call('/v1/rides?status=ASSIGNED,DRIVER_ARRIVED,IN_PROGRESS,NOTIFIED,PENDING', { apiKey: true });
    for (const v of Array.isArray(activas.body) ? (activas.body as unknown as { id: string }[]) : []) {
      await call(`/v1/rides/${v.id}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Limpieza' } });
    }
    await db.update(schema.driverShifts).set({ endedAt: new Date() }).where(isNull(schema.driverShifts.endedAt));

    for (const c of CONDUCTORES) {
      const r = await call('/v1/auth/driver', {
        method: 'POST',
        body: { code: c.code, plate: c.plate, pin: PIN, device: 'prueba', install: `acumuladas-${c.code}` },
      });
      assert(r.status < 400, `conductor ${c.code} entra`, r.body);
      const token = (r.body as { token: string }).token;
      tokens.push(token);
      await call('/v1/driver/shift/close', { method: 'POST', token });
      const turno = await call('/v1/driver/shift/open', { method: 'POST', token, body: { plate: c.plate } });
      assert(turno.status < 400, `  abre turno`, turno.body);
      await call('/v1/driver/position', { method: 'POST', token, body: { point: PUNTO } });
    }
    const ids = await Promise.all(
      CONDUCTORES.map(async (c) => (await db.select({ id: schema.drivers.id }).from(schema.drivers).where(eq(schema.drivers.code, c.code)))[0]!.id),
    );

    /* -------------------------------------------------------------- 1 */
    console.log('\n1. Con el GPS viejo también recibe la carrera');
    ajustesOriginales = (await call('/v1/admin/dispatch', { oficina: true })).body;
    const cambio = await call('/v1/admin/dispatch', {
      method: 'PATCH',
      oficina: true,
      body: { ...(ajustesOriginales as object), posicionMaximaMin: 30 },
    });
    assert(cambio.status < 400, 'una posición de hasta 30 minutos todavía cuenta', cambio.body);

    // Dos con la última posición de hace cinco minutos: el teléfono bloqueado.
    const haceCinco = String(Date.now() - 5 * 60_000);
    await redis.hset(`driver:${ids[1]}:meta`, 'at', haceCinco);
    await redis.hset(`driver:${ids[2]}:meta`, 'at', haceCinco);

    const uno = await call('/v1/rides', {
      method: 'POST',
      apiKey: true,
      body: { customerPhone: telefono(), pickup: { text: 'Carrera 14 # 23-10', point: RECOGIDA }, passengers: 1 },
    });
    assert(uno.status < 400, 'carrera creada', uno.body);
    const r1 = uno.body.id as string;
    creadas.push(r1);
    // Están a unos 300 m: la cercanía los alcanza en su segundo o tercer paso.
    let o1 = await ofertas(r1);
    for (let i = 0; i < 160 && o1.length < 3; i++) {
      await dormir(250);
      o1 = await ofertas(r1);
    }
    assert(o1.length === 3, `la cercanía avisa a los tres, no solo al del GPS reciente (avisó a ${o1.length})`, o1);
    await call(`/v1/rides/${r1}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Fin del caso 1' } });

    /* -------------------------------------------------------------- 5 */
    console.log('\n5. Lo que no se ubica sale del punto de partida que elige la oficina');
    const sinUbicar = async () => {
      const r = await call('/v1/rides', {
        method: 'POST',
        apiKey: true,
        body: { customerPhone: telefono(), pickup: { text: 'Donde la señora Rosa, subiendo por el camino de tierra' } },
      });
      creadas.push(r.body.id as string);
      await call(`/v1/rides/${r.body.id as string}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Caso 5' } });
      return r.body as { pickupSource: string; zoneId: string };
    };
    const enCentro = await sinUbicar();
    assert(enCentro.pickupSource === 'sin_ubicar', 'una dirección que no se ubica queda sin ubicar', enCentro);
    assert(enCentro.zoneId === centro.id, '  y sale del Centro, que es el punto de partida', enCentro.zoneId);

    const [lago] = await db.select().from(schema.zones).where(eq(schema.zones.name, 'Lago Sochagota')).limit(1);
    if (lago) {
      const elegir = await call(`/v1/admin/zones/${lago.id}`, { method: 'PATCH', oficina: true, body: { esReferencia: true } });
      assert(elegir.status < 400, 'la oficina elige otra zona', elegir.body);
      const marcadas = await db.select({ name: schema.zones.name }).from(schema.zones).where(eq(schema.zones.esReferencia, true));
      assert(marcadas.length === 1 && marcadas[0]!.name === 'Lago Sochagota', '  y queda una sola marcada', marcadas);
      assert((await sinUbicar()).zoneId === lago.id, '  y desde ese momento salen de ahí');
      await call(`/v1/admin/zones/${centro.id}`, { method: 'PATCH', oficina: true, body: { esReferencia: true } });
      assert((await sinUbicar()).zoneId === centro.id, 'de vuelta al Centro');
    }

    console.log('\n✓ Nadie en el radio se queda fuera por el GPS viejo, y lo que no se ubica sale del punto de partida\n');
  } finally {
    for (const id of creadas) {
      await call(`/v1/rides/${id}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Fin de la prueba' } });
    }
    if (ajustesOriginales) {
      await call('/v1/admin/dispatch', { method: 'PATCH', oficina: true, body: ajustesOriginales });
    }
    if (centro.esReferencia) {
      await call(`/v1/admin/zones/${centro.id}`, { method: 'PATCH', oficina: true, body: { esReferencia: true } });
    }
    for (const token of tokens) await call('/v1/driver/shift/close', { method: 'POST', token });
    await db.delete(schema.sessions).where(eq(schema.sessions.userId, OFICINA_ID));
    await db.delete(schema.users).where(and(eq(schema.users.id, OFICINA_ID)));
    redis.disconnect();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
