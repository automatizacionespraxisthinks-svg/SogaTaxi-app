import 'dotenv/config';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';

/**
 * Lo que el panel sabe de la entrega de una oferta, contra la API de verdad
 * (30/11/2026). Un conductor sin avisos web —como todos los de la aplicación
 * de Android— salía «Sin avisos activos» aunque la oferta le sonara:
 *
 *  1. Con la aplicación conectada y sin avisos web, la oferta queda como
 *     «salió por la aplicación» (`solo_app`), no como «sin dispositivo».
 *  2. La aplicación confirma el recibido con lo que llegó en la oferta, y
 *     queda la hora.
 *  3. Sin aplicación conectada ni avisos, sí queda «sin dispositivo».
 *  4. Si la aplicación vuelve y lee la oferta pendiente, queda recibida.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-entrega-oferta.ts <clave>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const CONDUCTOR = { code: '103', plate: 'SVM903' };
const PIN = 'SG4821';
const CENTRO = { lat: 5.7148, lng: -72.9279 };

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (!cond) {
    console.error(`  x ${msg}`);
    if (ctx !== undefined) console.error('    ', JSON.stringify(ctx));
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ok ${msg}`);
}

async function call(path: string, o: { method?: string; body?: unknown; token?: string; apiKey?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.apiKey) headers['x-api-key'] = API_KEY!;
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

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hasta<T>(leer: () => Promise<T | undefined | null>, veces = 60): Promise<T | undefined> {
  for (let i = 0; i < veces; i++) {
    const v = await leer();
    if (v) return v;
    await esperar(250);
  }
  return undefined;
}

async function pedirCarrera(): Promise<string> {
  const r = await call('/v1/rides', {
    apiKey: true,
    body: {
      customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      customerName: 'Prueba de entrega',
      pickup: { text: 'Carrera 21 # 24-18', point: CENTRO },
      vehicleType: 'sedan',
      passengers: 1,
    },
  });
  assert(r.status === 201, `carrera creada (HTTP ${r.status})`, r.body);
  const cuerpo = r.body as { id?: string; ride?: { id: string } };
  return cuerpo.id ?? cuerpo.ride!.id;
}

async function ofertaDe(rideId: string, driverId: string) {
  const { rows } = await pool.query<{ id: string; aviso: string | null; recibida_at: Date | null }>(
    'select id, aviso, recibida_at from ride_offers where ride_id = $1 and driver_id = $2 order by sent_at desc limit 1',
    [rideId, driverId],
  );
  return rows[0];
}

async function main(): Promise<void> {
  if (!API_KEY) throw new Error('Falta la clave de API');
  let token = '';
  let socket: Socket | undefined;
  const { rows } = await pool.query<{ id: string }>('select id from drivers where code = $1', [CONDUCTOR.code]);
  const driverId = rows[0]!.id;

  try {
    const entrada = await call('/v1/auth/driver', {
      body: { code: CONDUCTOR.code, plate: CONDUCTOR.plate, pin: PIN, device: 'prueba', install: 'entrega-103' },
    });
    assert(entrada.status < 400, 'el conductor entra', entrada.body);
    token = (entrada.body as { token: string }).token;
    // Como la aplicación de Android: ningún celular suyo con avisos web.
    await pool.query('update driver_devices set push_subscription = null where driver_id = $1', [driverId]);
    await call('/v1/driver/shift/close', { method: 'POST', token });
    const turno = await call('/v1/driver/shift/open', { token, body: { plate: CONDUCTOR.plate } });
    assert(turno.status < 400, 'abre turno', turno.body);
    await call('/v1/driver/position', { token, body: { point: CENTRO } });

    console.log('1. Aplicación conectada, sin avisos web');
    const ofertas: { rideId: string; offerId?: string; firma?: string }[] = [];
    socket = io(`${BASE}/rt`, { auth: { token }, transports: ['websocket'] });
    socket.on('ride:offer', (o: { rideId: string; offerId?: string; firma?: string }) => ofertas.push(o));
    await hasta(async () => socket!.connected);
    assert(socket.connected, 'el socket conecta');

    const rideA = await pedirCarrera();
    const porSocket = await hasta(async () => ofertas.find((o) => o.rideId === rideA));
    assert(Boolean(porSocket?.offerId && porSocket?.firma), 'la oferta llega por el socket con su acuse', porSocket);
    const anotadaA = await hasta(async () => {
      const o = await ofertaDe(rideA, driverId);
      return o?.aviso ? o : undefined;
    });
    assert(anotadaA?.aviso === 'solo_app', 'queda como «salió por la aplicación», no «sin dispositivo»', anotadaA);
    assert(anotadaA?.recibida_at === null, 'y todavía sin confirmar');

    /*
     * 1b. Sin confirmar, le vuelve a llegar por el socket (04/12/2026: a la
     * aplicación de Android, sin avisos web, antes no le llegaba nada). Con
     * el despacho por turnos (12/12/2026) la vuelve a recibir en el paso
     * siguiente: como recordatorio de la misma oferta, o como oferta nueva.
     */
    console.log('1b. Sin confirmar: le vuelve a llegar por el socket');
    const lanzada = Date.now();
    const reenviada = await hasta(
      async () => (ofertas.filter((o) => o.rideId === rideA).length >= 2 ? true : undefined),
      150,
    );
    const segundos = (Date.now() - lanzada) / 1000;
    assert(Boolean(reenviada), `la carrera vuelve a llegar por el socket (${segundos.toFixed(1)} s)`);
    const ultima = ofertas.filter((o) => o.rideId === rideA).at(-1)!;
    porSocket!.offerId = ultima.offerId;
    porSocket!.firma = ultima.firma;

    console.log('2. La aplicación confirma el recibido');
    const mala = await call('/v1/driver/push/recibido', { body: { offerId: porSocket!.offerId, firma: 'x'.repeat(32) } });
    assert(mala.status === 204 && (await ofertaDe(rideA, driverId))?.recibida_at === null, 'una firma falsa no la marca');
    const acuse = await call('/v1/driver/push/recibido', { body: { offerId: porSocket!.offerId, firma: porSocket!.firma } });
    assert(acuse.status === 204, 'la API acepta el acuse', acuse);
    assert(Boolean((await ofertaDe(rideA, driverId))?.recibida_at), 'queda la hora en que le llegó');
    await call(`/v1/driver/rides/${rideA}/reject`, { method: 'POST', token });

    console.log('3. Sin aplicación conectada ni avisos');
    socket.disconnect();
    await esperar(1500);
    await call('/v1/driver/position', { token, body: { point: CENTRO } });
    const rideB = await pedirCarrera();
    const anotadaB = await hasta(async () => {
      const o = await ofertaDe(rideB, driverId);
      return o?.aviso ? o : undefined;
    });
    assert(
      anotadaB?.aviso === 'sin_dispositivo' || anotadaB?.aviso === 'apagado',
      `queda sin entrega posible (${anotadaB?.aviso})`,
      anotadaB,
    );
    assert(anotadaB?.recibida_at === null, 'y sin confirmar');

    console.log('4. La aplicación vuelve y lee la oferta pendiente');
    const me = await call('/v1/driver/rides/me', { token });
    const pendiente = (me.body as { pendingOffer?: { rideId: string } | null }).pendingOffer;
    assert(pendiente?.rideId === rideB, 'la sesión trae la oferta viva', me.body.pendingOffer);
    assert(Boolean((await ofertaDe(rideB, driverId))?.recibida_at), 'y queda recibida');
    await call(`/v1/driver/rides/${rideB}/reject`, { method: 'POST', token });

    console.log('\nTodo bien.');
  } finally {
    socket?.disconnect();
    if (token) await call('/v1/driver/shift/close', { method: 'POST', token });
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
