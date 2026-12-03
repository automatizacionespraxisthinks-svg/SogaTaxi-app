import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';

/**
 * Prueba de extremo a extremo de la nota de la oficina sobre un cliente
 * (02/12/2026), contra la API en marcha.
 *
 * Comprueba que se guarda, se lee y se edita por el celular; que sirve para
 * un cliente que todavía no existe; que tiene tope; que sin sesión no se
 * puede; y, sobre todo, que NO sale de la oficina: ni en la API pública, ni
 * en el evento hacia n8n, ni en la oferta. Al final borra lo suyo.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-nota-del-cliente.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SUFIJO = Date.now().toString(36);
const TOKEN = `token-e2e-nota-${SUFIJO}`;
const USUARIO = '01a20000-0000-7000-8000-0000000a07a1';
const NOMBRE = 'Prueba Nota';
/** Un texto que no puede aparecer en ningún otro lado: se busca tal cual. */
const SECRETO = `NOTA-SOLO-OFICINA-${SUFIJO}`;

let fallos = 0;
function assert(condicion: boolean, mensaje: string, contexto?: unknown): void {
  if (condicion) {
    console.log(`  ✓ ${mensaje}`);
    return;
  }
  fallos += 1;
  console.error(`  ✗ ${mensaje}`);
  if (contexto !== undefined) console.error('   ', JSON.stringify(contexto).slice(0, 400));
}

async function llamar(ruta: string, opciones: { method?: string; body?: unknown; panel?: boolean; anonimo?: boolean } = {}) {
  const cabeceras: Record<string, string> = { 'content-type': 'application/json' };
  if (opciones.anonimo) {
    // Ni sesión ni clave.
  } else if (opciones.panel) cabeceras.cookie = `tax_session=${TOKEN}`;
  else cabeceras['x-api-key'] = API_KEY!;
  const respuesta = await fetch(`${BASE}${ruta}`, {
    method: opciones.method ?? 'GET',
    headers: cabeceras,
    body: opciones.body === undefined ? undefined : JSON.stringify(opciones.body),
  });
  const texto = await respuesta.text();
  let body: Record<string, any> = {};
  try {
    body = texto ? JSON.parse(texto) : {};
  } catch {
    body = { raw: texto };
  }
  return { status: respuesta.status, body, texto };
}

