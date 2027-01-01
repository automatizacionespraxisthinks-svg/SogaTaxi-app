import 'dotenv/config';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { io } from 'socket.io-client';
import { CELULAR_DE_MUESTRA, type AntesDeCancelar, type CuentaDelCliente, type LugarEncontrado, type Point, type ViajeCompartido, type ViajeDelCliente } from '@tax/shared';

/**
 * La aplicación del cliente (15/12/2026), contra la API en marcha:
 *
 *  1. Se registra con nombre y celular, sin código; lo mal escrito se rechaza.
 *  2. Busca direcciones y pide: la carrera sale con la línea «Aplicación».
 *  3. Escribir el celular de otra persona no muestra ni cambia nada de ella.
 *  4. Sigue el taxi por cada etapa, comparte el enlace y termina.
 *  5. Cancela lo suyo y solo lo suyo; la clave repetida no pide dos taxis.
 *  6. Varios taxis en un pedido, y el tope de siempre.
 *  7. La oficina bloquea ese celular, aunque se registre de nuevo.
 *  8. Topes por red y de toda la aplicación, y lo que no se le dice a otro.
 *  9. Borrar la cuenta quita también sus registros anteriores.
 * 10. El celular de muestra ve un viaje completo sin crear ninguna carrera.
 * 11. Quien pide y cancela seguido queda suspendido, y no se lo salta registrándose otra vez.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-app-del-cliente.ts <clave-de-api>
 *
 * Con `CON_AVISOS=1` y la API compilada con el certificado local (ver
 * `e2e-push.ts`), además cuenta los avisos que llegan al celular.
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const PIN = 'SG4821';
const CODIGO = '9681';
const PLACA = 'CLI681';
const SOL: Point = { lat: 5.70819, lng: -72.92323 };
const SESION = `token-e2e-cliente-${randomUUID()}`;
const USUARIO = 'e2e00000-0000-4000-8000-0000000c11e2';
const AVISOS = process.env.CON_AVISOS === '1';
const PUERTO_AVISOS = 4443;

let db: Pool;
let fallos = 0;
let conductor = '';

function assert(cond: boolean, msg: string, ctx?: unknown): void {
  if (cond) return void console.log(`  ✓ ${msg}`);
  fallos += 1;
  console.error(`  ✗ ${msg}`);
  if (ctx !== undefined) console.error('    ', JSON.stringify(ctx).slice(0, 600));
}

type Quien = { token?: string; clave?: boolean; panel?: boolean };
async function llamar(ruta: string, quien: Quien = {}, o: { method?: string; body?: unknown; idem?: string } = {}) {
  const headers: Record<string, string> = {};
  if (quien.token) headers.authorization = `Bearer ${quien.token}`;
  if (quien.clave) headers['x-api-key'] = API_KEY!;
  if (quien.panel) {
    headers.cookie = `tax_session=${SESION}`;
    headers.origin = 'http://localhost:5173';
  }
  if (o.idem) headers['idempotency-key'] = o.idem;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${BASE}${ruta}`, {
    method: o.method ?? (o.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const texto = await r.text();
  return { status: r.status, body: (texto ? JSON.parse(texto) : {}) as Record<string, unknown> };
}

const celularNuevo = () => `3${Math.floor(1e8 + Math.random() * 8.9e8)}`;
const espera = (ms: number) => new Promise((listo) => setTimeout(listo, ms));

interface Cliente {
  token: string;
  celular: string;
  instalacion: string;
}

async function registrar(nombre: string, celular = celularNuevo(), instalacion: string = randomUUID()): Promise<Cliente> {
  const r = await llamar('/v1/cliente/registro', {}, { body: { nombre, celular, instalacion } });
  if (!r.body.token) throw new Error(`No se registró ${nombre} (${r.status}) ${JSON.stringify(r.body)}`);
  return { token: r.body.token as string, celular, instalacion };
}

const pedir = (c: Cliente, extra: object = {}, idem: string = randomUUID()) =>
  llamar('/v1/cliente/viajes', c, { idem, body: { direccion: 'Carrera 11 # 14-20', punto: SOL, ...extra } });
const vivos = async (c: Cliente) => (await llamar('/v1/cliente/viajes?vivos=1', c)).body.viajes as ViajeDelCliente[];
const cancelar = (c: Cliente, id: string, motivo = 'Ya no lo necesito') => llamar(`/v1/cliente/viajes/${id}/cancelar`, c, { body: { motivo } });
const delConductor = (ruta: string, body: unknown = {}) => llamar(ruta, { token: conductor }, { body });
const ubicar = (p: Point) => delConductor('/v1/driver/position', { point: p });

async function aceptar(id: string): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if ((await delConductor(`/v1/driver/rides/${id}/accept`)).status < 400) return true;
    await espera(250);
  }
  return false;
}

/** Los topes por red duran más que la prueba: se quitan los de esta máquina. */
async function quitarTopesPorRed(redis: Redis): Promise<void> {
  for (const k of await redis.keys('*cliente:*-red:*')) await redis.del(k);
}

