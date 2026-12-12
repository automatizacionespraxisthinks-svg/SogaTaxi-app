import 'dotenv/config';
import { CENTRO } from './coordenadas';

/**
 * El recorrido de la búsqueda, tal como se ve desde el panel (despacho por
 * turnos, 12/12/2026).
 *
 * El caso es el de las pruebas con un solo teléfono: un conductor en turno,
 * pero lejos, fuera de los 3 km hasta donde llega la cercanía. Al lado, el
 * turno y la cercanía no lo encuentran, así que sin «los más cercanos» no
 * habría forma de ver un aviso llegando de verdad.
 *
 * Lo que se comprueba:
 *
 *  - que la cercanía quede registrada aunque no halle a nadie, y pase al
 *    instante, sin esperar el reloj;
 *  - que, no habiendo nadie en 3 km, se avise al más cercano que haya y él
 *    pueda aceptarla (26/11/2026).
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-oleadas.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;

const CONDUCTOR = { code: '101', plate: 'UBP472' };
const APARTADOS = [
  { code: '102', plate: 'TQR118' },
  { code: '103', plate: 'SVM903' },
];
const PIN = 'SG4821';

/** Unos 19 km al norte: fuera de los 3 km de la cercanía. */
const LEJOS = { lat: 5.95, lng: -72.9279 };

interface WaveLogEntry {
  wave: number;
  startedAt: string;
  expiresAt: string | null;
  radiusKm: number | null;
  candidates: number;
  sinGps?: number;
  masCercanos?: boolean;
  etapa?: string;
  radioM?: number;
}

interface Json { [k: string]: unknown }

async function call(
  path: string,
  o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {},
): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey && API_KEY) headers['x-api-key'] = API_KEY;
  const r = await fetch(`${BASE}${path}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  let body: Json = {};
  try { body = t ? (JSON.parse(t) as Json) : {}; } catch { body = { raw: t }; }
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
    body: { code: q.code, plate: q.plate, pin: PIN, device: 'prueba', install: `oleadas-${q.code}` },
  });
  assert(r.status < 400, `conductor ${q.code} entra`, r.body);
  return (r.body as { token: string }).token;
}

/** Espera a que el registro llegue a la etapa `n` (4: los más cercanos). */
async function esperarOleadas(rideId: string, n: number) {
  for (let i = 0; i < 40; i++) {
    const d = (await call(`/v1/rides/${rideId}`, { apiKey: true })).body as {
      status: string; waveLog: WaveLogEntry[]; offers: { wave: number; driverId: string; response: string }[];
    };
    if ((d.waveLog ?? []).some((x) => x.wave >= n)) return d;
    await new Promise((r) => setTimeout(r, 250));
  }
  return (await call(`/v1/rides/${rideId}`, { apiKey: true })).body as {
    status: string; waveLog: WaveLogEntry[]; offers: { wave: number; driverId: string; response: string }[];
  };
}

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pasala como argumento o en TAX_API_KEY.');
    process.exitCode = 1;
    return;
  }

  console.log('\n0. Un solo conductor en turno, lejos del punto');
  const activas = await call('/v1/rides?status=ASSIGNED,DRIVER_ARRIVED,IN_PROGRESS,NOTIFIED,PENDING', { apiKey: true });
  for (const v of Array.isArray(activas.body) ? (activas.body as { id: string }[]) : []) {
    await call(`/v1/rides/${v.id}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Limpieza' } });
  }
  for (const otro of APARTADOS) {
    const t = await entrar(otro);
    await call('/v1/driver/shift/close', { method: 'POST', token: t });
  }
  const token = await entrar(CONDUCTOR);
  await call('/v1/driver/shift/close', { method: 'POST', token });
  await call('/v1/driver/shift/open', { method: 'POST', token, body: { plate: CONDUCTOR.plate } });
  const pos = await call('/v1/driver/position', { method: 'POST', token, body: { point: LEJOS } });
  assert(pos.status < 400, 'el conductor reporta su posicion a unos 19 km', pos.body);

  console.log('\n1. Se pide una carrera en el centro');
  const creada = await call('/v1/rides', {
    method: 'POST',
    apiKey: true,
    body: { customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: 'Carrera 21 # 24-18', point: CENTRO }, passengers: 1 },
  });
  assert(creada.status < 400, 'carrera creada', creada.body);
  const rideId = (creada.body as { id: string }).id;

  // «Los más cercanos» sale porque en 3 km no había a quién avisar.
  const d = await esperarOleadas(rideId, 4);

  console.log('\n2. La cercanía queda registrada aunque no halle a nadie');
  const cerca = d.waveLog.filter((x) => x.etapa === 'cercania');
  assert(cerca.length > 0, 'la cercanía quedó en el registro', d.waveLog);
  assert(cerca.every((x) => x.candidates === 0), `  y no encontró a nadie hasta ${cerca.at(-1)?.radioM ?? '?'} m`);
  assert(cerca.every((x) => x.expiresAt === null), '  y pasó al instante, sin esperar el reloj');

  {
    console.log('\n3. Sin nadie en 3 km, se avisa al más cercano que haya (26/11/2026)');
    const final = d.waveLog.find((x) => x.wave === 4);
    assert(Boolean(final) && final!.etapa === 'mas_cercanos', '«los más cercanos» quedó en el registro', d.waveLog);
    assert(final!.candidates === 1, `  con ${final!.candidates} conductor: el que está a 19 km`);

    const oferta = d.offers.find((o) => o.wave === 4);
    assert(oferta?.response === 'pending', 'el conductor lejano tiene la oferta pendiente');

    const aceptar = await call(`/v1/driver/rides/${rideId}/accept`, { method: 'POST', token });
    assert(aceptar.status < 400, 'y puede aceptarla', aceptar.body);
    const tras = (await call(`/v1/rides/${rideId}`, { apiKey: true })).body as { status: string };
    assert(tras.status === 'ASSIGNED', 'la carrera queda asignada');
  }

  console.log('\n4. Limpieza');
  await call(`/v1/rides/${rideId}/cancel`, { method: 'POST', apiKey: true, body: { reason: 'Fin de la prueba' } });
  await call('/v1/driver/shift/close', { method: 'POST', token });
  console.log('  carrera cancelada y turno cerrado');

  console.log('\nok La búsqueda queda registrada de punta a punta\n');
}

main().catch((e) => {
  console.error('\nLa prueba fallo:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
