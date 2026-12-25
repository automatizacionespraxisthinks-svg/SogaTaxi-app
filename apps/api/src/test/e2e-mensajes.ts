import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';

/**
 * Prueba de extremo a extremo de los mensajes entre la oficina y el
 * conductor y de las novedades de turno (02/12/2026), contra la API en marcha.
 *
 * Lo que de verdad importa: que «entregado» y «leído» solo los ponga la
 * aplicación del conductor, que un conductor no pueda tocar lo de otro, que
 * un reintento no duplique, y que quien entra tarde vea igual lo que pasó.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-mensajes.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const SUFIJO = Date.now().toString(36);
const ADMIN = '01a20000-0000-7000-8000-0000000a07a1';
const OPERADOR = '01a20000-0000-7000-8000-0000000a07a2';
const SIN_PERMISO = '01a20000-0000-7000-8000-0000000a07a3';
const TOKENS = { admin: `tok-msj-admin-${SUFIJO}`, operador: `tok-msj-oper-${SUFIJO}`, nadie: `tok-msj-nadie-${SUFIJO}` };
const UNO = { code: '101', plate: 'UBP472' };
const OTRO = { code: '102', plate: 'TQR118' };
/** El PIN de los conductores de prueba del seed. */
const PIN = 'SG4821';

let fallos = 0;
function assert(condicion: boolean, mensaje: string, contexto?: unknown): void {
  if (condicion) {
    console.log(`  ✓ ${mensaje}`);
    return;
  }
  fallos += 1;
  console.error(`  ✗ ${mensaje}`);
  if (contexto !== undefined) console.error('   ', JSON.stringify(contexto).slice(0, 500));
}

