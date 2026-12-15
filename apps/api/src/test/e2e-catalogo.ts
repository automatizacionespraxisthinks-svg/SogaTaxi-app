import 'dotenv/config';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';

/**
 * Prueba de extremo a extremo de zonas y lugares, contra la API en marcha.
 *
 * Crea una zona y un lugar como lo haría la oficina, comprueba lo que se
 * rechaza (zona montada, palabra clave repetida, lugar fuera de servicio) y
 * pide una carrera sin ubicación ni dirección, solo con la palabra clave: el
 * taxi tiene que salir hacia el punto del lugar. Al final borra lo suyo.
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-catalogo.ts <clave-de-api>
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.argv[2] ?? process.env.TAX_API_KEY;
const SUFIJO = Date.now().toString(36);
const TOKEN = `token-e2e-catalogo-${SUFIJO}`;
const USUARIO = '01a20000-0000-7000-8000-0000000ca7a1';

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

async function llamar(ruta: string, opciones: { method?: string; body?: unknown; panel?: boolean } = {}) {
  const cabeceras: Record<string, string> = { 'content-type': 'application/json' };
  if (opciones.panel) cabeceras.cookie = `tax_session=${TOKEN}`;
  else cabeceras['x-api-key'] = API_KEY!;
  const respuesta = await fetch(`${BASE}${ruta}`, {
    method: opciones.method ?? 'GET',
    headers: cabeceras,
    body: opciones.body === undefined ? undefined : JSON.stringify(opciones.body),
  });
  const texto = await respuesta.text();
  return { status: respuesta.status, body: (texto ? JSON.parse(texto) : {}) as Record<string, any> };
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
     values ($1, 'e2e-catalogo@sogataxi.local', 'Prueba Catálogo', 'x', 'administrador', true)
     on conflict (id) do nothing`,
    [USUARIO],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, now() + interval '1 hour')`,
    [USUARIO, hash],
  );

  let zonaId: string | undefined;
  const lugares: string[] = [];
  const carreras: string[] = [];

  try {
    console.log('\n1. Zonas');
    const montada = await llamar('/v1/admin/zones', {
      method: 'POST',
      panel: true,
      body: { name: `Encima del centro ${SUFIJO}`, kind: 'urbano', center: { lat: 5.7148, lng: -72.919 }, radiusKm: 1 },
    });
    assert(montada.status === 409 && montada.body.code === 'ZONE_OVERLAP', `una zona encima del Centro se rechaza (${montada.status} ${montada.body.code})`, montada.body);
    assert(String(montada.body.detail ?? '').includes('Centro'), 'y dice sobre cuál se monta', montada.body.detail);

    const nueva = await llamar('/v1/admin/zones', {
      method: 'POST',
      panel: true,
      body: { name: `Vereda de prueba ${SUFIJO}`, kind: 'rural', center: { lat: 5.810, lng: -72.92 }, radiusKm: 1.5 },
    });
    assert(nueva.status === 201 && typeof nueva.body.id === 'string', `una zona libre se crea (${nueva.status})`, nueva.body);
    zonaId = nueva.body.id;

    const zonas = await llamar('/v1/admin/zones', { panel: true });
    const creada = (zonas.body as unknown as { id: string; kind: string; polygon: { coordinates: number[][][] } }[]).find((z) => z.id === zonaId);
    assert(Boolean(creada), 'aparece en la lista de zonas al instante, sin reiniciar');
    assert(creada?.polygon.coordinates[0]?.length === 65, `como círculo de 64 lados (${creada?.polygon.coordinates[0]?.length} puntos)`);

    const repetida = await llamar('/v1/admin/zones', {
      method: 'POST',
      panel: true,
      body: { name: `Vereda de prueba ${SUFIJO}`, kind: 'rural', center: { lat: 5.95, lng: -73.3 }, radiusKm: 1 },
    });
    assert(repetida.status === 409 && repetida.body.code === 'NAME_TAKEN', `el mismo nombre otra vez se rechaza (${repetida.body.code})`);

    /*
     * Los ajustes del despacho: una sola regla para toda la ciudad
     * (26/11/2026). Desde la limpieza del 12/12/2026 son los del despacho
     * por turnos, más el tope de los «más cercanos» y el de la posición.
     */
    const antes = await llamar('/v1/admin/dispatch', { panel: true });
    assert(
      antes.status === 200 && typeof antes.body.turnos === 'object' && antes.body.rondas === undefined && antes.body.turnos?.motor === undefined,
      `los ajustes del despacho se leen, sin rondas ni motor (${antes.status})`,
      antes.body,
    );
    const mal = await llamar('/v1/admin/dispatch', {
      method: 'PATCH',
      panel: true,
      body: { ...antes.body, lejanos: { candidatos: 50 } },
    });
    assert(mal.status === 400, `más de 20 taxis cercanos se rechaza (${mal.status})`);
    const sinTurnos = await llamar('/v1/admin/dispatch', {
      method: 'PATCH',
      panel: true,
      body: { lejanos: { candidatos: 2 }, posicionMaximaMin: 45 },
    });
    assert(sinTurnos.status === 400, `sin los ajustes de turnos se rechaza (${sinTurnos.status})`);
    const bien = await llamar('/v1/admin/dispatch', {
      method: 'PATCH',
      panel: true,
      body: { ...antes.body, lejanos: { candidatos: 2 }, posicionMaximaMin: 45 },
    });
    assert(bien.status === 200 && bien.body.lejanos?.candidatos === 2 && bien.body.posicionMaximaMin === 45, `cambiar los ajustes guarda de verdad (${bien.status})`, bien.body);
    const leidos = await llamar('/v1/admin/dispatch', { panel: true });
    assert(leidos.body.lejanos?.candidatos === 2 && leidos.body.posicionMaximaMin === 45, 'y se leen de vuelta');
    const restaurados = await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: antes.body });
    assert(restaurados.status === 200, 'se dejan como estaban');

    console.log('\n2. Lugares');
    const lugar = await llamar('/v1/admin/places', {
      method: 'POST',
      panel: true,
      body: {
        name: `Tienda Don Prueba ${SUFIJO}`,
        aliases: [`donde don prueba ${SUFIJO}`, `la tienda azul ${SUFIJO}`, `Donde Don Prueba ${SUFIJO}`],
        point: { lat: 5.7156, lng: -72.9273 },
      },
    });
    assert(lugar.status === 201 && typeof lugar.body.id === 'string', `un lugar en el Centro se crea (${lugar.status})`, lugar.body);
    if (lugar.body.id) lugares.push(lugar.body.id);

    const enLista = await llamar('/v1/admin/places', { panel: true });
    const fila = (enLista.body as unknown as { id: string; aliases: string[]; kind: string }[]).find((p) => p.id === lugar.body.id);
    assert(fila?.aliases.length === 2, `las palabras repetidas con otra mayúscula se juntan (${fila?.aliases.length})`, fila?.aliases);
    assert(fila?.kind === 'urbano', `y toma el tipo de su zona (${fila?.kind})`);

    const robada = await llamar('/v1/admin/places', {
      method: 'POST',
      panel: true,
      body: { name: `Otra tienda ${SUFIJO}`, aliases: [`DONDE DON PRUEBA ${SUFIJO}`], point: { lat: 5.716, lng: -72.926 } },
    });
    assert(robada.status === 409 && robada.body.code === 'KEYWORD_TAKEN', `una palabra clave de otro lugar se rechaza (${robada.body.code})`);

    const fuera = await llamar('/v1/admin/places', {
      method: 'POST',
      panel: true,
      body: { name: `Lejísimos ${SUFIJO}`, aliases: [], point: { lat: 6.2, lng: -73.5 } },
    });
    assert(fuera.status === 422 && fuera.body.code === 'OUT_OF_COVERAGE', `un lugar fuera de servicio se rechaza (${fuera.body.code})`);

    console.log('\n2b. «Nueva carrera» ubica los sitios comprobados mientras se escribe');
    const ubicar = async (text: string) => (await llamar('/v1/admin/rides/ubicar', { method: 'POST', panel: true, body: { text } })).body as { hallada?: { point: { lat: number; lng: number } } | null };
    for (const t of ['Altos del Zohar casa 4', 'Conjunto Altos del Zohar', 'aeropuerto', 'Rincón del Cacique casa 23', 'Conjunto Arcadia casa 1', 'Torres del Nogal 1', 'Sena industrial']) assert(Boolean((await ubicar(t)).hallada), `«${t}» se ubica`);
    for (const t of ['Mi casa, portón verde', 'Frente a la tienda', 'Carrera 17', 'Altos del Zohar, Duitama', 'Edificio El Bosque 2, El Cortez']) assert((await ubicar(t)).hallada === null, `«${t}» no se ubica`);

    console.log('\n3. Una carrera pedida solo con la palabra clave');
    const telefono = `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
    const carrera = await llamar('/v1/rides', {
      method: 'POST',
      body: { customerPhone: telefono, pickup: { text: `Estoy donde Don Prueba ${SUFIJO}, la casa del portón café` } },
    });
    if (carrera.body.id) carreras.push(carrera.body.id);
    assert(carrera.status === 201, `se crea (${carrera.status})`, carrera.body);
    assert(carrera.body.pickupSource === 'catalogo', `ubicada por el catálogo (${carrera.body.pickupSource})`);
    assert(carrera.body.pickupLat === 5.7156 && carrera.body.pickupLng === -72.9273, 'en el punto del lugar');

    const { rows } = await db.query('select uses from places where id = $1', [lugar.body.id]);
    assert(rows[0]?.uses === 1, `y el lugar cuenta un uso (${rows[0]?.uses})`);

    const quitado = await llamar(`/v1/admin/places/${lugar.body.id}`, { method: 'PATCH', panel: true, body: { active: false } });
    assert(quitado.status === 200, `quitarlo del catálogo funciona (${quitado.status})`);
    const otraCarrera = await llamar('/v1/rides', {
      method: 'POST',
      body: { customerPhone: `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, pickup: { text: `donde don prueba ${SUFIJO}` } },
    });
    if (otraCarrera.body.id) carreras.push(otraCarrera.body.id);
    assert(otraCarrera.body.pickupSource !== 'catalogo', `y ya no lo reconoce (${otraCarrera.body.pickupSource})`);
  } finally {
    for (const id of carreras) {
      await llamar(`/v1/rides/${id}/cancel`, { method: 'POST', body: { reason: 'Fin de la prueba del catálogo' } });
    }
    if (lugares.length) await db.query('delete from places where id = any($1::uuid[])', [lugares]);
    if (zonaId) {
      await db.query('delete from zones where id = $1', [zonaId]);
      // La API tiene las zonas en memoria: guardar los ajustes del despacho
      // tal como están las vuelve a cargar, ya sin la de prueba.
      const ajustes = await llamar('/v1/admin/dispatch', { panel: true });
      if (ajustes.status === 200) {
        await llamar('/v1/admin/dispatch', { method: 'PATCH', panel: true, body: ajustes.body });
      }
    }
    await db.query('delete from sessions where user_id = $1', [USUARIO]);
    await db.query('delete from users where id = $1', [USUARIO]);
    await db.end();
  }

  console.log(fallos ? `\n${fallos} comprobaciones fallaron.` : '\nTodo correcto.');
  process.exit(fallos ? 1 : 0);
}

void main();
