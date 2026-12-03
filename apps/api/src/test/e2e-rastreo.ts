import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../db/schema';
import { EmpaqueService } from '../modules/maintenance/empaque.service';

/**
 * Prueba de extremo a extremo del rastreo (02/12/2026), contra la API en
 * marcha.
 *
 * Arma a mano, en una fecha vieja, dos turnos del conductor de prueba 101:
 * uno de mañana y otro que cruza la medianoche, con un servicio, una pausa,
 * una parada larga, un rato sin señal y lecturas imprecisas. Comprueba los
 * kilómetros, los tiempos, que el hueco sale como hueco, el recorrido del
 * servicio, el permiso, la auditoría y «ubicar un móvil». Al final borra lo
 * suyo (la auditoría no: es de solo agregar).
 *
 *   pnpm --filter @tax/api exec tsx src/test/e2e-rastreo.ts
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const SUFIJO = Date.now().toString(36);
const TOKEN_ADMIN = `token-e2e-rastreo-admin-${SUFIJO}`;
const TOKEN_OPERADOR = `token-e2e-rastreo-operador-${SUFIJO}`;
const ADMIN = '01a20000-0000-7000-8000-0000000a07a1';
const OPERADOR = '01a20000-0000-7000-8000-0000000a07a2';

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

async function llamar(ruta: string, token: string | null) {
  const respuesta = await fetch(`${BASE}${ruta}`, { headers: token ? { cookie: `tax_session=${token}` } : {} });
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

/** Hora de Sogamoso (UTC−5) de un día dado, como instante. */
const hora = (dia: string, hhmm: string, masDias = 0) => new Date(new Date(`${dia}T${hhmm}:00-05:00`).getTime() + masDias * 86_400_000);
const MIN = 60_000;
const LAT0 = 5.7156;
const LNG0 = -72.9273;
/** Un punto a `m` metros al norte del centro. */
const alNorte = (m: number) => ({ lat: LAT0 + m / 110_540, lng: LNG0 });

