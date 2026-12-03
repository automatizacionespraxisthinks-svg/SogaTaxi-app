import 'dotenv/config';
import { Pool } from 'pg';

/**
 * El histórico del recorrido se guarda por distancia (02/12/2026).
 *
 * El teléfono manda la ubicación cada dos segundos. Antes se guardaba una
 * cada 30 s con el taxi libre: a 30 km/h, un punto cada 250 metros, y la
 * línea del rastreo cortaba las manzanas. Ahora, andando, queda un punto
 * cada 20 metros; quieto, sigue quedando solo el de cada 30 s.
 *
 * Con la API corriendo (y `POSITION_SAMPLE_DISTANCE_METERS` en 20):
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-guardado-por-distancia.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const CONDUCTOR = { code: '103', plate: 'SVM903' };
const CODIGO = 'SG4821';
const INICIO = { lat: 5.7148, lng: -72.9279 };
/** `m` metros al norte del inicio. */
const alNorte = (m: number) => ({ lat: INICIO.lat + m / 111_320, lng: INICIO.lng });

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

let fallos = 0;
function assert(ok: boolean, que: string, detalle?: unknown): void {
  console.log(`  ${ok ? '✓' : '✗'} ${que}`);
  if (!ok) {
    fallos += 1;
    if (detalle !== undefined) console.log('    ', JSON.stringify(detalle).slice(0, 400));
  }
}

async function call(path: string, o: { method?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    json = { raw: t };
  }
  return { status: r.status, body: json };
}

async function main(): Promise<void> {
  const entrada = await call('/v1/auth/driver', {
    body: { code: CONDUCTOR.code, plate: CONDUCTOR.plate, pin: CODIGO, device: 'prueba', install: 'guardado-por-distancia' },
  });
  assert(entrada.status < 400, `el conductor ${CONDUCTOR.code} entra`, entrada.body);
  const token = entrada.body.token as string;
  await call('/v1/driver/shift/close', { method: 'POST', token });
  const abre = await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
  assert(abre.status < 400, 'abre turno', abre.body);

  const { rows: turno } = await pool.query<{ id: string }>(
    `select s.id from driver_shifts s join drivers d on d.id = s.driver_id where d.code = $1 and s.ended_at is null`,
    [CONDUCTOR.code],
  );
  const shiftId = turno[0]!.id;
  const guardadas = async () =>
    (
      await pool.query<{ lat: number; lng: number }>('select lat, lng from driver_positions where shift_id = $1 order by recorded_at', [shiftId])
    ).rows;
  const mandar = (m: number, accuracyMeters = 6) => call('/v1/driver/position', { token, body: { point: alNorte(m), accuracyMeters } });

  try {
    console.log('\n1. Quieto: muchas lecturas seguidas, una sola guardada');
    for (let i = 0; i < 8; i += 1) await mandar(i % 2 === 0 ? 0 : 3);
    assert((await guardadas()).length === 1, 'ocho lecturas en el mismo sitio dejan un punto', (await guardadas()).length);

    console.log('\n2. Andando: 300 metros de a 5 metros, sin esperar los 30 segundos');
    for (let m = 5; m <= 300; m += 5) await mandar(m);
    const puntos = await guardadas();
    // De a 5 metros, el primero que pasa de 20 cae en 20 o en 25 según el redondeo: entre 13 y 16 puntos.
    assert(puntos.length >= 13 && puntos.length <= 16, `quedan ${puntos.length} puntos (antes habría quedado 1)`, puntos.length);
    const saltos = puntos.slice(1).map((p, i) => Math.round((p.lat - puntos[i]!.lat) * 111_320));
    assert(Math.max(...saltos) <= 25, `ninguno a más de 25 metros del anterior (el mayor, ${Math.max(...saltos)} m)`, saltos);
    assert(Math.min(...saltos) >= 20, `ni a menos de 20 (el menor, ${Math.min(...saltos)} m)`, saltos);

    console.log('\n3. Un GPS impreciso no cuenta como movimiento');
    const antes = (await guardadas()).length;
    await mandar(330, 60);
    assert((await guardadas()).length === antes, 'a 30 metros con 60 de error: no se guarda');
    await mandar(1500, 400);
    assert((await guardadas()).length === antes, 'un salto con 400 de error: tampoco');
    await mandar(325, 6);
    assert((await guardadas()).length === antes + 1, 'la siguiente lectura buena, a más de 20 metros, sí');

    console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} comprobación(es) fallaron.`);
  } finally {
    await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.query('delete from driver_positions where shift_id = $1', [shiftId]);
    await pool.end();
  }
  process.exit(fallos === 0 ? 0 : 1);
}

void main();
