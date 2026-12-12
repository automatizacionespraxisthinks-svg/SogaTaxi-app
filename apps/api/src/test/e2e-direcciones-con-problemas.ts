import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { leerDireccion } from '@tax/shared';
import { CENTRO } from './coordenadas';

/**
 * El registro de direcciones con problemas, contra la API en marcha
 * (11/12/2026, estándar de direcciones §6).
 *
 * Pide carreras como las pediría un cliente y mira la lista como la vería la
 * oficina: lo que no se pudo ubicar queda anotado una sola vez con las veces
 * que se pidió, lo que el cliente ubicó compartiendo su ubicación no entra, y
 * lo que el sistema ya ubica con precisión sale de la lista. Después hace lo
 * de la operadora: guardar una dirección de la lista (y la carrera siguiente
 * sale a ese punto), el aviso cuando el punto queda lejos de las fuentes,
 * corregir, quitar y descartar. Al final borra lo suyo.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-direcciones-con-problemas.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SUFIJO = Date.now().toString(36);
const TOKEN = `token-e2e-direcciones-${SUFIJO}`;
const USUARIO = '01a20000-0000-7000-8000-0000000d1ec0';
const RUTA = '/v1/admin/direcciones/por-revisar';
const GUARDADAS = '/v1/admin/direcciones/guardadas';

interface Fila {
  id: string;
  direccion: string;
  nivel: string;
  veces: number;
  puntoSugerido: { lat: number; lng: number } | null;
  escrito: string | null;
  motivo: string | null;
}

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

async function llamar(ruta: string, opciones: { method?: string; body?: unknown; panel?: boolean; sinNada?: boolean } = {}) {
  const cabeceras: Record<string, string> = { 'content-type': 'application/json' };
  if (opciones.sinNada) void 0;
  else if (opciones.panel) cabeceras.cookie = `tax_session=${TOKEN}`;
  else cabeceras['x-api-key'] = API_KEY!;
  const respuesta = await fetch(`${BASE}${ruta}`, {
    method: opciones.method ?? 'GET',
    headers: cabeceras,
    body: opciones.body === undefined ? undefined : JSON.stringify(opciones.body),
  });
  const texto = await respuesta.text();
  return { status: respuesta.status, body: (texto ? JSON.parse(texto) : {}) as Record<string, any> };
}

const telefono = () => `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Una dirección que el DANE trae tal cual: el sistema la ubica en su puerta. */
function unaDireccionDelDane(): string {
  const datos = JSON.parse(readFileSync(join(process.cwd(), 'datos', 'direcciones-dane-sogamoso.json'), 'utf8')) as {
    vias: Record<string, [number, string, number, string, number, number, number][]>;
  };
  for (const [via, puertas] of Object.entries(datos.vias)) {
    const m = /^(CL|KR) (\d+)$/.exec(via);
    if (!m || puertas.length < 40) continue;
    const puerta = puertas.find((p) => !p[1] && !p[2] && !p[3] && p[4] > 0);
    if (puerta) return `${m[1] === 'CL' ? 'Calle' : 'Carrera'} ${m[2]} # ${puerta[0]}-${puerta[4]}`;
  }
  throw new Error('No hay direcciones del DANE para la prueba');
}