const celular = () => `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

async function main() {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const hash = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-nota@sogataxi.local', $2, 'x', 'administrador', true)
     on conflict (id) do nothing`,
    [USUARIO, NOMBRE],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [USUARIO, hash],
  );

  const telefono = celular();
  const telefonoNuevo = celular();
  const carreras: string[] = [];

  try {
    console.log('\n1. Un cliente que ya pidió un taxi');
    const carrera = await llamar('/v1/rides', {
      method: 'POST',
      body: { customerPhone: telefono, customerName: 'Cliente Nota', pickup: { text: 'Calle 12 # 10-45', point: { lat: 5.7156, lng: -72.9273 } } },
    });
    if (carrera.body.id) carreras.push(carrera.body.id);
    assert(carrera.status === 201, `se crea la carrera (${carrera.status})`, carrera.body);

    const sinNota = await llamar('/v1/admin/rides/cliente', { method: 'POST', panel: true, body: { telefono } });
    assert(sinNota.status === 200 && sinNota.body.cliente?.nota === null, 'al principio no tiene nota', sinNota.body);

    const guardada = await llamar('/v1/admin/rides/cliente/nota', {
      method: 'PUT',
      panel: true,
      body: { telefono, nota: `  ${SECRETO} hay que timbrar  ` },
    });
    assert(guardada.status === 200, `se guarda (${guardada.status})`, guardada.body);
    assert(guardada.body.nota?.texto === `${SECRETO} hay que timbrar`, 'sin los espacios de los lados', guardada.body);
    assert(guardada.body.nota?.por === NOMBRE && Boolean(guardada.body.nota?.en), 'con quién la escribió y cuándo', guardada.body);

    const leida = await llamar('/v1/admin/rides/cliente', { method: 'POST', panel: true, body: { telefono: telefono.slice(3) } });
    assert(leida.body.cliente?.nota?.texto === `${SECRETO} hay que timbrar`, 'aparece al digitar el celular', leida.body);

    const editada = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', panel: true, body: { telefono, nota: `${SECRETO} segunda` } });
    assert(editada.body.nota?.texto === `${SECRETO} segunda`, 'se puede editar', editada.body);

    const ficha = await llamar(`/v1/admin/rides/${carrera.body.id}`, { panel: true });
    assert(ficha.body.notaDelCliente?.texto === `${SECRETO} segunda`, 'sale en la ficha de su carrera, en el panel', ficha.body.notaDelCliente);

    console.log('\n2. No sale de la oficina');
    const publica = await llamar(`/v1/rides/${carrera.body.id}`);
    assert(publica.status === 200 && !publica.texto.includes(SECRETO), 'la API pública no la devuelve en la carrera');
    const listado = await llamar('/v1/rides');
    assert(!listado.texto.includes(SECRETO), 'ni en el listado público');
    const conocido = await llamar(`/v1/customers/conocido?telefono=${encodeURIComponent(telefono)}`);
    assert(!conocido.texto.includes(SECRETO), 'ni en «cliente conocido»');
    const eventos = await db.query<{ n: string }>(
      `select count(*)::text as n from outbox_events where payload::text like $1`,
      [`%${SECRETO}%`],
    );
    assert(eventos.rows[0]?.n === '0', `ningún evento hacia n8n la lleva (${eventos.rows[0]?.n})`);
    const ofertas = await db.query<{ n: string }>(
      `select count(*)::text as n from rides where id = $1 and (notes like $2 or pickup_reference like $2 or pickup_text like $2)`,
      [carrera.body.id, `%${SECRETO}%`],
    );
    assert(ofertas.rows[0]?.n === '0', 'ni se copia a lo que lee el conductor (dirección, referencia, notas de la carrera)');

    console.log('\n3. Lo que se rechaza');
    const larga = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', panel: true, body: { telefono, nota: 'x'.repeat(501) } });
    assert(larga.status === 400, `más de 500 caracteres → 400 (${larga.status})`);
    const tope = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', panel: true, body: { telefono, nota: 'y'.repeat(500) } });
    assert(tope.status === 200, `500 justos sí (${tope.status})`);
    const sinSesion = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', anonimo: true, body: { telefono, nota: 'hola' } });
    assert(sinSesion.status === 401 || sinSesion.status === 403, `sin sesión no se puede (${sinSesion.status})`);
    const conClave = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', body: { telefono, nota: 'hola' } });
    assert(conClave.status === 401 || conClave.status === 403, `con la clave de la API pública tampoco (${conClave.status})`);

    console.log('\n4. Borrarla y la bitácora');
    const borrada = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', panel: true, body: { telefono, nota: '   ' } });
    assert(borrada.status === 200 && borrada.body.nota === null, 'vacía, se borra', borrada.body);
    const bitacora = await db.query<{ n: string; conTexto: string }>(
      `select count(*)::text as n,
              count(*) filter (where coalesce(before::text, '') like $2 or coalesce(after::text, '') like $2)::text as "conTexto"
         from audit_log where actor_id = $1 and entity = 'customers'`,
      [USUARIO, `%${SECRETO}%`],
    );
    assert(Number(bitacora.rows[0]?.n) >= 3, `cada cambio quedó en la bitácora (${bitacora.rows[0]?.n})`);
    assert(bitacora.rows[0]?.conTexto === '0', 'y la bitácora no copia el texto de la nota');

    console.log('\n5. Un cliente que todavía no existe');
    const nadie = await llamar('/v1/admin/rides/cliente', { method: 'POST', panel: true, body: { telefono: telefonoNuevo } });
    assert(nadie.body.cliente === null, 'no existe todavía');
    const antes = await llamar('/v1/admin/rides/cliente/nota', { method: 'PUT', panel: true, body: { telefono: telefonoNuevo, nota: `${SECRETO} nuevo` } });
    assert(antes.status === 200 && antes.body.nota?.texto === `${SECRETO} nuevo`, 'la nota se guarda antes de su primera carrera', antes.body);
    const sigueNuevo = await llamar(`/v1/customers/conocido?telefono=${encodeURIComponent(telefonoNuevo)}`);
    assert(sigueNuevo.body.conocido === false, 'y sigue contando como cliente nuevo (recibirá el aviso de privacidad)', sigueNuevo.body);
    const primera = await llamar('/v1/rides', {
      method: 'POST',
      body: { customerPhone: telefonoNuevo, customerName: 'Cliente Nuevo', pickup: { text: 'Carrera 11 # 14-20', point: { lat: 5.7156, lng: -72.9273 } } },
    });
    if (primera.body.id) carreras.push(primera.body.id);
    assert(primera.status === 201, `su primera carrera se crea (${primera.status})`, primera.body);
    const conNota = await llamar('/v1/admin/rides/cliente', { method: 'POST', panel: true, body: { telefono: telefonoNuevo } });
    assert(conNota.body.cliente?.nota?.texto === `${SECRETO} nuevo`, 'y conserva la nota', conNota.body);
    assert(conNota.body.cliente?.nombre === 'Cliente Nuevo', 'con el nombre de la carrera');

    console.log('\n6. Datos del titular y supresión');
    const { rows: filas } = await db.query<{ id: string }>('select id from customers where phone = $1', [telefonoNuevo]);
    const clienteId = filas[0]!.id;
    const datos = await llamar(`/v1/admin/customers/${clienteId}/datos`, { panel: true });
    assert(datos.body.titular?.notaDeLaOficina === `${SECRETO} nuevo`, 'la consulta del titular incluye la nota', datos.body.titular);
    await llamar(`/v1/rides/${primera.body.id}/cancel`, { method: 'POST', body: { reason: 'Fin de la prueba de la nota' } });
    const suprimido = await llamar(`/v1/admin/customers/${clienteId}/suprimir`, {
      method: 'POST',
      panel: true,
      body: { motivo: 'Prueba de extremo a extremo de la nota del cliente' },
    });
    assert(suprimido.status < 300, `se suprimen sus datos (${suprimido.status})`, suprimido.body);
    const trasSuprimir = await db.query<{ nota: string | null; por: string | null }>(
      'select nota_operadora as nota, nota_por as por from customers where id = $1',
      [clienteId],
    );
    assert(trasSuprimir.rows[0]?.nota === null && trasSuprimir.rows[0]?.por === null, 'y la nota se borra con ellos', trasSuprimir.rows[0]);
  } finally {
    for (const id of carreras) {
      await llamar(`/v1/rides/${id}/cancel`, { method: 'POST', body: { reason: 'Fin de la prueba de la nota' } });
    }
    await db.query('update customers set nota_operadora = null, nota_por = null, nota_en = null where phone = any($1::text[])', [
      [telefono, telefonoNuevo],
    ]);
    await db.query('delete from sessions where user_id = $1', [USUARIO]);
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