async function prepararConductor(): Promise<void> {
  const { rows } = await db.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  await db.query(
    `insert into vehicles (id, plate, type, capacity, internal_number) values ($1, $2, 'sedan', 4, '981') on conflict (plate) where eliminado_at is null do nothing`,
    [randomUUID(), PLACA],
  );
  await db.query(
    `insert into drivers (id, code, name, phone, pin_hash, es_prueba) values ($1, $2, 'Prueba Cliente', '+573189681111', $3, true)
     on conflict (code) do update set active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, pin_hash = excluded.pin_hash`,
    [randomUUID(), CODIGO, rows[0]!.pin_hash],
  );
  await db.query(
    `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
     select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3 on conflict do nothing`,
    [randomUUID(), PLACA, CODIGO],
  );
  const r = await llamar('/v1/auth/driver', {}, { body: { code: CODIGO, pin: PIN, device: 'prueba del cliente', install: 'cliente-9681' } });
  if (!r.body.token) throw new Error(`El conductor no pudo entrar (${r.status})`);
  conductor = r.body.token as string;
  await delConductor('/v1/driver/shift/close');
  const abrir = await delConductor('/v1/driver/shift/open', { plate: PLACA });
  if (abrir.status >= 400) throw new Error(`El conductor no pudo abrir turno (${abrir.status}) ${JSON.stringify(abrir.body)}`);
  await ubicar({ lat: SOL.lat + 0.002, lng: SOL.lng });
}