async function main() {
  if (!API_KEY) {
    console.error('Falta la clave de API. Pásala como argumento o en TAX_API_KEY.');
    process.exit(1);
  }
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const hash = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled)
     values ($1, 'e2e-direcciones@sogataxi.local', 'Prueba Direcciones', 'x', 'administrador', true)
     on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [USUARIO, hash],
  );

  const carreras: string[] = [];
  const pedir = async (pickup: Record<string, unknown>) => {
    const r = await llamar('/v1/rides', { method: 'POST', body: { customerPhone: telefono(), pickup, passengers: 1 } });
    if (r.body.id) carreras.push(r.body.id);
    return r;
  };
  /** La fila de esa dirección en la lista; espera un momento, porque se anota después de responder. */
  const enLaLista = async (escrito: string, hasta: (f: Fila | undefined) => boolean): Promise<Fila | undefined> => {
    let fila: Fila | undefined;
    for (let i = 0; i < 20; i += 1) {
      const lista = await llamar(RUTA, { panel: true });
      fila = (lista.body as unknown as Fila[]).find((f) => f.escrito?.toLowerCase().includes(escrito.toLowerCase()));
      if (hasta(fila)) break;
      await esperar(150);
    }
    return fila;
  };

  try {
    console.log('\n1. Quién puede ver la lista');
    const sinSesion = await llamar(RUTA, { sinNada: true });
    assert(sinSesion.status === 401, `sin sesión del panel no se ve (${sinSesion.status})`);
    const conSesion = await llamar(RUTA, { panel: true });
    assert(conSesion.status === 200 && Array.isArray(conSesion.body), `con sesión, la lista responde (${conSesion.status})`, conSesion.body);

    console.log('\n2. Una dirección que nadie conoce queda anotada, una sola vez');
    const SITIO = `edificio de prueba ${SUFIJO}`;
    const primera = await pedir({ text: SITIO });
    assert(primera.status < 400 && primera.body.pickupSource === 'sin_ubicar', `la carrera se crea sin ubicar (${primera.body.pickupSource})`, primera.body);
    assert(primera.body.pickupNivel === 'en_duda', `con nivel «en duda» (${primera.body.pickupNivel})`);
    let fila = await enLaLista(SITIO, (f) => Boolean(f));
    assert(Boolean(fila), 'aparece en la lista por revisar');
    assert(fila?.veces === 1 && fila?.nivel === 'en_duda', `pedida 1 vez y en duda (${fila?.veces}, ${fila?.nivel})`);
    assert(fila?.puntoSugerido === null, 'sin punto sugerido: ninguna fuente dio uno', fila?.puntoSugerido);

    await pedir({ text: `  EDIFICIO de Prueba ${SUFIJO.toUpperCase()} ` });
    fila = await enLaLista(SITIO, (f) => f?.veces === 2);
    assert(fila?.veces === 2, `otro cliente la pide escrita distinto: sigue siendo una fila, pedida 2 veces (${fila?.veces})`);
    const lista = (await llamar(RUTA, { panel: true })).body as unknown as Fila[];
    assert(lista.filter((f) => f.direccion.includes(SUFIJO)).length === 1, 'y no hay una segunda fila');
    assert(lista.every((f, i) => i === 0 || lista[i - 1]!.veces >= f.veces), 'la lista va de la más pedida a la menos pedida');

    console.log('\n3. Varios taxis en un pedido cuentan una vez');
    const VARIOS = `conjunto de prueba ${SUFIJO}`;
    const pedido = await llamar('/v1/rides', { method: 'POST', body: { customerPhone: telefono(), pickup: { text: VARIOS }, passengers: 1, cantidad: 2 } });
    for (const c of (pedido.body.rides ?? [pedido.body]) as { id?: string }[]) if (c.id) carreras.push(c.id);
    const varios = await enLaLista(VARIOS, (f) => Boolean(f));
    await esperar(400);
    const variosDespues = await enLaLista(VARIOS, (f) => Boolean(f));
    assert(pedido.status < 400 && varios?.veces === 1 && variosDespues?.veces === 1, `el pedido quedó anotado una vez (${variosDespues?.veces})`, pedido.body);

    console.log('\n4. La ubicación compartida no entra al registro');
    const COMPARTIDA = `portería de prueba ${SUFIJO}`;
    const compartida = await pedir({ text: COMPARTIDA, point: CENTRO });
    assert(compartida.body.pickupNivel === 'exacta', `la carrera queda «exacta» (${compartida.body.pickupNivel})`);
    await esperar(600);
    assert((await enLaLista(COMPARTIDA, () => true)) === undefined, 'y no aparece en la lista');

    console.log('\n5. Una dirección que el sistema ya ubica bien sale de la lista');
    const DEL_DANE = unaDireccionDelDane();
    const clave = leerDireccion(DEL_DANE)!.nucleo;
    // Como si hubiera dado problema antes de tener el DANE.
    await db.query(`delete from direcciones_con_problemas where clave = $1`, [clave]);
    await db.query(
      `insert into direcciones_con_problemas (id, clave, direccion, con_nomenclatura, nivel, veces) values (gen_random_uuid(), $1, $1, true, 'en_duda', 5)`,
      [clave],
    );
    const precisa = await pedir({ text: DEL_DANE });
    assert(['verificada', 'confiable'].includes(precisa.body.pickupNivel), `el sistema la ubica con precisión (${precisa.body.pickupNivel})`, precisa.body.pickupSource);
    let resuelta: { resuelta_en: Date | null } | undefined;
    for (let i = 0; i < 20 && !resuelta?.resuelta_en; i += 1) {
      await esperar(150);
      resuelta = (await db.query(`select resuelta_en from direcciones_con_problemas where clave = $1`, [clave])).rows[0];
    }
    assert(Boolean(resuelta?.resuelta_en), 'queda marcada como resuelta');
    const yaSin = (await llamar(RUTA, { panel: true })).body as unknown as Fila[];
    assert(!yaSin.some((f) => f.direccion === clave), 'y ya no sale en la lista por revisar');
    await db.query(`delete from direcciones_con_problemas where clave = $1`, [clave]);

    console.log('\n6. La operadora guarda una dirección de la lista');
    const PUNTO = { lat: CENTRO.lat + 0.002, lng: CENTRO.lng + 0.001 };
    const filaDelSitio = await enLaLista(SITIO, (f) => Boolean(f));
    const sinSesionGuardar = await llamar(GUARDADAS, { method: 'POST', sinNada: true, body: { problemaId: filaDelSitio?.id, point: PUNTO } });
    assert(sinSesionGuardar.status === 401, `sin sesión no se guarda (${sinSesionGuardar.status})`);
    const guardada = await llamar(GUARDADAS, { method: 'POST', panel: true, body: { problemaId: filaDelSitio?.id, point: PUNTO, nota: 'Portería sobre la carrera' } });
    assert(guardada.status === 201 && guardada.body.guardadaPorNombre === 'Prueba Direcciones', `queda guardada, con quién la guardó (${guardada.status})`, guardada.body);
    assert((await enLaLista(SITIO, (f) => !f)) === undefined, 'y sale de la lista por revisar');
    const guardadas = (await llamar(GUARDADAS, { panel: true })).body as unknown as { id: string; nota: string | null }[];
    assert(guardadas.some((g) => g.id === guardada.body.id && g.nota === 'Portería sobre la carrera'), 'aparece en las guardadas, con su nota');

    const siguiente = await pedir({ text: `Edificio de prueba ${SUFIJO}` });
    assert(
      siguiente.body.pickupSource === 'geocodificada' && siguiente.body.pickupNivel === 'verificada',
      `la carrera siguiente con esa dirección sale ubicada y verificada (${siguiente.body.pickupSource}, ${siguiente.body.pickupNivel})`,
    );
    assert(siguiente.body.pickupLat === PUNTO.lat && siguiente.body.pickupLng === PUNTO.lng, 'en el punto que marcó la operadora');
    await esperar(500);
    assert((await enLaLista(SITIO, () => true)) === undefined, 'y no vuelve a la lista');

    console.log('\n7. Corregir y quitar una guardada');
    const OTRO = { lat: CENTRO.lat - 0.001, lng: CENTRO.lng };
    const corregida = await llamar(`${GUARDADAS}/${guardada.body.id}`, { method: 'PATCH', panel: true, body: { point: OTRO } });
    assert(corregida.status === 200 && corregida.body.point?.lat === OTRO.lat && corregida.body.nota === 'Portería sobre la carrera', `se le mueve el punto y conserva la nota (${corregida.status})`, corregida.body);
    const quitada = await llamar(`${GUARDADAS}/${guardada.body.id}`, { method: 'DELETE', panel: true });
    assert(quitada.status === 200, `se puede quitar (${quitada.status})`);
    const sinEstar = await pedir({ text: SITIO });
    assert(sinEstar.body.pickupSource === 'sin_ubicar', `y esa dirección vuelve a quedar sin ubicar (${sinEstar.body.pickupSource})`);
    const bitacora = await db.query(`select action from audit_log where entity = 'direcciones_fijadas' and entity_id like '%' || $1 || '%' order by at`, [SUFIJO]);
    assert(
      bitacora.rows.map((r: { action: string }) => r.action).join(' | ') === 'Guardó una dirección | Corrigió una dirección guardada | Quitó una dirección guardada',
      'la bitácora guarda los tres pasos',
      bitacora.rows,
    );

    console.log('\n8. El aviso cuando el punto queda lejos de donde lo ubican las fuentes');
    const fuentes = await pedir({ text: DEL_DANE });
    const DONDE = { lat: fuentes.body.pickupLat as number, lng: fuentes.body.pickupLng as number };
    const LEJOS = { lat: DONDE.lat + 0.006, lng: DONDE.lng };
    const aviso = await llamar(GUARDADAS, { method: 'POST', panel: true, body: { texto: DEL_DANE, point: LEJOS } });
    assert(aviso.status === 409 && aviso.body.code === 'FAR_FROM_SOURCES', `a unos 660 m avisa y no guarda (${aviso.status} ${aviso.body.code})`, aviso.body);
    assert(/\d+ m/.test(String(aviso.body.detail ?? '')), 'y dice a cuántos metros queda', aviso.body.detail);
    const insistida = await llamar(GUARDADAS, { method: 'POST', panel: true, body: { texto: DEL_DANE, point: LEJOS, confirmado: true } });
    assert(insistida.status === 201, `si la operadora insiste, guarda (${insistida.status})`, insistida.body);
    const conLaGuardada = await pedir({ text: DEL_DANE });
    assert(conLaGuardada.body.pickupLat === LEJOS.lat, 'y lo guardado manda sobre el DANE y el mapa');
    await db.query(`delete from direcciones_fijadas where clave = $1`, [clave]);
    const fuera = await llamar(GUARDADAS, { method: 'POST', panel: true, body: { texto: `sitio lejano de prueba ${SUFIJO}`, point: { lat: 4.6097, lng: -74.0817 } } });
    assert(fuera.status === 422 && fuera.body.code === 'OUT_OF_COVERAGE', `un punto en otra ciudad no se guarda (${fuera.status} ${fuera.body.code})`);

    console.log('\n9. Descartar: lo que no es una dirección no vuelve a la lista');
    const variosFila = await enLaLista(VARIOS, (f) => Boolean(f));
    const descartada = await llamar(`${RUTA}/${variosFila?.id}/descartar`, { method: 'POST', panel: true });
    assert(descartada.status === 200, `se descarta (${descartada.status})`, descartada.body);
    await pedir({ text: VARIOS });
    await esperar(600);
    assert((await enLaLista(VARIOS, () => true)) === undefined, 'y aunque se pida otra vez, no vuelve');

    console.log('\n10. Una vereda que no se pudo ubicar no deja carrera, pero sí queda en la lista');
    const VEREDA = `vereda de prueba ${SUFIJO}`;
    const vereda = await llamar('/v1/rides', { method: 'POST', body: { customerPhone: telefono(), pickup: { text: VEREDA }, passengers: 1 } });
    if (vereda.body.id) carreras.push(vereda.body.id);
    assert(vereda.status === 422 && vereda.body.code === 'MISSING_LOCATION', `se pide la ubicación (${vereda.status} ${vereda.body.code})`);
    let filaVereda: { veces: number; nivel: string } | undefined;
    for (let i = 0; i < 20 && !filaVereda; i += 1) {
      await esperar(150);
      filaVereda = (await db.query(`select veces, nivel from direcciones_con_problemas where direccion like '%' || $1 || '%' and direccion like 'vereda%'`, [SUFIJO])).rows[0];
    }
    assert(filaVereda?.veces === 1 && filaVereda?.nivel === 'en_duda', 'anotada una vez, en duda', filaVereda);

    console.log('\n11. El punto contra el barrio que dijo el cliente');
    const barrios = (JSON.parse(readFileSync(join(process.cwd(), 'datos', 'barrios-sogamoso.json'), 'utf8')) as {
      barrios: { nombre: string; confiable: boolean; poligono: [number, number][] }[];
    }).barrios;
    const lejosDe = (b: { poligono: [number, number][] }) => b.poligono.every(([lat, lng]) => Math.hypot((lat - DONDE.lat) * 111_000, (lng - DONDE.lng) * 110_000) > 1_000);
    const otroBarrio = barrios.find((b) => b.confiable && b.nombre.length > 6 && !/ II$/.test(b.nombre) && lejosDe(b))!;
    await db.query(`delete from direcciones_con_problemas where clave = $1`, [clave]);
    const enOtroBarrio = await pedir({ text: DEL_DANE, reference: `barrio ${otroBarrio.nombre}` });
    assert(enOtroBarrio.body.pickupNivel === 'aproximada', `la misma dirección con un barrio que queda a más de 1 km baja a «aproximada» (${enOtroBarrio.body.pickupNivel})`);
    assert(enOtroBarrio.body.pickupLat === DONDE.lat, 'conservando el punto, que sirve para asignar el taxi');
    let delBarrio: { barrio: string | null; nivel: string; ubicada_como: string | null } | undefined;
    for (let i = 0; i < 20 && !delBarrio; i += 1) {
      await esperar(150);
      delBarrio = (await db.query(`select barrio, nivel, ubicada_como from direcciones_con_problemas where clave = $1 and resuelta_en is null`, [clave])).rows[0];
    }
    assert(delBarrio?.barrio === otroBarrio.nombre && delBarrio?.nivel === 'aproximada', 'entra a la lista con el barrio que dijo el cliente', delBarrio);
    assert(/que fue el que dijo el cliente/.test(delBarrio?.ubicada_como ?? ''), 'y dice por qué quedó aproximada', delBarrio?.ubicada_como);
    await db.query(`delete from direcciones_con_problemas where clave = $1`, [clave]);

    console.log('\n12. Al cliente de WhatsApp se le pregunta hasta dos veces antes de crear sin punto (pieza 7)');
    const quien = telefono();
    const porWhatsApp = async (pickup: Record<string, unknown>, mas: Record<string, unknown> = {}) => {
      const r = await llamar('/v1/rides', { method: 'POST', body: { customerPhone: quien, pickup, passengers: 1, preguntarSiNoSeUbica: true, ...mas } });
      if (r.body.id) carreras.push(r.body.id);
      return r;
    };
    const RARA = `bodega de prueba ${SUFIJO}`;
    // Entre una respuesta del asistente y la siguiente pasan más de 15 s: aquí se borra la marca de la ronda.
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379', { keyPrefix: process.env.REDIS_PREFIX ?? 'tax:' });
    const otraRespuesta = () => redis.del(`ride:preguntas-ubicacion:${quien}:ronda`);
    const una = await porWhatsApp({ text: RARA });
    assert(una.status === 422 && una.body.code === 'PICKUP_NOT_LOCATED', `la primera vez no crea: pide preguntar (${String(una.body.code)}, HTTP ${una.status})`, una.body);
    assert(/pregunta 1 de 2/.test(String(una.body.detail)) && /barrio/.test(String(una.body.detail)), 'dice que es la primera de dos y que pida el barrio', una.body.detail);
    const elOtroPunto = await porWhatsApp({ text: `${RARA} tres` });
    assert(
      elOtroPunto.body.code === 'PICKUP_NOT_LOCATED' && /pregunta 1 de 2/.test(String(elOtroPunto.body.detail)),
      'otro punto sin ubicar del mismo pedido es la misma pregunta, no la segunda',
      elOtroPunto.body.detail,
    );
    await otraRespuesta();
    const dos = await porWhatsApp({ text: RARA });
    assert(dos.body.code === 'PICKUP_NOT_LOCATED' && /pregunta 2 de 2/.test(String(dos.body.detail)), `la segunda tampoco (${String(dos.body.code)})`, dos.body.detail);
    // Sin carrera todavía: se mira en la base, como la vereda del caso 10.
    let filaRara: { veces: number } | undefined;
    for (let i = 0; i < 20 && !filaRara; i += 1) {
      await esperar(150);
      filaRara = (await db.query(`select veces from direcciones_con_problemas where direccion like 'bodega%' and direccion like '%' || $1 || '%'`, [SUFIJO])).rows[0];
    }
    assert(filaRara?.veces === 1, `y queda anotada una sola vez en la lista de la oficina (${filaRara?.veces})`);
    await otraRespuesta();
    const tres = await porWhatsApp({ text: RARA });
    assert(tres.status === 201 && tres.body.pickupSource === 'sin_ubicar', `la tercera sí crea, sin ubicar (HTTP ${tres.status}, ${String(tres.body.pickupSource ?? tres.body.code)})`, tres.body);
    const yElOtro = await porWhatsApp({ text: `${RARA} tres` }, { numeroEnPedido: 2 });
    assert(yElOtro.status === 201, `y el otro punto del mismo pedido también se crea (HTTP ${yElOtro.status} ${String(yElOtro.body.code ?? '')})`, yElOtro.body);
    for (const creada of [tres, yElOtro]) {
      if (creada.body.id) await llamar(`/v1/rides/${creada.body.id}/cancel`, { method: 'POST', body: { reason: 'Fin de la prueba de direcciones' } });
    }
    await otraRespuesta();
    const otraVez = await porWhatsApp({ text: `${RARA} dos` });
    assert(otraVez.body.code === 'PICKUP_NOT_LOCATED' && /pregunta 1 de 2/.test(String(otraVez.body.detail)), 'creada la carrera, la cuenta de ese cliente vuelve a empezar', otraVez.body);

    await redis.quit();

    console.log('\n13. Con el barrio, la carrera sale desde ese barrio y no desde el centro (pieza 7)');
    const elBarrio = barrios.find((b) => b.confiable && b.nombre.length > 6 && !/ II$/.test(b.nombre) && lejosDe(b))!;
    const conBarrio = await porWhatsApp({ text: `${RARA} dos, barrio ${elBarrio.nombre}` });
    assert(conBarrio.status === 201, `con el barrio se crea de una (HTTP ${conBarrio.status} ${String(conBarrio.body.code ?? '')})`, conBarrio.body);
    assert(conBarrio.body.pickupNivel === 'aproximada' && conBarrio.body.pickupSource !== 'sin_ubicar', `queda «aproximada» (${String(conBarrio.body.pickupNivel)}, ${String(conBarrio.body.pickupSource)})`);
    const lats = elBarrio.poligono.map(([lat]) => lat), lngs = elBarrio.poligono.map(([, lng]) => lng);
    const enLaCaja = conBarrio.body.pickupLat >= Math.min(...lats) && conBarrio.body.pickupLat <= Math.max(...lats)
      && conBarrio.body.pickupLng >= Math.min(...lngs) && conBarrio.body.pickupLng <= Math.max(...lngs);
    assert(enLaCaja, `y el punto cae en ${elBarrio.nombre}`, { lat: conBarrio.body.pickupLat, lng: conBarrio.body.pickupLng });
    const delPanel = await pedir({ text: `local de prueba ${SUFIJO}` });
    assert(delPanel.status === 201 && delPanel.body.pickupSource === 'sin_ubicar', `sin la marca (el panel) se sigue creando de una (HTTP ${delPanel.status})`);

    console.log('\n14. Lo que usa la pantalla de direcciones del panel');
    const LOCAL = `local de prueba ${SUFIJO}`;
    const delLocal = (await enLaLista(LOCAL, (f) => Boolean(f))) as (Fila & { id: string }) | undefined;
    assert(Boolean(delLocal?.id), 'la dirección creada desde el panel está en la lista');
    if (delLocal?.id) {
      assert('puntoDelSistema' in delLocal, 'cada fila dice dónde la puso el sistema, o que no la puso');
      await llamar(`/v1/admin/direcciones/por-revisar/${delLocal.id}/descartar`, { method: 'POST', panel: true });
      assert(!(await enLaLista(LOCAL, (f) => !f)), 'descartada, sale de la lista');
      const vuelve = await llamar(`/v1/admin/direcciones/por-revisar/${delLocal.id}/restaurar`, { method: 'POST', panel: true });
      assert(vuelve.status === 200 && Boolean(await enLaLista(LOCAL, (f) => Boolean(f))), `con «Deshacer» vuelve a la lista (HTTP ${vuelve.status})`);
      const fijadaLocal = await llamar(GUARDADAS, { method: 'POST', panel: true, body: { problemaId: delLocal.id, point: CENTRO } });
      assert(fijadaLocal.status < 300 && !(await enLaLista(LOCAL, (f) => !f)), `guardada, sale de la lista (HTTP ${fijadaLocal.status})`);
      const lasGuardadas = (await llamar(GUARDADAS, { panel: true })).body as unknown as { id: string; direccion: string; barrio?: string | null }[];
      const laMia = lasGuardadas.find((g) => g.direccion.toLowerCase().includes(LOCAL));
      assert(Boolean(laMia) && 'barrio' in laMia!, 'las guardadas traen el barrio de su punto', laMia);
      if (laMia) await llamar(`${GUARDADAS}/${laMia.id}`, { method: 'DELETE', panel: true });
      await llamar(`/v1/admin/direcciones/por-revisar/${delLocal.id}/restaurar`, { method: 'POST', panel: true });
      assert(Boolean(await enLaLista(LOCAL, (f) => Boolean(f))), 'deshacer un guardado la devuelve a la lista');
    }
    const enElBarrio = elBarrio.poligono.reduce((c, [lat, lng]) => ({ lat: c.lat + lat / elBarrio.poligono.length, lng: c.lng + lng / elBarrio.poligono.length }), { lat: 0, lng: 0 });
    const queBarrio = await llamar(`/v1/admin/direcciones/barrio?lat=${enElBarrio.lat}&lng=${enElBarrio.lng}`, { panel: true });
    assert(queBarrio.status === 200 && 'barrio' in queBarrio.body, `el panel puede preguntar en qué barrio cae un punto (HTTP ${queBarrio.status}, ${String(queBarrio.body.barrio)})`);
    const sinSesionBarrio = await llamar('/v1/admin/direcciones/barrio?lat=5.71&lng=-72.93', { sinNada: true });
    assert(sinSesionBarrio.status === 401, `y sin sesión no (${sinSesionBarrio.status})`);
  } finally {
    for (const id of carreras) {
      await llamar(`/v1/rides/${id}/cancel`, { method: 'POST', body: { reason: 'Fin de la prueba de direcciones' } });
    }
    await db.query(`delete from direcciones_con_problemas where direccion like '%' || $1 || '%'`, [SUFIJO]);
    await db.query(`delete from direcciones_fijadas where direccion like '%' || $1 || '%'`, [SUFIJO]);
    await db.query('delete from sessions where user_id = $1', [USUARIO]);
    await db.query('delete from users where id = $1', [USUARIO]);
    await db.end();
  }

  console.log(fallos ? `\n${fallos} comprobaciones fallaron.` : '\nTodo correcto.');
  process.exit(fallos ? 1 : 0);
}

void main();