async function main() {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const DIA = '2025-03-10';
  const turnoA = randomUUID();
  const turnoB = randomUUID();
  const carrera = randomUUID();
  const cliente = randomUUID();
  const codigo = `E2E-RASTREO-${SUFIJO}`;

  const { rows: conductores } = await db.query<{ id: string; vehicle_id: string }>(
    `select d.id, (select v.id from vehicles v order by v.plate limit 1) as vehicle_id from drivers d where d.code = '101'`,
  );
  if (!conductores[0]) {
    console.error('Falta el conductor de prueba 101 (corra el seed).');
    process.exit(1);
  }
  const conductor = conductores[0].id;
  const vehiculo = conductores[0].vehicle_id;

  await db.query(
    `insert into users (id, email, name, password_hash, role, totp_enabled) values
       ($1, 'e2e-nota@sogataxi.local', 'Prueba Nota', 'x', 'administrador', true),
       ($2, 'e2e-operador@sogataxi.local', 'Prueba Operadora', 'x', 'operador', true)
     on conflict (id) do nothing`,
    [ADMIN, OPERADOR],
  );
  await db.query(
    `insert into sessions (id, user_id, token_hash, expires_at) values
       (gen_random_uuid(), $1, $2, now() + interval '1 hour'), (gen_random_uuid(), $3, $4, now() + interval '1 hour')`,
    [ADMIN, sha(TOKEN_ADMIN), OPERADOR, sha(TOKEN_OPERADOR)],
  );

  /*
   * El turno A, de 8:00 a 10:00:
   *   8:00–8:10  libre, anda 3 km (300 m/min)
   *   8:10–8:38  quieto 28 min                         → parada larga
   *   8:40       acepta la carrera; 8:40–8:45 va a recoger, 1 km
   *   8:45–8:47  espera al pasajero
   *   8:47–9:00  con pasajero, 5,2 km (400 m/min), con 3 lecturas imprecisas en medio
   *   9:00–9:10  libre, anda 2 km
   *   9:10–9:25  sin lecturas                           → hueco de 15 min (reaparece 4 km más allá)
   *   9:25–9:30  libre, anda 1 km
   *   9:30–9:50  pausa de 20 min, quieto
   *   9:50–10:00 libre, anda 2 km
   */
  const inicioA = hora(DIA, '08:00');
  const lecturas: { t: Date; lat: number; lng: number; precision: number; ride: string | null }[] = [];
  const andar = (desdeMin: number, hastaMin: number, desdeM: number, porMin: number, ride: string | null = null) => {
    const paso = ride ? 1 / 6 : 0.5;
    for (let m = desdeMin; m <= hastaMin + 1e-9; m += paso) {
      lecturas.push({ t: new Date(inicioA.getTime() + m * MIN), ...alNorte(desdeM + (m - desdeMin) * porMin), precision: 10, ride });
    }
  };
  andar(0, 10, 0, 300);
  andar(10.5, 38, 3000, 0);
  andar(38.5, 39.5, 3000, 0);
  andar(40, 45, 3000, 200, carrera);
  andar(45.2, 47, 4000, 0, carrera);
  andar(47.2, 60, 4000, 400, carrera);
  // Tres lecturas imprecisas en plena carrera, a 2 km de la calle: no deben contar.
  for (const m of [50.05, 53.05, 56.05]) {
    lecturas.push({ t: new Date(inicioA.getTime() + m * MIN), lat: LAT0 + 0.02, lng: LNG0 + 0.02, precision: 900, ride: carrera });
  }
  andar(60.5, 70, 9120, 200);
  andar(85, 90, 15_000, 200);
  andar(90.5, 110, 16_000, 0);
  andar(110.5, 120, 16_000, 200);

  // El turno B cruza la medianoche: de 22:00 a 3:00 del día siguiente, andando despacio.
  const inicioB = hora(DIA, '22:00');
  const lecturasB: typeof lecturas = [];
  for (let m = 0; m <= 300; m += 0.5) lecturasB.push({ t: new Date(inicioB.getTime() + m * MIN), ...alNorte(m * 50), precision: 12, ride: null });

  try {
    await db.query(
      `insert into driver_shifts (id, driver_id, vehicle_id, started_at, ended_at, cierre) values
         ($1, $3, $4, $5, $6, 'conductor'), ($2, $3, $4, $7, $8, 'inactividad')`,
      [turnoA, turnoB, conductor, vehiculo, inicioA, hora(DIA, '10:00'), inicioB, hora(DIA, '03:00', 1)],
    );
    await db.query(`insert into customers (id, phone, name) values ($1, $2, 'Cliente Rastreo')`, [cliente, `+5731${Math.floor(10_000_000 + Math.random() * 89_999_999)}`]);
    await db.query(
      `insert into rides (id, code, status, customer_id, pickup_text, pickup_lat, pickup_lng, pickup_source, dropoff_text,
                          driver_id, vehicle_id, created_at, assigned_at, arrived_at, started_at, finished_at)
       values ($1, $2, 'COMPLETED', $3, 'Calle de prueba del rastreo', $4, $5, 'compartida', 'Destino de prueba',
               $6, $7, $8, $9, $10, $11, $12)`,
      [carrera, codigo, cliente, alNorte(4000).lat, LNG0, conductor, vehiculo,
        hora(DIA, '08:39'), hora(DIA, '08:40'), hora(DIA, '08:45'), hora(DIA, '08:47'), hora(DIA, '09:00')],
    );
    await db.query(`insert into driver_pauses (id, driver_id, shift_id, started_at, ended_at) values (gen_random_uuid(), $1, $2, $3, $4)`, [
      conductor, turnoA, hora(DIA, '09:30'), hora(DIA, '09:50'),
    ]);
    for (const [turno, lista] of [[turnoA, lecturas], [turnoB, lecturasB]] as const) {
      await db.query(
        `insert into driver_positions (id, driver_id, shift_id, lat, lng, accuracy_meters, ride_id, recorded_at)
         select gen_random_uuid(), $1, $2, x.lat, x.lng, x.precision, x.ride, x.t
           from unnest($3::float8[], $4::float8[], $5::int[], $6::uuid[], $7::timestamptz[]) as x(lat, lng, precision, ride, t)`,
        [conductor, turno, lista.map((l) => l.lat), lista.map((l) => l.lng), lista.map((l) => l.precision), lista.map((l) => l.ride), lista.map((l) => l.t)],
      );
    }

    console.log('\n1. Los turnos de un día, con sus servicios (el historial del móvil)');
    const delDia = await llamar(`/v1/admin/recorridos/conductores/${conductor}/turnos?fecha=${DIA}`, TOKEN_OPERADOR);
    assert(delDia.status === 200 && delDia.body.turnos?.length === 2, `dos turnos el mismo día (${delDia.body.turnos?.length})`, delDia.body);
    assert(delDia.body.turnos?.[0]?.servicios?.length === 1 && delDia.body.turnos[0].servicios[0].code === codigo, 'el primero con su servicio');
    assert(delDia.body.turnos?.[0]?.cierre === 'conductor' && delDia.body.turnos?.[1]?.cierre === 'inactividad', 'cada uno dice por qué se cerró');
    const alOtroDia = await llamar(`/v1/admin/recorridos/conductores/${conductor}/turnos?fecha=2025-03-11`, TOKEN_OPERADOR);
    assert(alOtroDia.body.turnos?.length === 1 && alOtroDia.body.turnos[0].id === turnoB, 'el que cruza la medianoche también sale al día siguiente', alOtroDia.body);
    const fechaMala = await llamar(`/v1/admin/recorridos/conductores/${conductor}/turnos?fecha=2025-02-30`, TOKEN_OPERADOR);
    assert(fechaMala.status === 400, `una fecha que no existe → 400 (${fechaMala.status})`);

    console.log('\n2. El permiso');
    const sinPermisoTurno = await llamar(`/v1/admin/recorridos/turnos/${turnoA}`, TOKEN_OPERADOR);
    assert(sinPermisoTurno.status === 403, `una operadora no ve el recorrido de un turno (${sinPermisoTurno.status})`);
    const sinPermisoCarrera = await llamar(`/v1/admin/recorridos/carreras/${carrera}`, TOKEN_OPERADOR);
    assert(sinPermisoCarrera.status === 403, `ni el de una carrera (${sinPermisoCarrera.status})`);
    const sinSesion = await llamar(`/v1/admin/recorridos/turnos/${turnoA}`, null);
    assert(sinSesion.status === 401, `sin sesión, nada (${sinSesion.status})`);

    console.log('\n3. El recorrido del turno');
    const antes = Date.now();
    const r = await llamar(`/v1/admin/recorridos/turnos/${turnoA}`, TOKEN_ADMIN);
    console.log(`  (respondió en ${Date.now() - antes} ms con ${lecturas.length} lecturas)`);
    assert(r.status === 200, `administración sí lo ve (${r.status})`, r.body);
    const res = r.body.resumen ?? {};
    assert(res.servicios?.total === 1 && res.servicios?.terminados === 1, 'un servicio terminado', res.servicios);
    // 3 + 1 + 5,2 + 2 + 1 + 2 = 14,2 km; los 4 km del hueco no se cuentan.
    assert(Math.abs(res.km?.total - 14.2) < 0.5, `recorrió unos 14,2 km (${res.km?.total})`, res.km);
    assert(Math.abs(res.km?.conPasajero - 5.2) < 0.3, `unos 5,2 con pasajero (${res.km?.conPasajero})`);
    assert(Math.abs(res.km?.vacio - 9) < 0.5, `y unos 9 vacío (${res.km?.vacio})`);
    assert(res.minutos?.total === 120, `el turno duró 120 min (${res.minutos?.total})`);
    assert(res.minutos?.enServicio === 20 && res.minutos?.conPasajero === 13, `20 min en servicio, 13 con pasajero (${res.minutos?.enServicio}, ${res.minutos?.conPasajero})`);
    assert(res.minutos?.pausa === 20, `20 min en pausa (${res.minutos?.pausa})`);
    assert(res.minutos?.sinSenal === 15, `15 min sin señal (${res.minutos?.sinSenal})`);
    assert(res.lecturas?.descartadas === 3, `las 3 lecturas imprecisas se descartaron (${res.lecturas?.descartadas})`);
    assert(res.pausasGuardadas === true, 'dice que este turno sí tiene pausas guardadas');
    assert(r.body.huecos?.length === 1 && r.body.huecos[0].minutos === 15, 'el hueco sale como hueco, uno solo', r.body.huecos);
    assert(r.body.paradas?.length === 1 && r.body.paradas[0].minutos >= 27 && r.body.paradas[0].minutos <= 30, `una parada larga de unos 28 min (${r.body.paradas?.[0]?.minutos})`, r.body.paradas);
    const tipos = (r.body.tramos ?? []).map((t: { tipo: string }) => t.tipo);
    assert(
      JSON.stringify(tipos) === JSON.stringify(['libre', 'parada', 'libre', 'en_camino', 'en_lugar', 'en_curso', 'libre', 'hueco', 'libre', 'pausa', 'libre']),
      'la línea de tiempo tiene los tramos en su orden',
      tipos,
    );
    const tramos = r.body.tramos ?? [];
    assert(tramos.every((t: { desde: string }, i: number) => i === 0 || t.desde === tramos[i - 1].hasta), 'sin solapes ni vacíos entre tramos');
    assert(tramos.filter((t: { rideId: string | null }) => t.rideId === carrera).length === 3, 'los tres tramos del servicio llevan su carrera');
    assert(r.body.puntos?.length >= 4 &&r.body.puntos.length < lecturas.length / 5, `el dibujo va simplificado (${r.body.puntos?.length} de ${lecturas.length} puntos)`);
    const lejos = (r.body.puntos ?? []).some((p: [number, number, number]) => Math.abs(p[1] - LNG0) > 0.01);
    assert(!lejos, 'y ninguna lectura imprecisa quedó en el dibujo');
    assert(r.body.turno?.cierre === 'conductor' && r.body.turno?.abierto === false, 'con el motivo del cierre');

    const rb = await llamar(`/v1/admin/recorridos/turnos/${turnoB}`, TOKEN_ADMIN);
    assert(rb.body.resumen?.minutos?.total === 300, `el que cruza la medianoche se mide entero: 300 min (${rb.body.resumen?.minutos?.total})`);
    assert(Math.abs(rb.body.resumen?.km?.total - 15) < 0.5, `y sus 15 km (${rb.body.resumen?.km?.total})`);
    const inexistente = await llamar(`/v1/admin/recorridos/turnos/${randomUUID()}`, TOKEN_ADMIN);
    assert(inexistente.status === 404, `un turno que no existe → 404 (${inexistente.status})`);

    console.log('\n3b. El recorrido de todo el día: los dos turnos en uno');
    const rutaDelDia = `/v1/admin/recorridos/conductores/${conductor}/dia?fecha=${DIA}`;
    assert((await llamar(rutaDelDia, TOKEN_OPERADOR)).status === 403, 'también pide el permiso');
    const d = await llamar(rutaDelDia, TOKEN_ADMIN);
    assert(d.status === 200, `administración sí lo ve (${d.status})`, d.body);
    assert(d.body.turnos?.length === 2 && d.body.abierto === false, 'trae los dos turnos del día', d.body.turnos);
    const rd = d.body.resumen ?? {};
    assert(rd.minutos?.total === 420, `en turno 120 + 300 = 420 min: lo de fuera de turno no cuenta (${rd.minutos?.total})`);
    assert(Math.abs(rd.km?.total - (res.km.total + rb.body.resumen.km.total)) < 0.15, `los kilómetros son la suma de los dos (${rd.km?.total})`);
    assert(rd.servicios?.total === 1 && rd.minutos?.pausa === 20 && rd.minutos?.sinSenal === 15, 'y los servicios, la pausa y el rato sin señal', rd);
    assert(rd.lecturas?.total === res.lecturas.total + rb.body.resumen.lecturas.total, `todas las lecturas (${rd.lecturas?.total})`);
    const tramosDelDia: { tipo: string; desde: string; hasta: string }[] = d.body.tramos ?? [];
    const fuera = tramosDelDia.filter((t) => t.tipo === 'fuera');
    assert(
      fuera.length === 1 && fuera[0]!.desde === hora(DIA, '10:00').toISOString() && fuera[0]!.hasta === inicioB.toISOString(),
      'entre un turno y otro queda un solo rato «fuera de turno», de 10:00 a 22:00',
      fuera,
    );
    assert(tramosDelDia.every((t, i) => i === 0 || t.desde === tramosDelDia[i - 1]!.hasta), 'sin solapes ni vacíos en la línea del día');
    assert(d.body.puntos?.length === r.body.puntos.length + rb.body.puntos.length, 'el dibujo son los dos recorridos, uno tras otro');
    const enOrden = (d.body.puntos ?? []).every((p: [number, number, number], i: number) => i === 0 || p[2] >= d.body.puntos[i - 1][2]);
    assert(enOrden, 'con los puntos en orden de hora');
    assert(d.body.servicios?.length === 1 && d.body.paradas?.length === r.body.paradas.length + (rb.body.paradas?.length ?? 0), 'con sus servicios y paradas');
    const sinTurnos = await llamar(`/v1/admin/recorridos/conductores/${conductor}/dia?fecha=2025-03-01`, TOKEN_ADMIN);
    assert(sinTurnos.status === 404, `un día sin turnos → 404 (${sinTurnos.status})`);
    const { rows: anotado } = await db.query(
      `select count(*)::int n from audit_log where action = 'Consultó el recorrido de un día' and at >= $1 and after->>'fecha' = $2`,
      [new Date(antes), DIA],
    );
    assert(anotado[0].n === 1, 'y la consulta queda en la auditoría, una vez', anotado[0]);

    console.log('\n4. El recorrido de un servicio');
    const c = await llamar(`/v1/admin/recorridos/carreras/${carrera}`, TOKEN_ADMIN);
    assert(c.status === 200, `se consulta (${c.status})`, c.body);
    const marcas = (c.body.marcas ?? []).map((m: { tipo: string }) => m.tipo);
    assert(JSON.stringify(marcas) === JSON.stringify(['acepto', 'llego', 'recogio', 'termino']), 'aceptó, llegó, recogió y terminó, en orden', marcas);
    assert((c.body.marcas ?? []).every((m: { punto: unknown }) => m.punto !== null), 'cada marca con su punto en el mapa');
    assert(Math.abs(c.body.marcas?.[0]?.kmALaRecogida - 1) < 0.1, `estaba a 1 km cuando la aceptó (${c.body.marcas?.[0]?.kmALaRecogida})`);
    const [camino, espera, viaje] = c.body.tramos ?? [];
    assert(camino?.minutos === 5 && Math.abs(camino?.km - 1) < 0.15, `5 min y 1 km hasta la recogida (${camino?.minutos} min, ${camino?.km} km)`);
    assert(espera?.minutos === 2, `esperó 2 min (${espera?.minutos})`);
    assert(viaje?.minutos === 13 && Math.abs(viaje?.km - 5.1) < 0.3, `13 min y unos 5,1 km con pasajero (${viaje?.minutos} min, ${viaje?.km} km)`);
    assert(c.body.lecturas?.descartadas === 3 && c.body.huecos?.length === 0, 'sin huecos, y las imprecisas fuera');

    console.log('\n5. La auditoría');
    const bitacora = await db.query<{ action: string; entity_id: string }>(
      `select action, entity_id from audit_log where actor_id = $1 and entity_id = any($2::text[]) order by seq`,
      [ADMIN, [turnoA, turnoB, codigo]],
    );
    assert(bitacora.rows.filter((f) => f.action === 'Consultó el recorrido de un turno').length === 2, 'quedó quién miró cada turno', bitacora.rows);
    assert(bitacora.rows.some((f) => f.action === 'Consultó el recorrido de una carrera' && f.entity_id === codigo), 'y quién miró la carrera');
    const deLaOperadora = await db.query<{ n: string }>(
      `select count(*)::text as n from audit_log where actor_id = $1 and action like 'Consultó el recorrido%'`,
      [OPERADOR],
    );
    assert(deLaOperadora.rows[0]?.n === '0', 'los intentos sin permiso no figuran como consultas');

    console.log('\n6. Ubicar un móvil (con su permiso desde el 03/12/2026)');
    const sinPermisoUbicar = await llamar('/v1/admin/recorridos/ubicar?q=101', TOKEN_OPERADOR);
    assert(sinPermisoUbicar.status === 403, `sin «Ubicar móviles», 403 (${sinPermisoUbicar.status})`);
    const contarUbicar = async () =>
      (await db.query<{ n: number }>(`select count(*)::int as n from audit_log where actor_id = $1 and action like 'Ubicó un móvil%'`, [ADMIN])).rows[0].n;
    const antesDeUbicar = await contarUbicar();
    const u = await llamar('/v1/admin/recorridos/ubicar?q=101', TOKEN_ADMIN);
    assert(u.status === 200 && u.body.hallado === true && u.body.codigo === '101', `por el código del conductor (${u.status})`, u.body);
    if (u.body.enTurno) {
      assert(u.body.enVivo === Boolean(u.body.ubicacion), 'en turno: en vivo solo si hay ubicación');
    } else {
      assert(u.body.enVivo === false, 'fuera de turno no se dice «en vivo»');
      assert(!u.body.ubicacion || new Date(u.body.ubicacion.at) <= new Date(u.body.turnoCerrado), 'y la ubicación es la última de su turno, con su hora', u.body);
    }
    assert((await contarUbicar()) === antesDeUbicar + 1, 'la consulta queda en la auditoría, en turno o no');
    const nadie = await llamar('/v1/admin/recorridos/ubicar?q=ZZZ999', TOKEN_ADMIN);
    assert(nadie.status === 200 && nadie.body.hallado === false, 'un móvil que no existe: no hallado', nadie.body);
    const vacio = await llamar('/v1/admin/recorridos/ubicar?q=', TOKEN_ADMIN);
    assert(vacio.status === 400, `sin escribir nada → 400 (${vacio.status})`);

    console.log('\n7. Empacado (03/12/2026): el recorrido queda igual después de empacar los turnos');
    const ver = async () => ({
      turnoA: (await llamar(`/v1/admin/recorridos/turnos/${turnoA}`, TOKEN_ADMIN)).body,
      turnoB: (await llamar(`/v1/admin/recorridos/turnos/${turnoB}`, TOKEN_ADMIN)).body,
      dia: (await llamar(rutaDelDia, TOKEN_ADMIN)).body,
      carrera: (await llamar(`/v1/admin/recorridos/carreras/${carrera}`, TOKEN_ADMIN)).body,
    });
    /*
     * Igual en todo, salvo la última cifra de las coordenadas: la API las da
     * con seis decimales y el empaque las guarda al centímetro, así que un
     * 5,7427395 puede salir 5,742739 antes y 5,74274 después. Se acepta una
     * millonésima de grado (11 cm) en coordenadas; todo lo demás, exacto.
     */
    const diferencia = (a: unknown, b: unknown, ruta = ''): string | null => {
      if (typeof a === 'number' && typeof b === 'number') {
        if (Number.isInteger(a) && Number.isInteger(b)) return a === b ? null : `${ruta}: ${a} ≠ ${b}`;
        return Math.abs(a - b) <= 1.01e-6 ? null : `${ruta}: ${a} ≠ ${b}`;
      }
      if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return `${ruta}: ${a.length} elementos ≠ ${b.length}`;
        for (let i = 0; i < a.length; i += 1) {
          const d = diferencia(a[i], b[i], `${ruta}[${i}]`);
          if (d) return d;
        }
        return null;
      }
      if (a && b && typeof a === 'object' && typeof b === 'object') {
        const claves = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const c of claves) {
          const d = diferencia((a as Record<string, unknown>)[c], (b as Record<string, unknown>)[c], `${ruta}.${c}`);
          if (d) return d;
        }
        return null;
      }
      return a === b ? null : `${ruta}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`;
    };
    const sueltas = async () =>
      Number((await db.query(`select count(*) n from driver_positions where shift_id = any($1::uuid[])`, [[turnoA, turnoB]])).rows[0].n);
    const antesDeEmpacar = await ver();
    const lecturasSueltas = await sueltas();
    const empaque = new EmpaqueService(drizzle(db, { schema, casing: 'snake_case' }) as never);
    const ra = await empaque.empacarTurno(turnoA, conductor);
    const rb2 = await empaque.empacarTurno(turnoB, conductor);
    assert(ra.puntos + rb2.puntos === lecturasSueltas, `se empacaron las ${lecturasSueltas} lecturas, ninguna menos`);
    assert((await sueltas()) === 0, 'y ya no quedan sueltas');
    const { rows: paquetes } = await db.query(`select puntos, octet_length(datos) bytes from driver_tracks where shift_id = any($1::uuid[])`, [[turnoA, turnoB]]);
    const bytes = paquetes.reduce((n, p) => n + Number(p.bytes), 0);
    assert(paquetes.length === 2, `un paquete por turno: ${bytes} bytes para ${lecturasSueltas} lecturas (${(bytes / lecturasSueltas).toFixed(1)} por lectura)`);
    const despues = await ver();
    for (const k of ['turnoA', 'turnoB', 'dia', 'carrera'] as const) {
      const d = diferencia(antesDeEmpacar[k], despues[k]);
      assert(d === null, `${k}: igual antes y después de empacar (líneas, tramos, paradas, kilómetros, servicios)`, d);
    }
    const otraVez = await empaque.empacarTurno(turnoA, conductor);
    assert(otraVez.puntos === 0, 'empacar dos veces no hace nada');
    const u2 = await llamar('/v1/admin/recorridos/ubicar?q=101', TOKEN_ADMIN);
    assert(u2.status === 200 && u2.body.hallado === true, 'Ubicar móvil sigue respondiendo con los turnos empacados', u2.body);
  } finally {
    await db.query('delete from driver_tracks where shift_id = any($1::uuid[])', [[turnoA, turnoB]]);
    await db.query('delete from driver_positions where shift_id = any($1::uuid[])', [[turnoA, turnoB]]);
    await db.query('delete from driver_pauses where shift_id = any($1::uuid[])', [[turnoA, turnoB]]);
    await db.query('delete from rides where id = $1', [carrera]);
    await db.query('delete from customers where id = $1', [cliente]);
    await db.query('delete from driver_shifts where id = any($1::uuid[])', [[turnoA, turnoB]]);
    await db.query('delete from sessions where token_hash = any($1::text[])', [[sha(TOKEN_ADMIN), sha(TOKEN_OPERADOR)]]);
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
