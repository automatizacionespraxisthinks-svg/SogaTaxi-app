import 'dotenv/config';
import { Pool } from 'pg';
import { CENTRO } from './coordenadas';

/**
 * Volver a buscar una carrera que nadie tomó (despacho por turnos,
 * 12/12/2026).
 *
 * Antes fallaba con un 500: las ofertas son únicas por carrera + conductor +
 * oleada + intento, y volver a ofrecerla al mismo conductor chocaba con el
 * índice. Ahora cada vuelta de la búsqueda es un intento propio. Se comprueba:
 *
 *  1. un solo conductor lejos: le llega por «los más cercanos»; no contesta,
 *     y la vuelta siguiente se la vuelve a ofrecer, sin 500 y sin pasar por
 *     «sin asignar»;
 *  2. si la rechaza, ya no se le vuelve a ofrecer en las vueltas siguientes;
 *  3. una carrera vieja que quedó «sin asignar» (de antes del cambio) la
 *     relanza sola la pasada de cada minuto, y busca por turnos.
 *
 * Tarda un par de minutos: espera vueltas reales.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-relanzar.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;

const CONDUCTOR = { code: '101', plate: 'UBP472' };
const APARTADOS = [
  { code: '102', plate: 'TQR118' },
  { code: '103', plate: 'SVM903' },
];
const PIN = 'SG4821';

const CERCA = { lat: 5.7158, lng: -72.9269 };
/** Unos 19 km al norte: solo la ronda final llega hasta aquí. */
const LEJOS = { lat: 5.95, lng: -72.9279 };

interface Oferta { wave: number; intento: number; driverId: string; response: string }
interface Entrada { wave: number; intento?: number; candidates: number }
interface Detalle {
  status: string;
  cancelledBy?: string | null;
  cancelCode?: string | null;
  waveLog: Entrada[];
  offers: Oferta[];
  intentoDespacho: number;
  history: { toStatus: string; note?: string | null; actor?: string }[];
}


async function call(
  path: string,
  o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey && API_KEY) headers['x-api-key'] = API_KEY;
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  let body: Record<string, unknown> = {};
  try { body = t ? JSON.parse(t) : {}; } catch { body = { raw: t }; }
  return { status: r.status, body };
}

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (!cond) {
    console.error(`  x ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ok ${msg}`);
}

async function entrar(q: { code: string; plate: string }): Promise<string> {
  const r = await call('/v1/auth/driver', {
    method: 'POST',
    body: { code: q.code, plate: q.plate, pin: PIN, device: 'prueba', install: `relanzar-${q.code}` },
  });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

const detalle = async (id: string) => (await call(`/v1/rides/${id}`, { apiKey: true })).body as unknown as Detalle;

/** Espera hasta que `cond` se cumpla, o vence el plazo. */
async function esperarQue(id: string, cond: (d: Detalle) => boolean, segundos: number): Promise<Detalle> {
  const limite = Date.now() + segundos * 1000;
  let d = await detalle(id);
  while (!cond(d) && Date.now() < limite) {
    await new Promise((r) => setTimeout(r, 1000));
    d = await detalle(id);
  }
  return d;
}

const pendientes = (d: Detalle) => d.offers.filter((o) => o.response === 'pending');

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pasala como argumento o en TAX_API_KEY.');
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const creadas: string[] = [];
  let token = '';
  try {
    console.log('\n0. Un solo conductor en turno, lejos');
    for (const otro of APARTADOS) {
      await call('/v1/driver/shift/close', { method: 'POST', token: await entrar(otro) });
    }
    token = await entrar(CONDUCTOR);
    await call('/v1/driver/shift/close', { method: 'POST', token });
    await call('/v1/driver/shift/open', { method: 'POST', token, body: { plate: CONDUCTOR.plate } });
    await call('/v1/driver/position', { method: 'POST', token, body: { point: LEJOS } });

    const pedir = async () => {
      const r = await call('/v1/rides', {
        method: 'POST',
        apiKey: true,
        body: { customerPhone: `+5730${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: 'Carrera 21 # 24-18', point: CENTRO }, passengers: 1 },
      });
      assert(r.status < 400, 'carrera creada', r.body);
      creadas.push((r.body as { id: string }).id);
      return (r.body as { id: string }).id;
    };
    const id = await pedir();

    /* ---------------------------------------------------------------- 1 */
    console.log('\n1. No contesta: la vuelta siguiente se la vuelve a ofrecer');
    let d = await esperarQue(id, (x) => pendientes(x).length > 0, 40);
    const primera = pendientes(d)[0];
    assert(primera?.wave === 4, `le llega por «los más cercanos» (intento ${primera?.intento})`, d.offers);
    d = await esperarQue(id, (x) => pendientes(x).some((o) => o.intento > primera!.intento), 90);
    const segunda = pendientes(d).find((o) => o.intento > primera!.intento);
    assert(Boolean(segunda), `la vuelta siguiente se la ofrece otra vez (intento ${segunda?.intento})`, d.offers);
    assert(d.offers.filter((o) => o.intento === primera!.intento).every((o) => o.response !== 'pending'), '  y la oferta anterior ya no sigue viva');
    assert(!d.history.some((h) => h.toStatus === 'UNASSIGNED'), '  sin pasar nunca por «sin asignar»', d.history);

    /* ---------------------------------------------------------------- 2 */
    console.log('\n2. Si la rechaza, no se le vuelve a ofrecer');
    const rechazo = await call(`/v1/driver/rides/${id}/reject`, { method: 'POST', token, body: {} });
    assert(rechazo.status < 400, 'la rechaza', rechazo.body);
    const tras = (await detalle(id)).intentoDespacho;
    d = await esperarQue(id, (x) => x.intentoDespacho >= tras + 2 || pendientes(x).length > 0, 75);
    assert(d.intentoDespacho >= tras + 1, `la búsqueda sigue dando vueltas (intento ${d.intentoDespacho})`);
    assert(pendientes(d).length === 0, '  y a él no le llega más', d.offers);
    await call(`/v1/rides/${id}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Fin del caso 2' } });

    /* ---------------------------------------------------------------- 3 */
    console.log('\n3. Una «sin asignar» vieja la relanza sola la pasada de cada minuto');
    await call('/v1/driver/position', { method: 'POST', token, body: { point: CERCA } });
    const vieja = await pedir();
    await esperarQue(vieja, (x) => x.offers.length > 0, 40);
    await pool.query(
      `update ride_offers set response = 'expired', responded_at = now() where ride_id = $1 and response = 'pending'`,
      [vieja],
    );
    await pool.query(
      `update rides set status = 'UNASSIGNED', despacho_turnos = null, updated_at = now() - interval '2 hours' where id = $1`,
      [vieja],
    );
    d = await esperarQue(vieja, (x) => x.status !== 'UNASSIGNED' && pendientes(x).length > 0, 80);
    assert(d.status !== 'UNASSIGNED', `sale de «sin asignar» sola (${d.status})`);
    assert(d.history.some((h) => h.note?.startsWith('Relanzamiento automático')), '  y la bitácora dice que la relanzó el sistema');
    const busca = (await pool.query(`select despacho_turnos is not null as b from rides where id = $1`, [vieja])).rows[0]?.b === true;
    assert(busca, '  buscando por turnos');
    assert(pendientes(d).length > 0, '  y la oferta le llega al conductor', d.offers);

    console.log('\nok Volver a buscar funciona con el despacho por turnos\n');
  } finally {
    for (const id of creadas) await call(`/v1/rides/${id}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Fin de la prueba' } });
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.end();
  }
}

main().catch((e) => {
  console.error('\nLa prueba falló:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