async function main(): Promise<void> {
  if (!API_KEY) throw new Error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
  if (!/localhost|127\.0\.0\.1/.test(BASE)) throw new Error('Esta prueba es solo para una API de desarrollo.');
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-cliente@sogataxi.local', 'Prueba Cliente', 'x', 'administrador', true) on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(`insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`, [
    USUARIO,
    createHash('sha256').update(SESION, 'utf8').digest('hex'),
  ]);
  // Nadie más en turno: tomaría las carreras de la prueba.
  await db.query(`update driver_shifts set ended_at = now() where ended_at is null`);
  await db.query(`update drivers set status = 'OFF_SHIFT' where status <> 'OFF_SHIFT'`);

  let avisos = 0;
  const certificado = join(process.cwd(), '.certs/localhost.crt');
  const falso =
    AVISOS && existsSync(certificado)
      ? createServer({ key: readFileSync(join(process.cwd(), '.certs/localhost.key')), cert: readFileSync(certificado) }, (_q, r) => {
          avisos += 1;
          r.writeHead(201).end();
        }).listen(PUERTO_AVISOS)
      : null;
  const seAviso = async (antes: number, msg: string) => {
    if (!falso) return;
    for (let i = 0; i < 20 && avisos === antes; i++) await espera(100);
    assert(avisos === antes + 1, `${msg} (avisos: ${avisos - antes})`);
  };
  const clientes: Cliente[] = [];
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379');
  await quitarTopesPorRed(redis);

  try {
    console.log('\n1. El registro');
    const malo = await llamar('/v1/cliente/registro', {}, { body: { nombre: 'María', celular: '12345', instalacion: randomUUID() } });
    assert(malo.status === 400, `un celular incompleto no entra (${malo.status})`);
    const sinNombre = await llamar('/v1/cliente/registro', {}, { body: { nombre: '.', celular: celularNuevo(), instalacion: randomUUID() } });
    assert(sinNombre.status === 400, `sin un nombre de verdad no entra (${sinNombre.status})`);
    const maria = await registrar('María Prueba');
    clientes.push(maria);
    const cuenta = await llamar('/v1/cliente/cuenta', maria);
    assert(cuenta.body.nombre === 'María Prueba' && cuenta.body.celular === `+57${maria.celular}`, 'queda con su nombre y su celular', cuenta.body);
    assert((await llamar('/v1/cliente/viajes')).status === 401, 'sin registro no se ven viajes');
    assert((await llamar('/v1/cliente/viajes', { token: 'x'.repeat(43) })).status === 401, 'ni con una sesión inventada');
    assert((await llamar('/v1/driver/rides/me', maria)).status === 401, 'y su sesión no sirve como la de un conductor');

    console.log('\n2. Direcciones');
    const sitios = (await llamar('/v1/cliente/buscar', maria, { body: { texto: 'terminal' } })).body.lugares as LugarEncontrado[];
    assert(sitios.length > 0 && sitios.every((l) => Number.isFinite(l.punto.lat)), `«terminal» da ${sitios.length} resultado(s) con su punto`, sitios);
    const punto = await llamar('/v1/cliente/direccion', maria, { body: { punto: SOL } });
    assert(punto.status === 200 && punto.body.fuera === null, 'un punto de Sogamoso está dentro del servicio', punto.body);

    console.log('\n3. Pedir y seguir el taxi');
    if (falso) {
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const r = await llamar('/v1/cliente/avisos', maria, {
        method: 'PUT',
        body: {
          endpoint: `https://localhost:${PUERTO_AVISOS}/push/maria`,
          expirationTime: null,
          keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
        },
      });
      assert(r.status === 204, 'activa los avisos', r.body);
    }
    await prepararConductor();
    const idem = randomUUID();
    const [uno, dos] = await Promise.all([pedir(maria, { indicacion: 'Portón verde' }, idem), pedir(maria, { indicacion: 'Portón verde' }, idem)]);
    assert(uno.status === 201 && dos.status === 201, `pide, y la petición repetida no falla (${uno.status}, ${dos.status})`, [uno.body, dos.body]);
    let lista = await vivos(maria);
    assert(lista.length === 1, `la repetida no pidió otro taxi (${lista.length})`);
    const viaje = lista[0]!;
    assert(viaje.etapa === 'buscando' && viaje.taxi === null && viaje.minutos === null, 'sale «buscando», sin prometer taxi ni minutos', viaje);
    const enBase = (
      await db.query<{ line: string; pickup_source: string; pickup_reference: string; consent_channel: string }>(
        `select r.line, r.pickup_source, r.pickup_reference, c.consent_channel from rides r join customers c on c.id = r.customer_id where r.id = $1`,
        [viaje.id],
      )
    ).rows[0]!;
    assert(enBase.line === 'Aplicación' && enBase.pickup_source === 'compartida', 'queda con la línea «Aplicación» y el punto exacto del mapa', enBase);
    assert(enBase.pickup_reference === 'Portón verde' && enBase.consent_channel === 'aplicacion', 'con su indicación y la autorización de datos', enBase);
    const otra = await pedir(maria);
    assert(otra.status === 409 && otra.body.code === 'RIDE_ALREADY_ACTIVE', `con un taxi en curso no pide otro por error (${otra.status})`, otra.body);
    assert(!/operador|autorizar/.test(String(otra.body.detail)), 'y se le dice a él, no a la operadora', otra.body.detail);

    let antes = avisos;
    assert(await aceptar(viaje.id), 'el conductor la acepta');
    await ubicar({ lat: SOL.lat + 0.004, lng: SOL.lng });
    let v = (await vivos(maria))[0]!;
    assert(v.etapa === 'en_camino' && v.taxi?.movil === '981' && v.taxi.placa === PLACA, 've «en camino» con el móvil y la placa', v);
    assert(v.taxi?.conductor === 'Prueba Cliente' && !JSON.stringify(v).includes('318968'), 'el nombre del conductor, nunca su celular');
    assert(v.taxi?.posicion != null && (v.minutos ?? 0) >= 1, `dónde va el taxi y en cuánto llega (${v.minutos} min)`, v);
    await seAviso(antes, 'le llega el aviso de que va en camino');

    antes = avisos;
    await delConductor(`/v1/driver/rides/${viaje.id}/arrived`);
    v = (await vivos(maria))[0]!;
    assert(v.etapa === 'llego' && v.minutos === null, 've que ya llegó', v);
    await seAviso(antes, 'le llega el aviso de que llegó');

    console.log('\n4. Compartir');
    const enlace = await llamar(`/v1/cliente/compartido/${v.enlace}`);
    const compartido = enlace.body as unknown as ViajeCompartido;
    assert(compartido.etapa === 'llego' && compartido.taxi?.movil === '981', 'quien recibe el enlace ve el taxi', enlace.body);
    assert(!/María|Carrera 11|\+57/.test(JSON.stringify(enlace.body)), 'sin el nombre, el celular ni la dirección de ella');
    const torcido = `${v.enlace.slice(0, -1)}${v.enlace.endsWith('A') ? 'B' : 'A'}`;
    assert((await llamar(`/v1/cliente/compartido/${torcido}`)).status === 404, 'un enlace cambiado no abre nada');

    await delConductor(`/v1/driver/rides/${viaje.id}/board`);
    assert((await vivos(maria))[0]!.etapa === 'en_carrera', 've que va en carrera');
    const tarde = await cancelar(maria, viaje.id);
    assert(tarde.status === 409, `con el viaje empezado ya no cancela (${tarde.status})`);
    await db.query(`update rides set started_at = now() - interval '1 hour' where id = $1`, [viaje.id]);
    await delConductor(`/v1/driver/rides/${viaje.id}/finish`);
    v = (await vivos(maria))[0]!;
    assert(v.etapa === 'terminado' && v.taxi?.posicion === null, 'termina, y ya no ve dónde anda el taxi', v);
    await db.query(`update rides set finished_at = now() - interval '3 hours' where id = $1`, [viaje.id]);
    assert((await llamar(`/v1/cliente/compartido/${v.enlace}`)).status === 404, 'el enlace compartido vence después de terminar');
    const historia = (await llamar('/v1/cliente/viajes', maria)).body.viajes as ViajeDelCliente[];
    assert(historia.some((x) => x.id === viaje.id), 'y queda en «Mis viajes»');

    console.log('\n5. El celular de otra persona');
    const intruso = await registrar('Otro Nombre', maria.celular);
    clientes.push(intruso);
    assert(((await llamar('/v1/cliente/viajes', intruso)).body.viajes as unknown[]).length === 0, 'escribir su celular no muestra sus viajes');
    await llamar('/v1/driver/shift/pause', { token: conductor }, { body: {} });
    await pedir(intruso);
    const suyo = (await vivos(intruso))[0]!;
    const nombre = (
      await db.query<{ name: string; notes: string }>(`select c.name, r.notes from rides r join customers c on c.id = r.customer_id where r.id = $1`, [suyo.id])
    ).rows[0]!;
    assert(nombre.name === 'María Prueba' && nombre.notes.includes('Otro Nombre'), 'ni le cambia el nombre: el suyo va en la nota', nombre);
    assert((await cancelar(maria, suyo.id)).status === 404, 'nadie cancela el viaje de otro celular');
    const cancelado = await cancelar(intruso, suyo.id, 'Se demora mucho');
    assert(
      (cancelado.body.viajes as ViajeDelCliente[])[0]?.etapa === 'cancelado' && (await cancelar(intruso, suyo.id)).status === 200,
      'el suyo sí lo cancela, y tocar dos veces no falla',
      cancelado.body,
    );

    console.log('\n6. Varios taxis y fuera de la zona');
    const varios = await pedir(maria, { cantidad: 3, medioPago: 'nequi', servicio: 'mascotas' });
    lista = await vivos(maria);
    const tres = lista.filter((x) => x.etapa === 'buscando');
    assert(varios.status === 201 && tres.length === 3 && tres.every((x) => x.medioPago === 'nequi' && x.servicio === 'mascotas'), 'tres taxis en un pedido', varios.body);
    const lleno = await pedir(maria, { cantidad: 5 });
    assert(lleno.status === 409, `y no se pasa del tope (${lleno.status})`, lleno.body);
    assert(lleno.body.errors === undefined || !/cupo:/.test(JSON.stringify(lleno.body.errors)), 'sin textos internos', lleno.body);
    for (const x of tres) await cancelar(maria, x.id);
    const lejos = await pedir(maria, { punto: { lat: 4.65, lng: -74.08 } });
    assert(lejos.status === 422 && lejos.body.code === 'OUT_OF_COVERAGE', `en Bogotá no se puede (${lejos.status})`, lejos.body);

    console.log('\n7. La oficina bloquea ese celular');
    const appId = (await db.query<{ id: string }>(`select cliente_app_id as id from rides where id = $1`, [suyo.id])).rows[0]!.id;
    assert((await llamar(`/v1/admin/clientes-app/${appId}/bloqueo`, {}, { method: 'PUT', body: { bloqueado: true } })).status === 401, 'sin sesión de la oficina no se bloquea');
    const bloqueo = await llamar(`/v1/admin/clientes-app/${appId}/bloqueo`, { panel: true }, { method: 'PUT', body: { bloqueado: true } });
    assert(bloqueo.status === 200, 'la oficina lo bloquea', bloqueo.body);
    const negado = await pedir(intruso);
    assert(negado.status === 403 && negado.body.code === 'CUSTOMER_BLOCKED', `ya no puede pedir (${negado.status})`, negado.body);
    const deNuevo = await registrar('Nombre Nuevo', celularNuevo(), intruso.instalacion);
    clientes.push(deNuevo);
    assert((await pedir(deNuevo)).status === 403, 'ni registrándose otra vez con otro número');
    await llamar('/v1/cliente/cuenta', deNuevo, { method: 'DELETE' });
    const trasBorrar = await registrar('Tercer Nombre', celularNuevo(), intruso.instalacion);
    clientes.push(trasBorrar);
    assert((await pedir(trasBorrar)).status === 403, 'ni borrando la cuenta');
    assert(((await pedir(maria)).status as number) === 201, 'a quien sí es dueña del número no la toca');
    for (const x of await vivos(maria)) if (x.etapa === 'buscando') await cancelar(maria, x.id);

    await quitarTopesPorRed(redis);
    console.log('\n8. Lo que se reforzó el 24/12/2026');
    // El que no es dueño del número no se entera de que ella tiene un taxi.
    await db.query(`update customers set consent_version = 'wa-1', consent_channel = 'whatsapp' where phone = $1`, [`+57${maria.celular}`]);
    assert((await pedir(maria, { cantidad: 5 })).status === 201, 'ella llena su cupo');
    const curioso = await registrar('Un Curioso', maria.celular);
    clientes.push(curioso);
    const respuesta = await pedir(curioso);
    assert(respuesta.status === 400 && !/curso|cupo|taxis/.test(String(respuesta.body.detail)), `a otro con su número no se le dice que ella tiene taxis (${respuesta.status})`, respuesta.body);
    const canal = (await db.query<{ c: string }>(`select consent_channel as c from customers where phone = $1`, [`+57${maria.celular}`])).rows[0]!.c;
    assert(canal === 'whatsapp', `la autorización que dio por WhatsApp no se reemplaza (${canal})`);
    // Una hora pico de verdad (31/12/2026): con cuarenta buscando siguen entrando; con trescientos ya no.
    const uno40 = (await vivos(maria)).find((x) => x.etapa === 'buscando')!;
    const avalancha = (desde: number, hasta: number) => db.query(
      `insert into rides select (jsonb_populate_record(r, jsonb_build_object('id', gen_random_uuid(), 'code', 'AVA-' || n, 'status', 'UNASSIGNED', 'allows_concurrent', true))).*
         from rides r, generate_series(${desde}, ${hasta}) n where r.id = $1`,
      [uno40.id],
    );
    await avalancha(1, 40);
    const otroMas = await registrar('Otro Vecino');
    clientes.push(otroMas);
    const con40 = await pedir(otroMas);
    assert(con40.status === 201, `con cuarenta buscando a la vez siguen entrando (${con40.status})`, con40.body);
    for (const x of await vivos(otroMas)) if (x.etapa === 'buscando') await cancelar(otroMas, x.id);
    await avalancha(41, 300);
    const con300 = await pedir(otroMas);
    assert(con300.status === 429, `con trescientos no entran más (${con300.status})`, con300.body);
    await db.query(`delete from rides where code like 'AVA-%'`);
    assert((await pedir(otroMas)).status === 201, 'y al bajar vuelven a entrar');
    for (const c of [maria, otroMas]) for (const x of await vivos(c)) if (x.etapa === 'buscando') await cancelar(c, x.id);
    // Registros en serie desde la misma red.
    const claves = await redis.keys('*registros-red*');
    for (const k of claves) await redis.set(k, 2000, 'KEEPTTL');
    const serie = await llamar('/v1/cliente/registro', {}, { body: { nombre: 'Uno Más', celular: celularNuevo(), instalacion: randomUUID() } });
    assert(claves.length > 0 && serie.status === 429, `los registros en serie desde una red se frenan (${serie.status})`, serie.body);
    await quitarTopesPorRed(redis);
    // Y taxis en serie: cuentan los taxis, no los pedidos.
    const vecino = await registrar('Otro Vecino Más');
    clientes.push(vecino);
    await pedir(vecino);
    const [taxis] = await redis.keys('*taxis-red*');
    await redis.set(taxis!, 198, 'KEEPTTL');
    const tercero = await registrar('Tercer Vecino');
    clientes.push(tercero);
    const antesDelTercero = (await redis.keys('*cliente:pedidos:*')).length;
    const cinco = await pedir(tercero, { cantidad: 5 });
    assert(cinco.status === 429, `muchos taxis desde una red se frenan (${cinco.status})`, cinco.body);
    assert((await redis.get(taxis!)) === '198', 'y lo que se rechazó no le gasta el cupo a los demás', await redis.get(taxis!));
    const personales = await redis.keys('*cliente:pedidos:*');
    assert(personales.length === antesDelTercero, 'ni el suyo: podrá pedir cuando baje', { antesDelTercero, ahora: personales.length });
    await quitarTopesPorRed(redis);
    // Con un taxi en camino, cerrar sesión lo dejaba sin poder verlo ni cancelarlo.
    const salirConTaxi = await llamar('/v1/cliente/salir', vecino, { method: 'POST' });
    assert(salirConTaxi.status === 400 && (await vivos(vecino)).length > 0, `con un taxi en curso no se cierra la sesión (${salirConTaxi.status})`, salirConTaxi.body);
    for (const x of await vivos(vecino)) if (x.etapa === 'buscando') await cancelar(vecino, x.id);
    // Con la señal mala el pedido puede llegar cortado: no es una falla del servidor.
    const cortado = await fetch(`${BASE}/v1/cliente/viajes`, {
      method: 'POST',
      headers: { authorization: `Bearer ${vecino.token}`, 'content-type': 'application/json' },
      body: '{"direccion":"Calle 8 # 3',
    });
    assert(cortado.status === 400, `un pedido que llega cortado se rechaza sin dañar nada (${cortado.status})`);

    console.log('\n9. Salir y borrar la cuenta');
    await llamar('/v1/cliente/salir', trasBorrar, { method: 'POST' });
    assert((await llamar('/v1/cliente/viajes', trasBorrar)).status === 401, 'al cerrar sesión deja de servir');
    const borrar = await llamar('/v1/cliente/cuenta', maria, { method: 'DELETE' });
    const queda = (await db.query(`select 1 from clientes_app where celular = $1 and nombre = 'María Prueba'`, [`+57${maria.celular}`])).rowCount;
    assert(borrar.status === 204 && queda === 0, 'borrar la cuenta quita su nombre y su celular', borrar.body);
    assert((await db.query(`select 1 from rides where id = $1`, [viaje.id])).rowCount === 1, 'y la carrera sigue en los registros de la empresa');
    // Cerró sesión y volvió a entrar: los registros anteriores también son suyos (27/12/2026).
    const primero = await registrar('Rosa Prueba');
    clientes.push(primero);
    await llamar('/v1/cliente/salir', primero, { method: 'POST' });
    await registrar('Rosa Prueba', primero.celular, primero.instalacion);
    const ajeno = await registrar('Pedro Prueba', celularNuevo(), primero.instalacion);
    const otroTelefono = await registrar('Rosa Prueba', primero.celular);
    clientes.push(ajeno, otroTelefono);
    const ultimo = await registrar('Rosa Prueba', primero.celular, primero.instalacion);
    await llamar('/v1/cliente/cuenta', ultimo, { method: 'DELETE' });
    const deRosa = (await db.query(`select 1 from clientes_app where instalacion = $1 and celular = $2`, [primero.instalacion, `+57${primero.celular}`])).rowCount;
    assert(deRosa === 0, `borrar la cuenta quita también los registros anteriores (${deRosa} quedan)`);
    assert(
      (await llamar('/v1/cliente/cuenta', ajeno)).status === 200 && (await llamar('/v1/cliente/cuenta', otroTelefono)).status === 200,
      'sin tocar a otra persona en ese teléfono, ni ese número en otro',
    );

    console.log('\n10. El celular de muestra');
    const cuantas = async () => Number((await db.query<{ n: string }>(`select count(*) as n from rides`)).rows[0]!.n);
    const carrerasAntes = await cuantas();
    const muestra = await registrar('Google Review', CELULAR_DE_MUESTRA.slice(3));
    clientes.push(muestra);
    const claveMuestra = randomUUID();
    const deMuestra = await pedir(muestra, { cantidad: 2 }, claveMuestra);
    await pedir(muestra, { cantidad: 2 }, claveMuestra);
    let suyos = await vivos(muestra);
    assert(deMuestra.status === 201 && suyos.length === 2 && suyos.every((x) => x.muestra && x.etapa === 'buscando'), 'pide dos, y la repetida no pide más', suyos);
    assert((await pedir(muestra, { cantidad: 4 })).status === 409, 'con el mismo tope de taxis');
    assert((await cuantas()) === carrerasAntes, 'y no se crea ninguna carrera: a nadie le llega');
    await cancelar(muestra, suyos[1]!.id);
    for (const k of [`cliente:muestra:*`, `cliente:muestra-viaje:${suyos[0]!.id}`])
      for (const clave of await redis.keys(`*${k}`)) {
        const texto = (await redis.get(clave))!;
        await redis.set(clave, texto.replace(/"pedidoEn":(\d+)/g, (_t, n: string) => `"pedidoEn":${Number(n) - 30_000}`), 'KEEPTTL');
      }
    suyos = await vivos(muestra);
    assert(suyos[0]!.etapa === 'en_camino' && suyos[0]!.taxi?.posicion != null && suyos[1]!.etapa === 'cancelado', 'uno viene en camino en el mapa y el otro quedó cancelado', suyos);
    const muestraCompartida = await llamar(`/v1/cliente/compartido/${suyos[0]!.enlace}`);
    assert(muestraCompartida.body.etapa === 'en_camino', 'el enlace compartido abre', muestraCompartida.body);
    const otroRevisor = await registrar('Otro Revisor', CELULAR_DE_MUESTRA.slice(3));
    clientes.push(otroRevisor);
    assert((await vivos(otroRevisor)).length === 0 && (await cancelar(otroRevisor, suyos[0]!.id)).status === 404, 'y cada teléfono ve solo lo suyo');
    const fuera = await llamar('/v1/cliente/cuenta', muestra, { method: 'DELETE' });
    assert(fuera.status === 204, 'y puede borrar la cuenta', fuera.body);

    console.log('\n11. Quien pide y cancela seguido');
    await quitarTopesPorRed(redis);
    // Esta parte registra a muchos seguidos: que no la frene el límite general de peticiones.
    for (const k of await redis.keys('*rl:*')) await redis.del(k);
    const avisosOficina: { kind: string; rideId?: string; message: string }[] = [];
    const oficina = io(`${BASE}/rt`, { extraHeaders: { cookie: `tax_session=${SESION}` }, transports: ['websocket'] });
    oficina.on('alert', (x) => avisosOficina.push(x));
    for (let i = 0; i < 40 && !oficina.connected; i++) await espera(250);
    assert(oficina.connected, 'la oficina está conectada');
    const deSuspension = () => avisosOficina.filter((x) => x.kind === 'cliente_suspendido');
    const canson = await registrar('Prueba Cansón');
    clientes.push(canson);
    const antesDe = async (c: Cliente, id: string) => (await llamar(`/v1/cliente/viajes/${id}/cancelacion`, c)).body as unknown as AntesDeCancelar;
    const hastaDe = async (c: Cliente) => ((await llamar('/v1/cliente/cuenta', c)).body as unknown as CuentaDelCliente).suspendidoHasta;
    /** Lo pide y lo deja abierto. */
    const abrir = async (c: Cliente, extra: object = {}) => {
      const r = await pedir(c, extra);
      if (r.status !== 201) throw new Error(`No se pudo pedir (${r.status}) ${JSON.stringify(r.body)}`);
      return (await vivos(c)).filter((x) => x.etapa === 'buscando');
    };
    const lleva = async (c: Cliente) => Number((await db.query<{ n: string }>(`select count(*) as n from cancelaciones_app where instalacion = $1`, [c.instalacion])).rows[0]!.n);

    const grupo = await abrir(canson, { cantidad: 3 });
    for (const x of grupo) await cancelar(canson, x.id);
    assert(grupo.length === 3 && (await lleva(canson)) === 1, `tres taxis de un mismo pedido cuentan como uno (${await lleva(canson)})`);
    // Lleva más de diez minutos esperando: cancelar es razonable.
    const [lento] = await abrir(canson);
    await db.query(`update rides set created_at = created_at - interval '11 minutes' where id = $1`, [lento!.id]);
    assert((await antesDe(canson, lento!.id)).cuenta === false, 'si el taxi se demora, no se le advierte nada');
    await cancelar(canson, lento!.id);
    assert((await lleva(canson)) === 1, 'ni se le cuenta');
    // La cancela la oficina: no es cosa suya.
    const [deOficina] = await abrir(canson);
    const laCancelo = await llamar(`/v1/admin/rides/${deOficina!.id}/cancel`, { panel: true }, { body: { reason: 'La oficina la canceló' } });
    assert(laCancelo.status < 400, `la oficina cancela una (${laCancelo.status})`, laCancelo.body);
    await espera(400);
    assert((await lleva(canson)) === 1, 'la que cancela la oficina tampoco');
    // El taxi llega y nadie sale: el conductor lo marca, y se cuenta sin que él toque nada.
    await llamar('/v1/driver/shift/resume', { token: conductor }, { body: {} });
    await ubicar(SOL);
    const [plantado] = await abrir(canson);
    assert(await aceptar(plantado!.id), 'un conductor va por él');
    await delConductor(`/v1/driver/rides/${plantado!.id}/arrived`);
    const noSale = await delConductor(`/v1/driver/rides/${plantado!.id}/cancel`, { motivo: 'cliente_no_aparece' });
    await espera(600);
    assert(noSale.status < 400 && (await lleva(canson)) === 2, `no salir cuando el taxi llegó también cuenta (${await lleva(canson)})`, noSale.body);
    await llamar('/v1/driver/shift/pause', { token: conductor }, { body: {} });

    // Cierra sesión y vuelve con otro número: la cuenta sigue.
    await llamar('/v1/cliente/salir', canson, { method: 'POST' });
    const otraVez = await registrar('Otro Nombre', celularNuevo(), canson.instalacion);
    clientes.push(otraVez);
    const [tercera] = await abrir(otraVez);
    const aviso3 = await antesDe(otraVez, tercera!.id);
    assert(aviso3.lleva === 2 && aviso3.cuenta, 'registrarse con otro número no la empieza de cero', aviso3);
    await Promise.all([cancelar(otraVez, tercera!.id), cancelar(otraVez, tercera!.id)]);
    assert((await lleva(canson)) === 3, `tocar dos veces cuenta una (${await lleva(canson)})`);
    // Borra la cuenta y entra desde otro navegador con ese mismo número.
    await llamar('/v1/cliente/cuenta', otraVez, { method: 'DELETE' });
    const otroNavegador = await registrar('Otro Nombre', otraVez.celular);
    clientes.push(otroNavegador);
    const [cuarta] = await abrir(otroNavegador);
    assert((await antesDe(otroNavegador, cuarta!.id)).lleva === 1, 'ni borrar la cuenta y entrar en otro navegador: lo de ese número sigue');
    await cancelar(otroNavegador, cuarta!.id);
    const devuelta = await registrar('Otro Nombre', otraVez.celular, canson.instalacion);
    clientes.push(devuelta);
    const [quinta] = await abrir(devuelta);
    const aviso5 = await antesDe(devuelta, quinta!.id);
    assert(aviso5.lleva === 4 && aviso5.cuenta && (await hastaDe(devuelta)) === null && deSuspension().length === 0, 'con cuatro todavía puede pedir, y se le advierte', aviso5);
    await cancelar(devuelta, quinta!.id);
    const horas = (Date.parse((await hastaDe(devuelta)) ?? '') - Date.now()) / 3600_000;
    assert(horas > 11.9 && horas <= 12.01, `a la quinta queda suspendido doce horas (${horas.toFixed(2)})`);
    const frenado = await pedir(devuelta);
    assert(frenado.status === 403 && frenado.body.code === 'CUSTOMER_SUSPENDED' && /Podrá pedir de nuevo.*(hoy|mañana) a las? \d/.test(String(frenado.body.detail)), `y no puede pedir (${frenado.status})`, frenado.body);
    await espera(400);
    assert(deSuspension().length === 1 && deSuspension()[0]!.rideId === quinta!.id, 'la oficina recibe un solo aviso, con la carrera', deSuspension());
    assert(!/Otro Nombre|Cansón|\+57/.test(deSuspension()[0]?.message ?? 'Cansón'), 'sin su nombre ni su número');
    const guardado = JSON.stringify((await db.query(`select * from cancelaciones_app where instalacion = $1`, [canson.instalacion])).rows);
    assert(!guardado.includes(canson.celular) && !guardado.includes(otraVez.celular), 'y lo que se guarda no deja leer su número');
    const nuevoRegistro = await registrar('Tercer Nombre', celularNuevo(), canson.instalacion);
    clientes.push(nuevoRegistro);
    assert((await pedir(nuevoRegistro)).status === 403, 'registrarse otra vez no la quita');
    const vecina = await registrar('Una Vecina');
    clientes.push(vecina);
    assert((await hastaDe(vecina)) === null, 'a los demás no los toca');

    const cuentaApp = (await db.query<{ id: string }>(`select cliente_app_id as id from rides where id = $1`, [quinta!.id])).rows[0]!.id;
    const ficha = await llamar(`/v1/admin/clientes-app/${cuentaApp}`, { panel: true });
    assert(ficha.body.bloqueado === false && typeof ficha.body.suspendidoHasta === 'string', 'la oficina lo ve en la carrera', ficha.body);
    assert((await llamar(`/v1/admin/clientes-app/${cuentaApp}/suspension`, {}, { method: 'DELETE' })).status === 401, 'sin sesión de la oficina no se quita');
    assert((await llamar(`/v1/admin/clientes-app/${cuentaApp}/suspension`, devuelta, { method: 'DELETE' })).status === 401, 'ni con la sesión del cliente');
    assert((await llamar(`/v1/admin/clientes-app/${cuentaApp}/suspension`, { panel: true }, { method: 'DELETE' })).status === 204, 'la oficina la quita');
    const [libre] = await abrir(devuelta);
    assert((await antesDe(devuelta, libre!.id)).lleva === 0, 'vuelve a pedir, con la cuenta en cero');
    assert((await llamar(`/v1/cliente/viajes/${libre!.id}/cancelacion`, vecina)).status === 404, 'nadie consulta el viaje de otro');
    await cancelar(devuelta, libre!.id);
    // Se le acaba sola.
    await db.query(`update cancelaciones_app set suspendido_hasta = now() + interval '2 seconds' where instalacion = $1`, [canson.instalacion]);
    assert((await hastaDe(devuelta)) !== null, 'mientras dura, sigue');
    await espera(2200);
    assert((await hastaDe(devuelta)) === null, 'y al pasar el tiempo se acaba sola');
    // Las de ayer ya no cuentan.
    await db.query(`delete from cancelaciones_app where instalacion = $1`, [canson.instalacion]);
    await db.query(
      `insert into cancelaciones_app (id, instalacion, huella, pedido_en, creada_en)
       select gen_random_uuid(), $1, 'prueba', now() - interval '25 hours' - n * interval '1 minute', now() - interval '25 hours' from generate_series(1, 4) n`,
      [canson.instalacion],
    );
    const [deHoy] = await abrir(devuelta);
    assert((await antesDe(devuelta, deHoy!.id)).lleva === 0, 'las de hace más de un día no cuentan');
    await cancelar(devuelta, deHoy!.id);
    oficina.disconnect();
  } finally {
    await db.query(`delete from rides where code like 'AVA-%'`);
    for (const k of await redis.keys('*cliente:muestra*')) await redis.del(k);
    if (conductor) await delConductor('/v1/driver/shift/close');
    await db.query(`update drivers set active = false where code = $1 and es_prueba`, [CODIGO]);
    for (const c of clientes) {
      const abiertas = await db.query<{ id: string }>(
        `select r.id from rides r join customers c on c.id = r.customer_id where c.phone = $1 and r.status not in ('COMPLETED','CANCELLED')`,
        [`+57${c.celular}`],
      );
      for (const r of abiertas.rows) await llamar(`/v1/rides/${r.id}/cancel`, { clave: true }, { body: { reason: 'Limpieza de la prueba' } });
      await db.query(`delete from cancelaciones_app where instalacion = $1`, [c.instalacion]);
      await db.query(`delete from clientes_app where instalacion = $1`, [c.instalacion]);
    }
    await db.query(`delete from sessions where user_id = $1`, [USUARIO]);
    await quitarTopesPorRed(redis);
    redis.disconnect();
    falso?.close();
    await db.end();
  }
  console.log(fallos === 0 ? '\nTodo bien.' : `\n${fallos} fallos.`);
  if (fallos > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