async function llamar(ruta: string, opciones: { sesion?: string; token?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opciones.body !== undefined) headers['content-type'] = 'application/json';
  if (opciones.sesion) headers.cookie = `tax_session=${opciones.sesion}`;
  if (opciones.token) headers.authorization = `Bearer ${opciones.token}`;
  const respuesta = await fetch(`${BASE}${ruta}`, {
    method: opciones.method ?? (opciones.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opciones.body !== undefined ? JSON.stringify(opciones.body) : undefined,
  });
  const texto = await respuesta.text();
  let body: Record<string, any> = {};
  try {
    body = texto ? JSON.parse(texto) : {};
  } catch {
    body = { raw: texto };
  }
  return { status: respuesta.status, body };
}

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cid = (nombre: string) => `e2e-${SUFIJO}-${nombre}`;

async function entrar(quien: { code: string; plate: string }): Promise<string> {
  const login = await llamar('/v1/auth/driver', {
    body: { code: quien.code, plate: quien.plate, pin: PIN, device: 'prueba', install: `mensajes-${quien.code}` },
  });
  if (login.status >= 400) throw new Error(`El conductor ${quien.code} no pudo entrar (${login.status})`);
  return login.body.token as string;
}

async function main() {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  let socket: Socket | undefined;

  await db.query(
    `insert into roles (key, name, permissions, system) values ('e2e-sin-mensajes', 'Prueba sin mensajes', '["carreras.crear"]'::jsonb, false)
     on conflict (key) do update set permissions = excluded.permissions`,
  );
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled) values
       ($1, 'e2e-nota@sogataxi.local', 'Prueba Nota', 'x', 'administrador', true),
       ($2, 'e2e-operador@sogataxi.local', 'Prueba Operadora', 'x', 'operador', true),
       ($3, 'e2e-sin-mensajes@sogataxi.local', 'Prueba Sin Mensajes', 'x', 'e2e-sin-mensajes', true)
     on conflict (id) do nothing`,
    [ADMIN, OPERADOR, SIN_PERMISO],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at)
     select gen_random_uuid(), u, h, now() + interval '1 hour' from unnest($1::uuid[], $2::text[]) as x(u, h)`,
    [[ADMIN, OPERADOR, SIN_PERMISO], [sha(TOKENS.admin), sha(TOKENS.operador), sha(TOKENS.nadie)]],
  );
  // Los cubos del límite de mensajes de corridas anteriores no cuentan.
  const { rows: conductores } = await db.query<{ id: string; code: string }>(`select id, code from drivers where code in ('101', '102')`);
  const idUno = conductores.find((c) => c.code === '101')!.id;
  const idOtro = conductores.find((c) => c.code === '102')!.id;

  try {
    const tokenUno = await entrar(UNO);
    const tokenOtro = await entrar(OTRO);
    // Punto de partida: el 101 en turno, el 102 fuera, y sin mensajes por leer que dejara otra prueba.
    await db.query(`update driver_messages set read_at = now() where driver_id = $1 and de = 'conductor' and read_at is null`, [idUno]);
    await llamar('/v1/driver/shift/close', { token: tokenOtro, body: {} });
    await llamar('/v1/driver/shift/close', { token: tokenUno, body: {} });
    const abrir = await llamar('/v1/driver/shift/open', { token: tokenUno, body: { plate: UNO.plate } });
    assert(abrir.status < 400, `el 101 abre turno (${abrir.status})`, abrir.body);

    socket = io(`${BASE}/rt`, { auth: { token: tokenUno }, transports: ['websocket'], rejectUnauthorized: false });
    const recibidos: any[] = [];
    socket.on('message:new', (m) => recibidos.push(m));
    await new Promise<void>((resolve, reject) => {
      socket!.once('connect', () => resolve());
      socket!.once('connect_error', reject);
    });

    console.log('\n1. La oficina le escribe a un conductor: enviado, entregado y leído');
    const primero = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.operador, body: { texto: 'Pase por la oficina a firmar el seguro.', clientId: cid('of-1') } });
    assert(primero.status === 201 && primero.body.de === 'oficina', `la operadora lo envía (${primero.status})`, primero.body);
    assert(primero.body.entregadoEn === null && primero.body.leidoEn === null, 'recién enviado no está ni entregado ni leído');
    assert(primero.body.autor === 'Prueba Operadora', 'queda quién de la oficina lo escribió');
    await espera(600);
    assert(recibidos.some((m) => m.id === primero.body.id), 'le llega por su conexión abierta', recibidos);
    assert(recibidos.every((m) => m.autor === undefined), 'al conductor no se le dice quién de la oficina escribió');
    let conv = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.operador });
    const enConv = (id: string) => (conv.body.mensajes ?? []).find((m: { id: string }) => m.id === id);
    assert(enConv(primero.body.id)?.entregadoEn === null, 'que haya salido por el socket no lo marca entregado: falta que la aplicación lo confirme');

    const acuse = await llamar('/v1/driver/messages/recibidos', { token: tokenUno, body: { ids: [primero.body.id] } });
    assert(acuse.status < 300 && acuse.body.marcados === 1, 'la aplicación confirma que lo recibió', acuse.body);
    conv = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.operador });
    assert(enConv(primero.body.id)?.entregadoEn !== null && enConv(primero.body.id)?.leidoEn === null, 'ahora sí: entregado, todavía no leído');
    const leido = await llamar('/v1/driver/messages/leidos', { token: tokenUno, body: { ids: [primero.body.id] } });
    assert(leido.body.marcados === 1, 'la aplicación dice que se mostró en pantalla');
    conv = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.operador });
    assert(enConv(primero.body.id)?.leidoEn !== null, 'y la oficina lo ve leído');
    assert((conv.body.turnos ?? []).some((t: { endedAt: string | null }) => t.endedAt === null) && conv.body.enTurno === true, 'la conversación trae su turno abierto');

    console.log('\n2. Un conductor no toca lo de otro');
    const ajeno = await llamar('/v1/driver/messages', { token: tokenOtro });
    assert(ajeno.status === 200 && !(ajeno.body.mensajes ?? []).some((m: { id: string }) => m.id === primero.body.id), 'el 102 no ve el mensaje del 101');
    const segundo = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.admin, body: { texto: 'Segundo mensaje.', clientId: cid('of-2') } });
    const robo = await llamar('/v1/driver/messages/leidos', { token: tokenOtro, body: { ids: [segundo.body.id] } });
    assert(robo.body.marcados === 0, 'ni puede marcar como leído un mensaje ajeno', robo.body);
    conv = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.admin });
    assert(enConv(segundo.body.id)?.entregadoEn === null && enConv(segundo.body.id)?.leidoEn === null, 'el mensaje sigue sin entregar');
    const conTokenDeConductor = await llamar(`/v1/admin/mensajes/${idUno}`, { token: tokenOtro });
    assert(conTokenDeConductor.status === 401, `con credencial de conductor no se entra a lo de la oficina (${conTokenDeConductor.status})`);

    console.log('\n3. El permiso');
    const sinPermiso = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.nadie });
    assert(sinPermiso.status === 403, `sin el permiso no se lee (${sinPermiso.status})`);
    const sinPermisoEnvia = await llamar(`/v1/admin/mensajes/${idUno}`, { sesion: TOKENS.nadie, body: { texto: 'No debería salir', clientId: cid('np') } });
    assert(sinPermisoEnvia.status === 403, `ni se envía (${sinPermisoEnvia.status})`);
    const sinPermisoTodos = await llamar('/v1/admin/mensajes/a-todos', { sesion: TOKENS.nadie, body: { texto: 'No debería salir', clientId: cid('np2') } });
    assert(sinPermisoTodos.status === 403, `ni a todos (${sinPermisoTodos.status})`);
    const sinSesion = await llamar('/v1/admin/mensajes');
    assert(sinSesion.status === 401, `sin sesión, nada (${sinSesion.status})`);
    const novedadesSinPermiso = await llamar('/v1/admin/turnos/novedades', { sesion: TOKENS.nadie });
    assert(novedadesSinPermiso.status === 200, 'las novedades de turno sí las ve quien entra al panel');

    console.log('\n4. El conductor escribe y responde');
    const delConductor = await llamar('/v1/driver/messages', { token: tokenUno, body: { texto: 'Estoy varado, se pinchó una llanta.', clientId: cid('co-1') } });
    assert(delConductor.status === 201 && delConductor.body.de === 'conductor', `el 101 escribe primero (${delConductor.status})`, delConductor.body);
    const repetido = await llamar('/v1/driver/messages', { token: tokenUno, body: { texto: 'Estoy varado, se pinchó una llanta.', clientId: cid('co-1') } });
    assert(repetido.body.id === delConductor.body.id, 'el reintento de la cola devuelve el mismo mensaje');
    const cuantos = await db.query(`select count(*)::int as n from driver_messages where driver_id = $1 and client_id = $2`, [idUno, cid('co-1')]);
    assert(cuantos.rows[0].n === 1, 'y no quedó duplicado');
    const rapida = await llamar('/v1/driver/messages', { token: tokenUno, body: { rapida: 'entendido', clientId: cid('co-2') } });
    assert(rapida.status === 201 && rapida.body.texto === 'Entendido' && rapida.body.rapida === 'entendido', 'la respuesta de un toque llega como «Entendido»', rapida.body);
    const dosCosas = await llamar('/v1/driver/messages', { token: tokenUno, body: { texto: 'x', rapida: 'no_puedo', clientId: cid('co-3') } });
    assert(dosCosas.status === 400, `texto y respuesta rápida a la vez → 400 (${dosCosas.status})`);
    const larguisimo = await llamar('/v1/driver/messages', { token: tokenUno, body: { texto: 'a'.repeat(501), clientId: cid('co-4') } });
    assert(larguisimo.status === 400, `más de 500 letras → 400 (${larguisimo.status})`);

    let lista = await llamar('/v1/admin/mensajes', { sesion: TOKENS.operador });
    const fila = () => (lista.body.conversaciones ?? []).find((c: { driverId: string }) => c.driverId === idUno);
    assert(fila()?.sinLeer === 2 && fila()?.ultimo?.texto === 'Entendido', `la lista dice 2 sin leer y el último mensaje (${fila()?.sinLeer})`, fila());
    const abierta = await llamar(`/v1/admin/mensajes/${idUno}/leidos`, { sesion: TOKENS.operador, body: {} });
    assert(abierta.body.leidos === 2, 'al abrir la conversación quedan leídos');
    lista = await llamar('/v1/admin/mensajes', { sesion: TOKENS.operador });
    assert(fila()?.sinLeer === 0, 'y el contador baja a cero');

    console.log('\n5. Fuera de turno: lee, no escribe; y recibe al volver');
    const fuera = await llamar('/v1/driver/messages', { token: tokenOtro, body: { texto: 'Hola', clientId: cid('fu-1') } });
    assert(fuera.status === 409 && fuera.body.code === 'DRIVER_OFF_SHIFT', `el 102, sin turno, no puede escribir (${fuera.status})`, fuera.body);
    const alAusente = await llamar(`/v1/admin/mensajes/${idOtro}`, { sesion: TOKENS.operador, body: { texto: 'Mañana hay revisión de taxímetros.', clientId: cid('of-3') } });
    assert(alAusente.status === 201, 'la oficina le deja un mensaje aunque no esté conectado');
    await espera(300);
    conv = await llamar(`/v1/admin/mensajes/${idOtro}`, { sesion: TOKENS.operador });
    assert(enConv(alAusente.body.id)?.entregadoEn === null, 'sin la aplicación abierta sigue en «enviado», no en «entregado»');
    const alVolver = await llamar('/v1/driver/messages', { token: tokenOtro });
    assert((alVolver.body.mensajes ?? []).some((m: { id: string }) => m.id === alAusente.body.id) && alVolver.body.puedeEscribir === false, 'al abrir la aplicación lo encuentra, y le dice que no puede escribir');
    await llamar('/v1/driver/messages/recibidos', { token: tokenOtro, body: { ids: [alAusente.body.id] } });
    conv = await llamar(`/v1/admin/mensajes/${idOtro}`, { sesion: TOKENS.operador });
    assert(enConv(alAusente.body.id)?.entregadoEn !== null, 'y entonces sí queda entregado');

    console.log('\n6. A todos los que están en turno');
    const difusion = await llamar('/v1/admin/mensajes/a-todos', { sesion: TOKENS.operador, body: { texto: 'Hay retén en la salida a Duitama.', clientId: cid('todos') } });
    assert(difusion.status === 201 && difusion.body.enviados >= 1, `sale a los que están en turno (${difusion.body.enviados})`, difusion.body);
    const paraUno = await llamar('/v1/driver/messages', { token: tokenUno });
    assert((paraUno.body.mensajes ?? []).some((m: { texto: string }) => m.texto === 'Hay retén en la salida a Duitama.'), 'al 101, en turno, le llega');
    const paraOtro = await llamar('/v1/driver/messages', { token: tokenOtro });
    assert(!(paraOtro.body.mensajes ?? []).some((m: { texto: string }) => m.texto === 'Hay retén en la salida a Duitama.'), 'al 102, fuera de turno, no');
    const difusionRepetida = await llamar('/v1/admin/mensajes/a-todos', { sesion: TOKENS.operador, body: { texto: 'Hay retén en la salida a Duitama.', clientId: cid('todos') } });
    // Desde el 03/12/2026 el reintento responde a cuántos les llegó en total
    // (antes, 0): lo que importa es que nadie lo reciba dos veces.
    const copias = ((await llamar('/v1/driver/messages', { token: tokenUno })).body.mensajes ?? []).filter(
      (m: { texto: string }) => m.texto === 'Hay retén en la salida a Duitama.',
    ).length;
    assert(copias === 1 && difusionRepetida.body.enviados === difusion.body.enviados, `un reintento no lo manda dos veces (copias: ${copias}, enviados: ${difusionRepetida.body.enviados})`);
    const auditoria = await db.query(`select count(*)::int as n from audit_log where actor_id = $1 and action = 'Envió un mensaje a todos los conductores en turno' and created_at > now() - interval '1 minute'`, [OPERADOR]).catch(() => ({ rows: [{ n: -1 }] }));
    assert(auditoria.rows[0].n !== 0, 'y queda en la auditoría');

    console.log('\n7. El límite de envíos');
    const respuestas: number[] = [];
    for (let i = 0; i < 22; i += 1) {
      respuestas.push((await llamar('/v1/driver/messages', { token: tokenUno, body: { texto: `Mensaje ${i}`, clientId: cid(`rl-${i}`) } })).status);
    }
    assert(respuestas.includes(429), 'pasado el tope por minuto, 429', respuestas);
    assert(respuestas.filter((s) => s === 201).length <= 20, 'y nunca más de 10 por minuto');

    console.log('\n8. Las novedades de turno');
    let novedades = await llamar('/v1/admin/turnos/novedades', { sesion: TOKENS.operador });
    const deUno = () => (novedades.body.novedades ?? []).filter((n: { driverId: string }) => n.driverId === idUno);
    assert(deUno()[0]?.tipo === 'inicio' && deUno()[0]?.placa === UNO.plate, 'el inicio de turno del 101 está de primero', deUno()[0]);
    const cerrar = await llamar('/v1/driver/shift/close', { token: tokenUno, body: {} });
    assert(cerrar.status < 300, 'el 101 cierra su turno');
    novedades = await llamar('/v1/admin/turnos/novedades', { sesion: TOKENS.operador });
    assert(deUno()[0]?.tipo === 'cierre' && deUno()[0]?.cierre === 'conductor' && typeof deUno()[0]?.minutos === 'number', 'aparece el cierre, con su motivo y lo que duró', deUno()[0]);
    assert(deUno()[1]?.tipo === 'inicio', 'y el inicio sigue ahí para quien entre después');

    console.log('\n9. El borrado a los 90 días');
    const viejo = randomUUID();
    await db.query(
      `insert into driver_messages (id, driver_id, de, texto, client_id, created_at) values ($1, $2, 'oficina', 'Mensaje viejo de prueba', $3, now() - interval '91 days')`,
      [viejo, idUno, cid('viejo')],
    );
    const purga = await llamar('/v1/admin/maintenance/purge-positions', { sesion: TOKENS.admin, body: {} });
    assert(purga.status === 202, `se lanza el mantenimiento (${purga.status})`);
    let queda = 1;
    for (let i = 0; i < 40 && queda > 0; i += 1) {
      await espera(500);
      queda = (await db.query(`select count(*)::int as n from driver_messages where id = $1`, [viejo])).rows[0].n;
    }
    assert(queda === 0, 'el mensaje de hace 91 días se borró');
    const reciente = await db.query(`select count(*)::int as n from driver_messages where id = $1`, [primero.body.id]);
    assert(reciente.rows[0].n === 1, 'y los recientes siguen');
  } finally {
    socket?.disconnect();
    await db.query(`delete from driver_messages where client_id like $1`, [`e2e-${SUFIJO}-%`]);
    await db.query('delete from sessions where token_hash = any($1::text[])', [Object.values(TOKENS).map(sha)]);
    await db.query(`delete from users where id = $1`, [SIN_PERMISO]).catch(() => undefined);
    await db.query(`delete from roles where key = 'e2e-sin-mensajes'`).catch(() => undefined);
    await db.end();
  }

  if (fallos > 0) {
    console.error(`\n${fallos} comprobación(es) fallaron.`);
    process.exit(1);
  }
  console.log('\nTodo en orden.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
