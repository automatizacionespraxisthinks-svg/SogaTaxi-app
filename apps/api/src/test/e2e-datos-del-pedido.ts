import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';
import { CAPACIDADES, MAX_CARRERAS_ACTIVAS, MEDIOS_DE_PAGO, SERVICIOS, type Point, type ViajeDelCliente } from '@tax/shared';

/**
 * Lo que el cliente pide en la aplicación llega igual a todos (27/12/2026).
 *
 * Por cada combinación de pago, servicio, indicación y cantidad compara lo
 * que se mandó con: la carrera guardada, la oferta que recibe el conductor, la
 * carrera que ve después de aceptar, la ficha del panel y el aviso a n8n.
 * También lo que se debe rechazar, muchos pidiendo a la vez y tocar dos veces.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-datos-del-pedido.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const PIN = 'SG4821';
const SOL: Point = { lat: 5.70819, lng: -72.92323 };
const SESION = `token-e2e-datos-${randomUUID()}`;
const USUARIO = 'e2e00000-0000-4000-8000-0000000c11e4';

type Cuerpo = Record<string, any>;
let db: Pool;
let redis: Redis;
let fallos = 0;
function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (cond) return void console.log(`  ✓ ${msg}`);
  fallos += 1;
  console.error(`  ✗ ${msg}`);
  if (ctx !== undefined) console.error('    ', JSON.stringify(ctx).slice(0, 900));
}
const espera = (ms: number) => new Promise((listo) => setTimeout(listo, ms));
async function hasta<T>(segundos: number, mirar: () => Promise<T | null | undefined | false>): Promise<T | null> {
  const fin = Date.now() + segundos * 1000;
  for (;;) {
    const v = await mirar();
    if (v) return v;
    if (Date.now() > fin) return null;
    await espera(150);
  }
}

async function llamar(ruta: string, o: { token?: string; panel?: boolean; method?: string; body?: unknown; idem?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.panel) Object.assign(headers, { cookie: `tax_session=${SESION}`, origin: 'http://localhost:5173' });
  if (o.idem) headers['idempotency-key'] = o.idem;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const texto = await r.text();
  return { status: r.status, body: (texto ? JSON.parse(texto) : {}) as Cuerpo };
}

/** Los límites de peticiones son por red, y aquí todos salen de la misma. */
async function sinTopes(): Promise<void> {
  for (const p of ['*rl:*', '*cliente:*-red:*']) for (const k of await redis.keys(p)) await redis.del(k);
}

interface Cliente {
  nombre: string;
  celular: string;
  token: string;
  instalacion: string;
}
const clientes: Cliente[] = [];
const celularNuevo = () => `3${Math.floor(1e8 + Math.random() * 8.9e8)}`;
async function registrar(nombre: string, celular = celularNuevo()): Promise<Cliente> {
  const instalacion = randomUUID();
  const r = await llamar('/v1/cliente/registro', { body: { nombre, celular, instalacion } });
  if (!r.body.token) throw new Error(`No se registró (${r.status}) ${JSON.stringify(r.body)}`);
  const c = { nombre, celular, token: r.body.token as string, instalacion };
  clientes.push(c);
  return c;
}
const pedir = (c: Cliente, body: unknown, idem: string = randomUUID()) => llamar('/v1/cliente/viajes', { token: c.token, idem, body });

