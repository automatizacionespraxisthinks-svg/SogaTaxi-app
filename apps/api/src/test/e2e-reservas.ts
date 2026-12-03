import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';

/**
 * Prueba de extremo a extremo de la reserva de servicios (02/12/2026),
 * contra la API en marcha.
 *
 * Comprueba que una reserva se guarda sin buscar taxi ni avisarle a nadie,
 * que no ocupa al cliente, que el agente de WhatsApp no la ve, que se le
 * puede cambiar la hora y cancelar, que se lanza SOLA cuando llega su hora
 * (espera la pasada de cada minuto: tarda hasta dos minutos), que una a la
 * que se le pasó la hora también se lanza sola (desde el 03/12/2026; antes
 * esperaba a la oficina), y lo que se rechaza. Al final
 * cancela lo suyo.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-reservas.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SUFIJO = Date.now().toString(36);
const TOKEN = `token-e2e-reservas-${SUFIJO}`;
const USUARIO = '01a20000-0000-7000-8000-0000000a07a1';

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

async function llamar(ruta: string, opciones: { method?: string; body?: unknown; panel?: boolean; anonimo?: boolean; clave?: string } = {}) {
  const cabeceras: Record<string, string> = {};
  if (opciones.body !== undefined) cabeceras['content-type'] = 'application/json';
  if (opciones.anonimo) {
    // Ni sesión ni clave.
  } else if (opciones.panel) cabeceras.cookie = `tax_session=${TOKEN}`;
  else cabeceras['x-api-key'] = API_KEY!;
  if (opciones.clave) cabeceras['idempotency-key'] = opciones.clave;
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
  return { status: respuesta.status, body, texto, repetida: respuesta.headers.get('idempotent-replayed') === 'true' };
}

const celular = () => `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
const enMinutos = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const hash = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-nota@sogataxi.local', 'Prueba Nota', 'x', 'administrador', true)
     on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [USUARIO, hash],
  );

  const telefonoA = celular();
  const telefonoB = celular();
  const telefonoC = celular();
  const carreras: string[] = [];
  const pedido = (telefono: string, nombre: string) => ({
    customerPhone: telefono,
    customerName: nombre,
    pickup: { text: 'Calle 12 # 10-45', point: { lat: 5.7156, lng: -72.9273 } },
  });
  const estadoDe = async (id: string) =>
    (
      await db.query<{
        status: string;
        created_at: Date;
        reservada_en: Date | null;
        scheduled_for: Date | null;
        allows_concurrent: boolean;
        intento_despacho: number;
      }>('select status, created_at, reservada_en, scheduled_for, allows_concurrent, intento_despacho from rides where id = $1', [id])
    ).rows[0]!;
  const eventosDe = async (id: string, tipo: string) =>
    Number((await db.query<{ n: string }>('select count(*)::text as n from outbox_events where ride_id = $1 and type = $2', [id, tipo])).rows[0]!.n);

  try {
    console.log('\n1. Reservar');
    const para = enMinutos(120);
    const claveDeAlta = `e2e-alta-${SUFIJO}`;
    const cuerpoDeAlta = { ...pedido(telefonoA, 'Cliente Reserva'), reserva: { para, anticipacionMin: 10 } };
    const reserva = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: cuerpoDeAlta, clave: claveDeAlta });
    if (reserva.body.id) carreras.push(reserva.body.id);
    assert(reserva.status === 201, `se guarda (${reserva.status})`, reserva.body);
    assert(reserva.body.status === 'SCHEDULED', `queda «Reservada» (${reserva.body.status})`);
    assert(new Date(reserva.body.scheduledFor).toISOString() === para, 'con su fecha y hora');
    assert(reserva.body.scheduledLeadMinutes === 10, 'y la anticipación');
    // El panel repite con la misma clave si perdió la respuesta (03/12/2026).
    const otraVez = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: cuerpoDeAlta, clave: claveDeAlta });
    if (otraVez.body.id && otraVez.body.id !== reserva.body.id) carreras.push(otraVez.body.id);
    assert(otraVez.body.id === reserva.body.id && otraVez.repetida, 'repetir con la misma clave devuelve la misma, no crea otra', otraVez.body);
    await dormir(1500);
    assert((await eventosDe(reserva.body.id, 'ride.created')) === 0, 'no sale ningún evento hacia n8n');
    const ofertas = await db.query<{ n: string }>('select count(*)::text as n from ride_offers where ride_id = $1', [reserva.body.id]);
    assert(ofertas.rows[0]?.n === '0', 'no se le ofrece a ningún conductor');
    assert((await estadoDe(reserva.body.id)).intento_despacho === 0, 'ni empieza a buscar taxi');

    const porDefecto = await llamar('/v1/admin/rides', {
      method: 'POST',
      panel: true,
      body: { ...pedido(telefonoC, 'Cliente Defecto'), reserva: { para: enMinutos(90) } },
    });
    if (porDefecto.body.id) carreras.push(porDefecto.body.id);
    assert(porDefecto.body.scheduledLeadMinutes === 10, 'sin decir la anticipación, son 10 minutos', porDefecto.body);

    console.log('\n2. No ocupa al cliente ni la ve el agente');
    const ya = await llamar('/v1/rides', { method: 'POST', body: pedido(telefonoA, 'Cliente Reserva') });
    if (ya.body.id) carreras.push(ya.body.id);
    assert(ya.status === 201, `el mismo cliente puede pedir un taxi para ya (${ya.status})`, ya.body);
    const listado = await llamar('/v1/rides?limit=200');
    assert(listado.status === 200 && !listado.texto.includes(reserva.body.id), 'el listado público no trae la reserva');
    const pedida = await llamar('/v1/rides?status=SCHEDULED');
    assert(!pedida.texto.includes(reserva.body.id), 'ni pidiéndola por su estado');
    const cancelaElAgente = await llamar(`/v1/rides/${reserva.body.id}/cancel`, { method: 'POST', body: { reason: 'El cliente ya no la quiere' } });
    assert(cancelaElAgente.status === 409 || cancelaElAgente.status === 422 || cancelaElAgente.status === 400, `el agente no la puede cancelar (${cancelaElAgente.status})`);
    const cliente = await llamar('/v1/admin/rides/cliente', { method: 'POST', panel: true, body: { telefono: telefonoA } });
    assert(cliente.body.cliente?.reservas?.length === 1 && cliente.body.cliente.reservas[0].id === reserva.body.id, 'al digitar su celular, la oficina ve la reserva', cliente.body.cliente?.reservas);
    assert(!cliente.body.cliente?.activas?.some((a: { id: string }) => a.id === reserva.body.id), 'y no entre las que tiene en curso');
    const enPanel = await llamar('/v1/admin/rides?status=SCHEDULED', { panel: true });
    assert(enPanel.texto.includes(reserva.body.id), 'el panel sí la lista');

    console.log('\n3. Lo que se rechaza');
    const cerca = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: enMinutos(8), anticipacionMin: 10 } } });
    assert(cerca.status === 400, `para dentro de 8 minutos con 10 de anticipación → 400 (${cerca.status})`, cerca.body);
    const pasada = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: enMinutos(-30), anticipacionMin: 10 } } });
    assert(pasada.status === 400, `una hora que ya pasó → 400 (${pasada.status})`);
    const lejos = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: enMinutos(31 * 24 * 60), anticipacionMin: 10 } } });
    assert(lejos.status === 400, `a más de 30 días → 400 (${lejos.status})`);
    const poca = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: enMinutos(120), anticipacionMin: 3 } } });
    assert(poca.status === 400, `con 3 minutos de anticipación → 400 (${poca.status})`);
    const sinFecha = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: 'mañana' } } });
    assert(sinFecha.status === 400, `sin una fecha válida → 400 (${sinFecha.status})`);
    const sinSesion = await llamar('/v1/admin/rides', { method: 'POST', anonimo: true, body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: enMinutos(120) } } });
    assert(sinSesion.status === 401 || sinSesion.status === 403, `sin sesión no se reserva (${sinSesion.status})`);
    const porWhatsApp = await llamar('/v1/rides', { method: 'POST', body: { ...pedido(telefonoB, 'Cliente B'), reserva: { para: enMinutos(120), anticipacionMin: 10 } } });
    if (porWhatsApp.body.id) carreras.push(porWhatsApp.body.id);
    assert(porWhatsApp.status === 201 && porWhatsApp.body.status !== 'SCHEDULED', `por la API pública no se reserva: sale una carrera para ya (${porWhatsApp.body.status})`);
    if (porWhatsApp.body.id) await llamar(`/v1/rides/${porWhatsApp.body.id}/cancel`, { method: 'POST', body: { reason: 'Fin de la prueba de reservas' } });

    console.log('\n4. Cambiar la hora');
    const otraHora = enMinutos(180);
    const cambiada = await llamar(`/v1/admin/rides/${reserva.body.id}/reserva`, { method: 'PATCH', panel: true, body: { para: otraHora, anticipacionMin: 20 } });
    assert(cambiada.status === 200, `se cambia (${cambiada.status})`, cambiada.body);
    assert(new Date(cambiada.body.scheduledFor).toISOString() === otraHora && cambiada.body.scheduledLeadMinutes === 20, 'queda la hora y la anticipación nuevas');
    const cambioMalo = await llamar(`/v1/admin/rides/${reserva.body.id}/reserva`, { method: 'PATCH', panel: true, body: { para: enMinutos(5), anticipacionMin: 10 } });
    assert(cambioMalo.status === 400, `a una hora muy cercana no (${cambioMalo.status})`);
    const noEsReserva = await llamar(`/v1/admin/rides/${ya.body.id}/reserva`, { method: 'PATCH', panel: true, body: { para: otraHora } });
    assert(noEsReserva.status >= 400 && noEsReserva.status < 500, `a una carrera que no es reserva tampoco (${noEsReserva.status})`);

    console.log('\n5. Cancelar una reserva');
    const cancelada = await llamar(`/v1/admin/rides/${porDefecto.body.id}/cancel`, { method: 'POST', panel: true, body: { reason: 'El cliente ya no viaja' } });
    assert(cancelada.status < 300 && cancelada.body.status === 'CANCELLED', `la oficina la cancela (${cancelada.status})`, cancelada.body);
    await dormir(500);
    assert((await eventosDe(porDefecto.body.id, 'ride.cancelled')) === 0, 'y al cliente no se le escribe nada por WhatsApp');

    console.log('\n6. Se lanza sola cuando llega su hora (espera la pasada de cada minuto)');
    // Otra reserva, a la que se le pasó la hora hace rato: también se lanza sola.
    const vencida = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoB, 'Cliente Vencida'), reserva: { para: enMinutos(120), anticipacionMin: 10 } } });
    if (vencida.body.id) carreras.push(vencida.body.id);
    await db.query(`update rides set scheduled_for = now() - interval '40 minutes' where id = $1`, [vencida.body.id]);
    // La primera: como si faltaran 6 minutos para el servicio, con 20 de anticipación.
    const reservadaEn = (await estadoDe(reserva.body.id)).created_at;
    await db.query(`update rides set scheduled_for = now() + interval '6 minutes' where id = $1`, [reserva.body.id]);
    let lanzada = await estadoDe(reserva.body.id);
    const limite = Date.now() + 130_000;
    while (lanzada.status === 'SCHEDULED' && Date.now() < limite) {
      await dormir(3000);
      lanzada = await estadoDe(reserva.body.id);
    }
    assert(lanzada.status !== 'SCHEDULED', `dejó de estar reservada (${lanzada.status})`);
    await dormir(2500);
    lanzada = await estadoDe(reserva.body.id);
    assert(['PENDING', 'NOTIFIED', 'ASSIGNED', 'UNASSIGNED'].includes(lanzada.status), `y busca taxi como cualquier carrera (${lanzada.status})`);
    assert(lanzada.intento_despacho >= 1, `el despacho arrancó (intento ${lanzada.intento_despacho})`);
    assert(lanzada.reservada_en?.getTime() === reservadaEn.getTime(), 'guarda cuándo se reservó');
    assert(Date.now() - lanzada.created_at.getTime() < 150_000, 'y cuenta como pedida a la hora en que se lanzó');
    assert(lanzada.allows_concurrent === true, 'se lanza al lado de la carrera que el cliente ya tenía');
    assert((await eventosDe(reserva.body.id, 'ride.created')) === 1, 'ahora sí sale el evento hacia n8n, una sola vez');
    const historial = await db.query<{ actor: string; note: string | null }>(
      `select actor::text as actor, note from ride_status_history where ride_id = $1 and from_status = 'SCHEDULED' and to_status = 'PENDING'`,
      [reserva.body.id],
    );
    assert(historial.rows.length === 1 && historial.rows[0]?.actor === 'system', 'en el historial queda que la lanzó el sistema', historial.rows);
    const visible = await llamar('/v1/rides?limit=200');
    assert(visible.texto.includes(reserva.body.id), 'ya lanzada, el agente sí la ve');

    console.log('\n7. Una a la que se le pasó la hora también se lanza sola (03/12/2026)');
    const deLaOficina = await estadoDe(vencida.body.id);
    assert(deLaOficina.status !== 'SCHEDULED', `salió a buscar taxi aunque iba 40 min tarde (${deLaOficina.status})`);
    assert(deLaOficina.allows_concurrent === false, 'sin otra carrera, queda como la carrera corriente del cliente');
    const repetida = await llamar('/v1/rides', { method: 'POST', body: pedido(telefonoB, 'Cliente Vencida') });
    if (repetida.body.id) carreras.push(repetida.body.id);
    assert(repetida.status === 409, `y un pedido repetido por WhatsApp choca con ella (${repetida.status})`, repetida.body);
    const dosVeces = await llamar(`/v1/admin/rides/${vencida.body.id}/reserva/lanzar`, { method: 'POST', panel: true });
    assert(dosVeces.status >= 400 && dosVeces.status < 500, `lanzarla dos veces no se puede (${dosVeces.status})`);

    console.log('\n8. Tope de reservas por teléfono');
    const muchas = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoC, 'Cliente Tope'), cantidad: 5, reserva: { para: enMinutos(200) } } });
    for (const r of muchas.body.rides ?? []) carreras.push(r.id);
    assert(muchas.status === 201 && muchas.body.rides?.length === 5, `cinco taxis para la misma hora (${muchas.status})`, muchas.body);
    assert((muchas.body.rides ?? []).every((r: { status: string }) => r.status === 'SCHEDULED'), 'los cinco reservados');
    const sexta = await llamar('/v1/admin/rides', { method: 'POST', panel: true, body: { ...pedido(telefonoC, 'Cliente Tope'), reserva: { para: enMinutos(300) } } });
    if (sexta.body.id) carreras.push(sexta.body.id);
    assert(sexta.status === 409 || sexta.status === 422 || sexta.status === 400, `la sexta no (${sexta.status})`, sexta.body);
  } finally {
    for (const id of carreras) {
      await llamar(`/v1/admin/rides/${id}/cancel`, { method: 'POST', panel: true, body: { reason: 'Fin de la prueba de reservas' } });
    }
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