interface Conductor {
  codigo: string;
  token: string;
  socket: Socket;
  ofertas: Cuerpo[];
}
async function preparar(codigo: string, placa: string, capacidades: readonly string[]): Promise<Conductor> {
  const pin = (await db.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`)).rows[0]!.pin_hash;
  await db.query(
    `insert into vehicles (id, plate, type, capacity, internal_number) values ($1, $2, 'sedan', 4, $3) on conflict (plate) where eliminado_at is null do nothing`,
    [randomUUID(), placa, codigo.slice(1)],
  );
  await db.query(
    `insert into drivers (id, code, name, phone, pin_hash, es_prueba, capacidades) values ($1, $2, $3, $4, $5, true, $6)
     on conflict (code) do update set active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, pin_hash = excluded.pin_hash, capacidades = excluded.capacidades`,
    [randomUUID(), codigo, `Prueba ${codigo}`, `+57318${codigo}111`, pin, capacidades],
  );
  await db.query(
    `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
     select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3 on conflict do nothing`,
    [randomUUID(), placa, codigo],
  );
  const r = await llamar('/v1/auth/driver', { body: { code: codigo, pin: PIN, device: 'prueba de datos', install: `datos-${codigo}` } });
  if (!r.body.token) throw new Error(`El conductor ${codigo} no pudo entrar (${r.status})`);
  const token = r.body.token as string;
  await llamar('/v1/driver/shift/close', { token, body: {} });
  const abrir = await llamar('/v1/driver/shift/open', { token, body: { plate: placa } });
  if (abrir.status >= 400) throw new Error(`El conductor ${codigo} no pudo abrir turno (${abrir.status})`);
  await llamar('/v1/driver/position', { token, body: { point: SOL } });
  const ofertas: Cuerpo[] = [];
  const socket = io(`${BASE}/rt`, { auth: { token }, transports: ['websocket'] });
  socket.on('ride:offer', (o: Cuerpo) => ofertas.push(o));
  if (!(await hasta(10, async () => socket.connected))) throw new Error(`El socket de ${codigo} no conecta`);
  return { codigo, token, socket, ofertas };
}

interface Caso {
  nombre: string;
  direccion: string;
  punto?: Point;
  indicacion?: string;
  medioPago?: string;
  servicio?: string;
  cantidad?: number;
  /** Lo que se espera leer, si no es la dirección tal cual. */
  seLee?: (texto: string) => boolean;
}

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(BASE)) throw new Error('Esta prueba es solo para una API de desarrollo.');
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379');
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-datos@sogataxi.local', 'Prueba Datos', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);
  await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
  await db.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT'`);
  await sinTopes();
  const sockets: Socket[] = [];
  try {
    // El que lo tiene todo, y uno que solo recibe efectivo.
    const todo = await preparar('9682', 'CLI682', CAPACIDADES);
    const solo = await preparar('9683', 'CLI683', []);
    sockets.push(todo.socket, solo.socket);
    const catalogo = (await db.query<{ name: string; lat: number; lng: number }>(`select name, lat, lng from places where active and name ilike 'terminal%' order by uses desc limit 1`)).rows[0]!;

    const mediosYServicios: Caso[] = MEDIOS_DE_PAGO.flatMap((medioPago) =>
      [undefined, ...SERVICIOS].map((servicio) => ({
        nombre: `${medioPago}${servicio ? ` con ${servicio}` : ''}`,
        direccion: 'Carrera 11 # 14-20',
        indicacion: servicio ? undefined : `Portón de ${medioPago}`,
        medioPago,
        servicio,
      })),
    );
    const casos: Caso[] = [
      { nombre: 'lo mínimo', direccion: 'Carrera 11 # 14-20' },
      ...mediosYServicios,
      { nombre: 'tildes, comillas y emojis', direccion: 'Cra. 9ª bis #12-34, «El Peñón»', indicacion: 'Señora Ñáñez: portón "verde" & azul 🚕 (2.º piso)' },
      { nombre: 'la indicación más larga', direccion: 'Calle 8 # 3-21', indicacion: 'Portón café, '.repeat(13).slice(0, 160).trim() },
      { nombre: 'texto con código', direccion: `<b>Calle 1</b>'; drop table rides; --`, indicacion: '<script>alert(1)</script>' },
      {
        nombre: 'en un sitio conocido',
        direccion: 'Frente a las taquillas',
        punto: { lat: catalogo.lat, lng: catalogo.lng },
        seLee: (t) => t === `${catalogo.name}. Frente a las taquillas`,
      },
      { nombre: 'solo el punto del mapa', direccion: 'Punto marcado en el mapa' },
    ];

    console.log('\n1. Cada dato llega igual a todos');
    for (const caso of casos) {
      await sinTopes();
      const c = await registrar('Clara Núñez');
      todo.ofertas.length = solo.ofertas.length = 0;
      const { nombre, seLee, ...envio } = caso;
      const cuerpo = { ...envio, punto: envio.punto ?? SOL };
      for (const d of [todo, solo]) await llamar('/v1/driver/position', { token: d.token, body: { point: cuerpo.punto } });
      const r = await pedir(c, cuerpo);
      const viaje = (r.body.viajes as ViajeDelCliente[] | undefined)?.[0];
      if (r.status !== 201 || !viaje) {
        assert(false, `${nombre}: se pide`, r);
        continue;
      }
      const medio = caso.medioPago ?? 'efectivo';
      const lee = seLee ?? ((t: string) => t === caso.direccion);
      const malos: Cuerpo = {};
      const ver = (donde: string, bien: Record<string, boolean>, dato: unknown) => {
        const mal = Object.keys(bien).filter((k) => !bien[k]);
        if (mal.length > 0) malos[donde] = { mal, dato };
      };
      ver('cliente', {
        texto: lee(viaje.recogida), indicacion: viaje.indicacion === (caso.indicacion ?? null), pago: viaje.medioPago === medio,
        servicio: viaje.servicio === (caso.servicio ?? null), punto: viaje.punto?.lat === cuerpo.punto.lat && viaje.punto.lng === cuerpo.punto.lng,
      }, viaje);
      const f = (await db.query<Cuerpo>(`select r.*, c.name as cliente, c.phone from rides r join customers c on c.id = r.customer_id where r.id = $1`, [viaje.id])).rows[0]!;
      ver('guardada', {
        texto: lee(f.pickup_text), indicacion: f.pickup_reference === (caso.indicacion ?? null), pago: f.medio_pago === medio && f.pago_electronico === (medio !== 'efectivo'),
        servicio: f.servicio === (caso.servicio ?? null), punto: Math.abs(f.pickup_lat - cuerpo.punto.lat) < 1e-6 && Math.abs(f.pickup_lng - cuerpo.punto.lng) < 1e-6,
        exacta: f.pickup_source === 'compartida' && f.pickup_nivel === 'exacta', persona: f.cliente === 'Clara Núñez' && f.phone === `+57${c.celular}`, linea: f.line === 'Aplicación', origen: f.cliente_app_id !== null,
      }, f);
      const aviso = (await db.query<{ payload: Cuerpo }>(`select payload from outbox_events where ride_id = $1 and type = 'ride.created'`, [viaje.id])).rows;
      const p = aviso[0]?.payload;
      ver('n8n', {
        uno: aviso.length === 1, texto: lee(p?.pickup?.text ?? ''), indicacion: (p?.pickup?.reference ?? null) === (caso.indicacion ?? null), pago: p?.medioPago === medio,
        servicio: p?.servicio === (caso.servicio ?? null), punto: p?.pickup?.point?.lat === cuerpo.punto.lat,
      }, p);
      const oferta = await hasta(25, async () => todo.ofertas.find((o) => o.rideId === viaje.id));
      ver('oferta', {
        llega: oferta !== null, texto: lee(oferta?.pickupText ?? ''), indicacion: (oferta?.pickupReference ?? null) === (caso.indicacion ?? null), pago: oferta?.medioPago === medio && oferta?.pagoElectronico === (medio !== 'efectivo'),
        servicio: (oferta?.servicio ?? null) === (caso.servicio ?? null), sinSusDatos: !JSON.stringify(oferta ?? {}).includes(c.celular) && !JSON.stringify(oferta ?? {}).includes('Clara'), exacta: oferta?.aproximado === false,
      }, oferta);
      const acepta = await llamar(`/v1/driver/rides/${viaje.id}/accept`, { token: todo.token, body: {} });
      const suya = (await llamar('/v1/driver/rides/me', { token: todo.token })).body.activeRide as Cuerpo | null;
      ver('conductor', {
        acepta: acepta.status < 400, texto: lee(suya?.pickupText ?? ''), indicacion: (suya?.pickupReference ?? null) === (caso.indicacion ?? null), pago: suya?.medioPago === medio, servicio: (suya?.servicio ?? null) === (caso.servicio ?? null),
        punto: Math.abs((suya?.pickupLat ?? 0) - cuerpo.punto.lat) < 1e-6 && Math.abs((suya?.pickupLng ?? 0) - cuerpo.punto.lng) < 1e-6, aQuienLlamar: suya?.customerName === 'Clara Núñez' && suya?.customerPhone === `+57${c.celular}`,
      }, { estado: acepta.status, suya });
      const ficha = (await llamar(`/v1/admin/rides/${viaje.id}`, { panel: true })).body;
      ver('panel', {
        texto: lee(ficha.pickupText ?? ''), indicacion: (ficha.pickupReference ?? null) === (caso.indicacion ?? null), pago: ficha.medioPago === medio, servicio: (ficha.servicio ?? null) === (caso.servicio ?? null),
        persona: ficha.customerName === 'Clara Núñez' && ficha.customerPhone === `+57${c.celular}`, linea: ficha.line === 'Aplicación',
      }, ficha);
      const leLlegoAlOtro = solo.ofertas.some((o) => o.rideId === viaje.id);
      if ((medio !== 'efectivo' || caso.servicio) && leLlegoAlOtro) malos.filtro = 'le llegó a un conductor que no recibe ese pago o no presta ese servicio';
      assert(Object.keys(malos).length === 0, nombre, malos);
      await llamar(`/v1/admin/rides/${viaje.id}/cancel`, { panel: true, body: { reason: 'Prueba de datos' } });
      await hasta(5, async () => (await llamar('/v1/driver/rides/me', { token: todo.token })).body.activeRide === null);
    }

    console.log('\n2. Varios taxis en un pedido');
    await sinTopes();
    const grupo = await registrar('Clara Núñez');
    await pedir(grupo, { direccion: 'Calle 8 # 3-21', punto: SOL, indicacion: 'Salón comunal', medioPago: 'nequi', servicio: 'mascotas', cantidad: MAX_CARRERAS_ACTIVAS });
    const filas = (
      await db.query<Cuerpo>(`select r.* from rides r join clientes_app a on a.id = r.cliente_app_id where a.instalacion = $1 order by r.code`, [grupo.instalacion])
    ).rows;
    assert(filas.length === MAX_CARRERAS_ACTIVAS && new Set(filas.map((x) => x.code)).size === filas.length, `salen ${MAX_CARRERAS_ACTIVAS}, cada uno con su código`, filas.map((x) => x.code));
    assert(
      filas.every((x, i) => x.pickup_text === 'Calle 8 # 3-21' && x.pickup_reference === 'Salón comunal' && x.medio_pago === 'nequi' && x.servicio === 'mascotas' && x.notes === `Taxi ${i + 1} de ${MAX_CARRERAS_ACTIVAS} en el mismo punto.`),
      'todos con los mismos datos y su número en el pedido',
      filas.map((x) => [x.pickup_text, x.pickup_reference, x.medio_pago, x.servicio, x.notes]),
    );
    for (const x of filas) await llamar(`/v1/admin/rides/${x.id}/cancel`, { panel: true, body: { reason: 'Prueba de datos' } });

    console.log('\n3. El celular ya es de otro cliente');
    await sinTopes();
    const otra = await registrar('Hija de Clara', grupo.celular);
    await pedir(otra, { direccion: 'Calle 8 # 3-21', punto: SOL });
    const nota = (await db.query<Cuerpo>(`select r.notes, r.id from rides r join clientes_app a on a.id = r.cliente_app_id where a.instalacion = $1`, [otra.instalacion])).rows[0]!;
    assert(nota.notes === 'Lo espera Hija de Clara.', 'el conductor sabe por quién preguntar', nota);
    await llamar(`/v1/admin/rides/${nota.id}/cancel`, { panel: true, body: { reason: 'Prueba de datos' } });

    console.log('\n4. Lo que no está bien no crea nada');
    await sinTopes();
    const malo = await registrar('Pedido Malo');
    const base = { direccion: 'Calle 8 # 3-21', punto: SOL };
    const rechazos: [string, Cuerpo][] = [
      ['sin dirección', { punto: SOL }],
      ['dirección vacía', { ...base, direccion: '   ' }],
      ['sin punto', { direccion: base.direccion }],
      ['punto incompleto', { ...base, punto: { lat: SOL.lat } }],
      ['punto imposible', { ...base, punto: { lat: 500, lng: SOL.lng } }],
      ['punto en otra ciudad', { ...base, punto: { lat: 4.711, lng: -74.0721 } }],
      ['pago que no existe', { ...base, medioPago: 'bitcoin' }],
      ['servicio que no existe', { ...base, servicio: 'grua' }],
      ['cero taxis', { ...base, cantidad: 0 }],
      ['medio taxi', { ...base, cantidad: 1.5 }],
      ['más del tope', { ...base, cantidad: MAX_CARRERAS_ACTIVAS + 1 }],
      ['indicación demasiado larga', { ...base, indicacion: 'x'.repeat(161) }],
    ];
    for (const [que, cuerpo] of rechazos) {
      const r = await pedir(malo, cuerpo);
      assert(r.status >= 400 && r.status < 500 && Boolean(r.body.detail ?? r.body.errors?.[0]?.message), `${que}: se rechaza (${r.status})`, r.body);
    }
    const creadas = (await db.query(`select 1 from rides r join clientes_app a on a.id = r.cliente_app_id where a.instalacion = $1`, [malo.instalacion])).rowCount;
    assert(creadas === 0, `y no se creó ninguna carrera (${creadas})`);

    console.log('\n5. Muchos a la vez');
    await sinTopes();
    const vecinos: Cliente[] = [];
    for (let i = 0; i < 12; i++) vecinos.push(await registrar(`Vecino ${String.fromCharCode(65 + i)}`));
    const juntos = await Promise.all(vecinos.map((c, i) => pedir(c, { direccion: `Calle ${i + 1} # 3-21`, punto: SOL, indicacion: `Casa ${i + 1}` })));
    assert(juntos.every((r) => r.status === 201), 'doce piden al tiempo y a los doce les sale', juntos.map((r) => r.status));
    assert(
      juntos.every((r, i) => {
        const v = r.body.viajes as ViajeDelCliente[] | undefined;
        return v?.length === 1 && v[0]!.recogida === `Calle ${i + 1} # 3-21` && v[0]!.indicacion === `Casa ${i + 1}`;
      }),
      'cada uno ve solo lo suyo, sin cruzarse',
    );
    const repetido = await registrar('Toca Dos Veces');
    const clave = randomUUID();
    await Promise.all([1, 2, 3].map(() => pedir(repetido, { ...base }, clave)));
    const suyas = (await llamar('/v1/cliente/viajes?vivos=1', { token: repetido.token })).body.viajes as ViajeDelCliente[];
    assert(suyas.length === 1, `tocar tres veces pide un solo taxi (${suyas.length})`);
    const conOtraClave = await registrar('Dos Pestañas');
    const dos = await Promise.all([pedir(conOtraClave, { ...base }), pedir(conOtraClave, { ...base })]);
    const vivas = (await llamar('/v1/cliente/viajes?vivos=1', { token: conOtraClave.token })).body.viajes as ViajeDelCliente[];
    assert(vivas.length === 1 && dos.map((r) => r.status).sort().join() === '201,409', 'ni con dos ventanas abiertas', dos.map((r) => r.status));
  } finally {
    for (const s of sockets) s.disconnect();
    for (const c of clientes) {
      const abiertas = await db.query<{ id: string }>(
        `select r.id from rides r join clientes_app a on a.id = r.cliente_app_id where a.instalacion = $1 and r.status not in ('COMPLETED','CANCELLED')`,
        [c.instalacion],
      );
      for (const r of abiertas.rows) await llamar(`/v1/admin/rides/${r.id}/cancel`, { panel: true, body: { reason: 'Limpieza de la prueba' } });
      await db.query(`delete from cancelaciones_app where instalacion = $1`, [c.instalacion]);
      await db.query(`delete from clientes_app where instalacion = $1`, [c.instalacion]);
    }
    await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
    await db.query(`update drivers set active = false, status = 'OFF_SHIFT' where code in ('9682','9683') and es_prueba`);
    await db.query(`delete from sessions where user_id = $1`, [USUARIO]);
    await sinTopes();
    redis.disconnect();
    await db.end();
  }
  console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} fallos.`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
