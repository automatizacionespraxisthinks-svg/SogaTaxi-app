import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';

/**
 * Simulación de un día de trabajo en Sogamoso (29/11/2026), antes de subir.
 *
 * Una flota repartida por la ciudad y clientes que piden como en la vida
 * real: por WhatsApp (lo que manda n8n) nombrando un sitio conocido, con una
 * dirección escrita, compartiendo la ubicación o un enlace de Maps; y por la
 * oficina. Cada taxi se comporta como un teléfono: recibe la oferta por el
 * socket, la acepta o la deja pasar, va al punto, marca «Llegué», sube al
 * pasajero y finaliza. Un n8n falso recibe los avisos al cliente y comprueba
 * su firma.
 *
 * Al final revisa carrera por carrera: dónde quedó el punto, a qué taxi se le
 * ofreció y a cuál se le asignó, qué avisos salieron y en qué orden.
 *
 *   tsx src/test/simulacion-produccion.ts   (con TAX_API_KEY y la API arrancada con
 *   N8N_WEBHOOK_URL=http://localhost:4600/n8n, N8N_WEBHOOK_SECRET=$SIM_N8N_SECRET
 *   y MIN_DURACION_CARRERA_MIN=1)
 *
 * SOLO contra una API de desarrollo. Los conductores (9101+) y los clientes
 * (+57310770xxxx) quedan marcados como de prueba; los conductores se
 * desactivan al terminar.
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
const API_KEY = process.env.TAX_API_KEY!;
const SECRETO_N8N = process.env.SIM_N8N_SECRET!;
const PUERTO_N8N = 4600;
const PIN = 'SG4821';

if (!/localhost|127\.0\.0\.1/.test(BASE)) throw new Error('Solo contra una API local');
if (!API_KEY || !SECRETO_N8N) throw new Error('Faltan TAX_API_KEY o SIM_N8N_SECRET');

type Punto = { lat: number; lng: number };
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ahora = () => Date.now();

function km(a: Punto, b: Punto): number {
  const r = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}
function cerca(p: Punto, metros: number): Punto {
  const d = (metros / 1000) * Math.sqrt(Math.random());
  const a = Math.random() * 2 * Math.PI;
  return { lat: p.lat + (d * Math.cos(a)) / 111.32, lng: p.lng + (d * Math.sin(a)) / (111.32 * Math.cos((p.lat * Math.PI) / 180)) };
}
/** Un paso de `metros` desde `de` hacia `a`. */
function avanzar(de: Punto, a: Punto, metros: number): Punto {
  const d = km(de, a) * 1000;
  if (d <= metros) return { ...a };
  const f = metros / d;
  return { lat: de.lat + (a.lat - de.lat) * f, lng: de.lng + (a.lng - de.lng) * f };
}

async function pedir(ruta: string, o: { cuerpo?: unknown; token?: string; clave?: boolean; metodo?: string; idem?: string } = {}) {
  const h: Record<string, string> = {};
  if (o.cuerpo !== undefined) h['content-type'] = 'application/json';
  if (o.token) h.authorization = `Bearer ${o.token}`;
  if (o.clave) h['x-api-key'] = API_KEY;
  if (o.idem) h['idempotency-key'] = o.idem;
  const inicio = performance.now();
  try {
    const r = await fetch(BASE + ruta, {
      method: o.metodo ?? (o.cuerpo !== undefined ? 'POST' : 'GET'),
      headers: h,
      body: o.cuerpo !== undefined ? JSON.stringify(o.cuerpo) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const t = await r.text();
    let cuerpo: Record<string, unknown> = {};
    try {
      cuerpo = t ? JSON.parse(t) : {};
    } catch {
      cuerpo = { crudo: t.slice(0, 200) };
    }
    return { estado: r.status, cuerpo, ms: performance.now() - inicio };
  } catch (e) {
    return { estado: 0, cuerpo: { error: String(e) }, ms: performance.now() - inicio };
  }
}

/* --------------------------------------------------------- n8n falso */

interface Aviso {
  tipo: string;
  rideId: string | null;
  firmaValida: boolean;
  datos: Record<string, unknown>;
  llegó: number;
}
const avisos: Aviso[] = [];
const servidorN8n = createServer((req, res) => {
  let cuerpo = '';
  req.on('data', (c) => (cuerpo += c));
  req.on('end', () => {
    const ts = String(req.headers['x-tax-timestamp'] ?? '');
    const firma = String(req.headers['x-tax-signature'] ?? '');
    const esperada = `v1=${createHmac('sha256', SECRETO_N8N).update(`${ts}.${cuerpo}`).digest('hex')}`;
    try {
      const e = JSON.parse(cuerpo) as { type: string; rideId?: string; data?: Record<string, unknown> };
      avisos.push({ tipo: e.type, rideId: e.rideId ?? null, firmaValida: firma === esperada, datos: e.data ?? {}, llegó: ahora() });
    } catch {
      /* cuerpo no JSON: se cuenta como aviso roto */
      avisos.push({ tipo: 'NO-JSON', rideId: null, firmaValida: false, datos: {}, llegó: ahora() });
    }
    res.writeHead(200).end('{}');
  });
});

/* ------------------------------------------------------------- flota */

/** Dónde arranca cada taxi: sitios reales de Sogamoso, con su vuelta. */
const PARADAS: Punto[] = [
  { lat: 5.7185, lng: -72.9337 }, // terminal
  { lat: 5.7148, lng: -72.9277 }, // plaza de la Villa
  { lat: 5.7133, lng: -72.9314 }, // hospital
  { lat: 5.7241, lng: -72.9226 }, // Iwoka
  { lat: 5.7046, lng: -72.9419 }, // UPTC
  { lat: 5.7031, lng: -72.9395 }, // Ara sur
  { lat: 5.7210, lng: -72.9335 }, // galería
  { lat: 5.7276, lng: -72.9210 }, // Uniboyacá
  { lat: 5.7095, lng: -72.9355 }, // Valle del Sol
  { lat: 5.7253, lng: -72.9394 }, // parque Libertador
  { lat: 5.7017, lng: -72.9287 }, // tránsito
  { lat: 5.7300, lng: -72.9194 }, // coliseo
];

interface Taxi {
  codigo: string;
  placa: string;
  nequi: boolean;
  token?: string;
  socket?: Socket;
  punto: Punto;
  carrera?: { id: string; destino: Punto; etapa: 'yendo' | 'llegó' | 'abordo'; desde: number };
  reloj?: NodeJS.Timeout;
  ofertas: number;
  rechazos: number;
}

const flota: Taxi[] = Array.from({ length: 24 }, (_, i) => ({
  codigo: String(9101 + i),
  placa: `SIM${String(i + 1).padStart(3, '0')}`,
  nequi: i % 6 === 0, // 4 de 24 reciben Nequi
  punto: cerca(PARADAS[i % PARADAS.length]!, 400),
  ofertas: 0,
  rechazos: 0,
}));

/* ---------------------------------------------------------- clientes */

type Escenario =
  | { tipo: 'lugar'; texto: string; lugar: string; esperado: Punto }
  | { tipo: 'direccion'; texto: string }
  | { tipo: 'compartida'; texto: string; punto: Punto }
  | { tipo: 'enlace'; texto: string; punto: Punto }
  | { tipo: 'fuera'; texto: string; punto: Punto }
  | { tipo: 'oficina'; texto: string; punto?: Punto }
  | { tipo: 'nequi'; texto: string; lugar: string; esperado: Punto }
  | { tipo: 'duplicado'; texto: string; lugar: string; esperado: Punto }
  | { tipo: 'dos-taxis'; texto: string; lugar: string; esperado: Punto }
  | { tipo: 'cancela'; texto: string; lugar: string; esperado: Punto };

const L = (texto: string, lugar: string, lat: number, lng: number) => ({ texto, lugar, esperado: { lat, lng } });
const ESCENARIOS: Escenario[] = [
  { tipo: 'lugar', ...L('la terminal', 'Terminal de Transportes', 5.7185, -72.9337) },
  { tipo: 'lugar', ...L('hospital regional', 'Hospital Regional de Sogamoso', 5.7133, -72.9314) },
  { tipo: 'direccion', texto: 'Calle 11 # 10-45' },
  { tipo: 'compartida', texto: 'Ubicación compartida', punto: { lat: 5.7262, lng: -72.9331 } },
  { tipo: 'lugar', ...L('el exito', 'Éxito', 5.716, -72.9295) },
  { tipo: 'lugar', ...L('galeria', 'Plaza de Mercado', 5.721, -72.9335) },
  { tipo: 'oficina', texto: 'Carrera 11 # 21-30' },
  { tipo: 'nequi', ...L('el iwoka', 'Centro Comercial Iwoka', 5.7241, -72.9226) },
  { tipo: 'direccion', texto: 'Carrera 10 # 15-30' },
  { tipo: 'lugar', ...L('uptc', 'UPTC Sogamoso', 5.7046, -72.9419) },
  { tipo: 'enlace', texto: 'https://maps.google.com/?q=5.7101,-72.9221', punto: { lat: 5.7101, lng: -72.9221 } },
  { tipo: 'fuera', texto: 'Ubicación compartida', punto: { lat: 5.5353, lng: -73.3678 } }, // Tunja
  { tipo: 'lugar', ...L('plaza 6 de septiembre', 'Plaza 6 de Septiembre', 5.7191, -72.9264) },
  { tipo: 'duplicado', ...L('clinica laguito', 'Clínica El Laguito', 5.7247, -72.9239) },
  { tipo: 'direccion', texto: 'Calle 14 # 9-20' },
  { tipo: 'dos-taxis', ...L('coliseo', 'Coliseo Alfonso Patiño Rosselli', 5.73, -72.9194) },
  { tipo: 'compartida', texto: 'Ubicación compartida', punto: { lat: 5.7034, lng: -72.9333 } },
  { tipo: 'lugar', ...L('morca', 'Santuario de Morcá', 5.7214, -72.8907) },
  { tipo: 'cancela', ...L('la alcaldia', 'Alcaldía de Sogamoso', 5.7193, -72.9276) },
  { tipo: 'oficina', texto: 'Hospital', punto: { lat: 5.7133, lng: -72.9314 } },
  { tipo: 'direccion', texto: 'Carrera 9 # 18-55' },
  { tipo: 'lugar', ...L('valle del sol', 'Clínica Valle del Sol', 5.7095, -72.9355) },
  { tipo: 'compartida', texto: 'Ubicación compartida', punto: { lat: 5.7172, lng: -72.9188 } },
  { tipo: 'lugar', ...L('el transito', 'Tránsito (INTRASOG)', 5.7017, -72.9287) },
  { tipo: 'nequi', ...L('universidad de boyaca', 'Universidad de Boyacá', 5.7276, -72.921) },
  { tipo: 'lugar', ...L('parque del sur', 'Parque Recreacional del Sur', 5.6791, -72.9537) },
  { tipo: 'direccion', texto: 'Calle 21 # 9-50' },
  { tipo: 'lugar', ...L('la policia', 'Estación de Policía', 5.7156, -72.9312) },
];

interface Pedido {
  n: number;
  escenario: Escenario;
  telefono: string;
  creadoEn: number;
  estado: number;
  codigoError?: string;
  ids: string[];
  ms: number;
}
const pedidos: Pedido[] = [];

async function pedirCarrera(n: number, e: Escenario, cookieOficina: string): Promise<void> {
  const telefono = `+57310770${String(1000 + n).slice(-4)}`;
  const base = { customerPhone: telefono, customerName: `Cliente Simulado ${n}` };
  const p: Pedido = { n, escenario: e, telefono, creadoEn: ahora(), estado: 0, ids: [], ms: 0 };
  pedidos.push(p);
  const idem = `sim-${randomUUID()}`;
  const conLugar = (texto: string) => ({ ...base, pickup: { text: texto }, line: 'Línea 1' });

  let r: Awaited<ReturnType<typeof pedir>>;
  switch (e.tipo) {
    case 'lugar':
    case 'cancela':
    case 'duplicado':
      r = await pedir('/v1/rides', { clave: true, idem, cuerpo: conLugar(e.texto) });
      break;
    case 'direccion':
      r = await pedir('/v1/rides', { clave: true, idem, cuerpo: { ...base, pickup: { text: e.texto }, line: 'Línea 1' } });
      break;
    case 'compartida':
    case 'fuera':
      r = await pedir('/v1/rides', { clave: true, idem, cuerpo: { ...base, pickup: { text: e.texto, point: e.punto }, line: 'Línea 2' } });
      break;
    case 'enlace':
      r = await pedir('/v1/rides', { clave: true, idem, cuerpo: { ...base, pickup: { text: 'Mi ubicación', link: e.texto }, line: 'Línea 2' } });
      break;
    case 'nequi':
      r = await pedir('/v1/rides', { clave: true, idem, cuerpo: { ...conLugar(e.texto), medioPago: 'nequi', pagoElectronico: true } });
      break;
    case 'dos-taxis':
      r = await pedir('/v1/rides', { clave: true, idem, cuerpo: { ...conLugar(e.texto), passengers: 6, cantidad: 2 } });
      break;
    case 'oficina': {
      const ini = performance.now();
      const resp = await fetch(`${BASE}/v1/admin/rides`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cookieOficina },
        body: JSON.stringify({ ...base, pickup: { text: e.texto, ...(e.punto ? { point: e.punto } : {}) } }),
      });
      const cuerpo = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      r = { estado: resp.status, cuerpo, ms: performance.now() - ini };
      break;
    }
  }
  p.estado = r.estado;
  p.ms = r.ms;
  p.codigoError = (r.cuerpo.code as string | undefined) ?? undefined;
  const lista = (r.cuerpo.rides as { id: string }[] | undefined)?.map((x) => x.id) ?? (r.cuerpo.id ? [r.cuerpo.id as string] : []);
  p.ids = lista;

  if (e.tipo === 'duplicado') {
    // El cliente impaciente vuelve a escribir «taxi» a los 3 s.
    await esperar(3000);
    const otra = await pedir('/v1/rides', { clave: true, idem: `sim-${randomUUID()}`, cuerpo: conLugar(e.texto) });
    p.codigoError = `segundo pedido: HTTP ${otra.estado} ${String(otra.cuerpo.code ?? '')}`;
  }
  if (e.tipo === 'cancela' && lista[0]) {
    // Se arrepiente antes de que llegue el taxi.
    setTimeout(() => {
      void pedir(`/v1/rides/${lista[0]}/cancel`, { clave: true, cuerpo: { reason: 'El cliente ya no lo necesita' } });
    }, 4000);
  }
}

/* --------------------------------------------------------- la prueba */

async function main(): Promise<void> {
  const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:16379');
  // Toda la flota sale de esta máquina; en la calle cada teléfono tiene su IP.
  const sinLimites = setInterval(() => {
    void redis.keys('tax:rl:*').then((k) => (k.length ? redis.del(...k) : 0)).catch(() => undefined);
  }, 200);
  await new Promise<void>((ok) => servidorN8n.listen(PUERTO_N8N, ok));
  const cookieOficina = `tax_session=${process.env.SIM_SESION ?? ''}`;

  console.log('\nSimulación de producción · Sogamoso');
  console.log(`${flota.length} taxis · ${ESCENARIOS.length} pedidos de clientes\n`);

  // 0. La flota de prueba, como la crea `carga.ts`, con su PIN de prueba.
  const base = await db.query<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  for (const t of flota) {
    await db.query(`insert into vehicles (id, plate, type, capacity) values ($1, $2, 'sedan', 4) on conflict (plate) where eliminado_at is null do update set active = true`, [randomUUID(), t.placa]);
    await db.query(
      `insert into drivers (id, code, name, phone, pin_hash, es_prueba, capacidades, acepta_pago_electronico)
       values ($1, $2, $3, $4, $5, true, $6, $7)
       on conflict (code) do update set active = true, eliminado_at = null, failed_attempts = 0, locked_until = null,
         suspendido_hasta = null, capacidades = excluded.capacidades, acepta_pago_electronico = excluded.acepta_pago_electronico`,
      [randomUUID(), t.codigo, `Simulado ${t.codigo}`, `+57318${t.codigo}000`, base.rows[0]!.pin_hash, t.nequi ? ['nequi'] : [], t.nequi],
    );
    await db.query(
      `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
       select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3 on conflict do nothing`,
      [randomUUID(), t.placa, t.codigo],
    );
  }
  await db.query(`update customers set es_prueba = true where phone like '+57310770%'`);

  // 1. Cada taxi entra, abre turno, conecta su socket y reporta posición.
  console.log('1. La flota entra y abre turno…');
  for (const t of flota) {
    const a = await pedir('/v1/auth/driver', { cuerpo: { code: t.codigo, pin: PIN, device: 'simulación', install: `sim-${t.codigo}`, appVersion: 8 } });
    t.token = a.cuerpo.token as string | undefined;
    if (!t.token) {
      console.log(`   ✗ ${t.codigo} no pudo entrar: HTTP ${a.estado}`);
      continue;
    }
    await pedir('/v1/driver/shift/close', { token: t.token, cuerpo: {} });
    await pedir('/v1/driver/position', { token: t.token, cuerpo: { point: t.punto, accuracyMeters: 8 } });
    const turno = await pedir('/v1/driver/shift/open', { token: t.token, cuerpo: { plate: t.placa } });
    if (turno.estado >= 300) console.log(`   ✗ ${t.codigo} no abrió turno: ${turno.estado} ${JSON.stringify(turno.cuerpo).slice(0, 120)}`);
    const s = io(`${BASE}/rt`, { auth: { token: t.token }, transports: ['websocket'] });
    t.socket = s;
    s.on('ride:offer', (o: { rideId: string }) => {
      t.ofertas += 1;
      if (t.carrera) return;
      // Uno de cada siete deja pasar la oferta (va manejando, no la vio).
      const acepta = Math.random() > 1 / 7;
      setTimeout(async () => {
        if (t.carrera) return;
        if (!acepta) {
          t.rechazos += 1;
          await pedir(`/v1/driver/rides/${o.rideId}/reject`, { token: t.token, cuerpo: {} });
          return;
        }
        const r = await pedir(`/v1/driver/rides/${o.rideId}/accept`, { token: t.token, cuerpo: {}, idem: randomUUID() });
        if (r.estado < 300) {
          const d = await db.query<{ lat: number; lng: number }>(`select pickup_lat lat, pickup_lng lng from rides where id = $1`, [o.rideId]);
          t.carrera = { id: o.rideId, destino: d.rows[0]!, etapa: 'yendo', desde: ahora() };
        }
      }, 1500 + Math.random() * 4000);
    });
  }
  const enTurno = flota.filter((t) => t.token);
  console.log(`   ${enTurno.length} de ${flota.length} en turno\n`);

  // 2. El teléfono de cada taxi: posición cada 2 s y las etapas de su carrera.
  for (const t of enTurno) {
    t.reloj = setInterval(() => {
      void (async () => {
        const c = t.carrera;
        if (!c) {
          t.punto = cerca(t.punto, 15);
        } else if (c.etapa === 'yendo') {
          t.punto = avanzar(t.punto, c.destino, 120); // ~200 km/h en tiempo comprimido: 120 m cada 2 s
          if (km(t.punto, c.destino) * 1000 < 60) {
            c.etapa = 'llegó';
            await pedir(`/v1/driver/rides/${c.id}/arrived`, { token: t.token, cuerpo: { at: t.punto } });
            setTimeout(() => {
              void pedir(`/v1/driver/rides/${c.id}/board`, { token: t.token, cuerpo: { at: t.punto } }).then(() => {
                c.etapa = 'abordo';
                c.desde = ahora();
              });
            }, 3000);
          }
        } else if (c.etapa === 'abordo') {
          t.punto = cerca(t.punto, 80);
          if (ahora() - c.desde > 65_000) {
            const fin = await pedir(`/v1/driver/rides/${c.id}/finish`, { token: t.token, cuerpo: { at: t.punto } });
            if (fin.estado < 300 || fin.estado === 409) t.carrera = undefined;
          }
        }
        await pedir('/v1/driver/position', { token: t.token, cuerpo: { point: t.punto, accuracyMeters: 8, ...(c ? { rideId: c.id } : {}) } });
      })();
    }, 2000);
  }
  await esperar(6000);

  // 3. Los clientes piden, uno cada 7 s, como una mañana movida.
  console.log('2. Los clientes piden taxi…');
  for (const [i, e] of ESCENARIOS.entries()) {
    await pedirCarrera(i + 1, e, cookieOficina);
    const p = pedidos.at(-1)!;
    console.log(`   ${String(i + 1).padStart(2)} · ${e.tipo.padEnd(10)} · ${e.texto.slice(0, 40).padEnd(40)} → HTTP ${p.estado}${p.codigoError ? ` (${p.codigoError})` : ''}`);
    await esperar(7000);
  }
  await db.query(`update customers set es_prueba = true where phone like '+57310770%'`);

  // 4. Que terminen: hasta que no quede ninguna abierta, con tope de 6 minutos.
  console.log('\n3. Esperando a que terminen las carreras…');
  const todos = pedidos.flatMap((p) => p.ids);
  const tope = ahora() + 6 * 60_000;
  while (ahora() < tope) {
    const abiertas = await db.query<{ n: number }>(
      `select count(*)::int n from rides where id = any($1) and status not in ('COMPLETED','CANCELLED','UNASSIGNED')`,
      [todos],
    );
    if (abiertas.rows[0]!.n === 0) break;
    await esperar(5000);
  }
  await esperar(8000); // los últimos avisos de n8n

  // 5. Revisión carrera por carrera.
  console.log('\n4. Revisión\n');
  const problemas: string[] = [];
  const filas = await db.query<{
    id: string; code: string; status: string; pickup_source: string; lat: number; lng: number; pickup_text: string;
    medio_pago: string; created_at: Date; assigned_at: Date | null; finished_at: Date | null; driver_code: string | null; plate: string | null;
  }>(
    `select r.id, r.code, r.status::text status, r.pickup_source, r.pickup_lat lat, r.pickup_lng lng, r.pickup_text, r.medio_pago,
            r.created_at, r.assigned_at, r.finished_at, d.code driver_code, v.plate
       from rides r left join drivers d on d.id = r.driver_id left join vehicles v on v.id = r.vehicle_id
      where r.id = any($1)`,
    [todos],
  );
  const porId = new Map(filas.rows.map((f) => [f.id, f]));
  const ofertas = await db.query<{ ride_id: string; code: string; wave: number; distance_km: number; response: string; capacidades: string[] }>(
    `select o.ride_id, d.code, o.wave, o.distance_km, o.response::text response, d.capacidades from ride_offers o join drivers d on d.id = o.driver_id where o.ride_id = any($1)`,
    [todos],
  );
  const tiemposAsignacion: number[] = [];
  const tabla: string[] = [];

  for (const p of pedidos) {
    const e = p.escenario;
    if (e.tipo === 'fuera') {
      if (p.estado < 400 || p.codigoError !== 'OUT_OF_COVERAGE') problemas.push(`#${p.n} fuera de Sogamoso: se esperaba OUT_OF_COVERAGE y fue HTTP ${p.estado} ${p.codigoError ?? ''}`);
      tabla.push(`#${String(p.n).padStart(2)} fuera       rechazada como se esperaba (${p.codigoError})`);
      continue;
    }
    if (p.estado >= 300 || p.ids.length === 0) {
      problemas.push(`#${p.n} ${e.tipo} «${e.texto}»: no se creó (HTTP ${p.estado} ${p.codigoError ?? ''})`);
      continue;
    }
    if (e.tipo === 'duplicado' && !/409/.test(p.codigoError ?? '')) problemas.push(`#${p.n} el segundo «taxi» del mismo cliente no se frenó: ${p.codigoError}`);
    if (e.tipo === 'dos-taxis' && p.ids.length !== 2) problemas.push(`#${p.n} pidió 2 taxis y se crearon ${p.ids.length}`);

    for (const id of p.ids) {
      const f = porId.get(id)!;
      const suyas = ofertas.rows.filter((o) => o.ride_id === id);
      const ganadora = suyas.find((o) => o.response === 'accepted');
      // ¿Dónde quedó el punto?
      if ('esperado' in e) {
        const m = Math.round(km(f, e.esperado) * 1000);
        if (m > 80) problemas.push(`#${p.n} «${e.texto}» quedó a ${m} m de ${e.lugar}`);
        if (f.pickup_source !== 'catalogo') problemas.push(`#${p.n} «${e.texto}» se ubicó por «${f.pickup_source}», no por el catálogo`);
      }
      if (e.tipo === 'compartida' || e.tipo === 'enlace') {
        const m = Math.round(km(f, e.punto) * 1000);
        if (m > 5) problemas.push(`#${p.n} la ubicación compartida se movió ${m} m`);
      }
      if (e.tipo === 'direccion' || e.tipo === 'oficina') {
        const dentro = f.lat > 5.66 && f.lat < 5.77 && f.lng > -72.99 && f.lng < -72.86;
        if (!dentro) problemas.push(`#${p.n} la dirección «${e.texto}» quedó fuera de Sogamoso (${f.lat}, ${f.lng})`);
      }
      // ¿A quién se le ofreció?
      if (e.tipo === 'nequi') {
        const sinNequi = suyas.filter((o) => !o.capacidades.includes('nequi'));
        if (sinNequi.length) problemas.push(`#${p.n} carrera con Nequi ofrecida a ${sinNequi.length} taxis que no reciben Nequi`);
      }
      // El primero en recibirla: el más cercano de los libres de su ronda.
      if (ganadora) {
        const ronda1 = suyas.filter((o) => o.wave === ganadora.wave);
        const masCerca = Math.min(...ronda1.map((o) => o.distance_km));
        if (ganadora.distance_km > masCerca + 3) problemas.push(`#${p.n} la tomó un taxi a ${ganadora.distance_km.toFixed(1)} km habiendo uno a ${masCerca.toFixed(1)} km en la misma ronda`);
      }
      if (f.assigned_at) tiemposAsignacion.push((f.assigned_at.getTime() - f.created_at.getTime()) / 1000);
      // Avisos al cliente.
      const suyos = avisos.filter((a) => a.rideId === id);
      const tipos = suyos.map((a) => a.tipo);
      if (suyos.some((a) => !a.firmaValida)) problemas.push(`#${p.n} ${f.code}: aviso con firma inválida`);
      if (!tipos.includes('ride.created')) problemas.push(`#${p.n} ${f.code}: no salió «ride.created»`);
      if (f.status === 'COMPLETED') {
        const orden = ['ride.assigned', 'ride.driver_arrived', 'ride.started', 'ride.completed'];
        const pos = orden.map((t) => tipos.indexOf(t));
        if (pos.some((x) => x < 0)) problemas.push(`#${p.n} ${f.code}: faltan avisos (${orden.filter((_, i) => pos[i]! < 0).join(', ')})`);
        else if (pos.some((x, i) => i > 0 && x < pos[i - 1]!)) problemas.push(`#${p.n} ${f.code}: avisos fuera de orden (${tipos.join(' → ')})`);
        const asignado = suyos.find((a) => a.tipo === 'ride.assigned');
        if (asignado && !JSON.stringify(asignado.datos).includes(f.plate ?? '¿?')) problemas.push(`#${p.n} ${f.code}: el aviso de asignación no trae la placa ${f.plate}`);
      }
      if (f.status === 'CANCELLED' && e.tipo === 'cancela' && !tipos.includes('ride.cancelled')) problemas.push(`#${p.n} ${f.code}: canceló el cliente y no salió «ride.cancelled»`);
      if (f.status === 'UNASSIGNED' && !tipos.includes('ride.no_driver')) problemas.push(`#${p.n} ${f.code}: sin taxi y no salió «ride.no_driver»`);
      const esperadoFinal = e.tipo === 'cancela' ? 'CANCELLED' : 'COMPLETED';
      if (f.status !== esperadoFinal) problemas.push(`#${p.n} ${f.code} «${e.texto}» terminó en ${f.status} (se esperaba ${esperadoFinal})`);
      tabla.push(
        `#${String(p.n).padStart(2)} ${e.tipo.padEnd(10)} ${f.code} ${f.status.padEnd(10)} ${f.pickup_source.padEnd(11)} ` +
          `${(f.driver_code ? `taxi ${f.driver_code} ${f.plate}` : 'sin taxi').padEnd(20)} ` +
          `${f.assigned_at ? `asignada en ${Math.round((f.assigned_at.getTime() - f.created_at.getTime()) / 1000)} s` : ''.padEnd(16)} · ${suyas.length} ofertas · avisos: ${tipos.map((t) => t.replace('ride.', '')).join('→')}`,
      );
    }
  }

  // Ningún taxi con dos carreras a la vez.
  const dobles = await db.query<{ n: number }>(
    `select count(*)::int n from (select driver_id from rides where id = any($1) and driver_id is not null
       and status in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS') group by driver_id having count(*) > 1) x`,
    [todos],
  );
  if (dobles.rows[0]!.n) problemas.push(`${dobles.rows[0]!.n} taxis quedaron con dos carreras a la vez`);
  if (avisos.some((a) => !a.firmaValida)) problemas.push(`${avisos.filter((a) => !a.firmaValida).length} avisos a n8n con firma inválida en total`);

  for (const l of tabla) console.log(l);
  const orden = [...tiemposAsignacion].sort((a, b) => a - b);
  const pct = (q: number) => (orden.length ? Math.round(orden[Math.min(orden.length - 1, Math.floor(q * orden.length))]!) : 0);
  const msCrear = pedidos.map((p) => p.ms).sort((a, b) => a - b);
  console.log(`\nAsignación: mediana ${pct(0.5)} s · p95 ${pct(0.95)} s · máx ${pct(1)} s (${orden.length} asignadas)`);
  console.log(`Crear la carrera (respuesta de la API): mediana ${Math.round(msCrear[Math.floor(msCrear.length / 2)]!)} ms · máx ${Math.round(msCrear.at(-1)!)} ms`);
  console.log(`Ofertas recibidas por los taxis: ${flota.reduce((s, t) => s + t.ofertas, 0)} · dejadas pasar: ${flota.reduce((s, t) => s + t.rechazos, 0)}`);
  console.log(`Avisos recibidos por el n8n falso: ${avisos.filter((a) => a.rideId && todos.includes(a.rideId)).length} de estas carreras`);

  console.log(problemas.length ? `\n${problemas.length} PROBLEMAS:\n  - ${problemas.join('\n  - ')}` : '\nTODO BIEN: sin problemas.');

  // 6. Limpieza: turnos cerrados y la flota de prueba desactivada.
  for (const t of flota) {
    clearInterval(t.reloj);
    t.socket?.disconnect();
    if (t.token) await pedir('/v1/driver/shift/close', { token: t.token, cuerpo: {} });
  }
  await db.query(`update drivers set active = false where code between '9101' and '9124'`);
  clearInterval(sinLimites);
  servidorN8n.close();
  redis.disconnect();
  await db.end();
  process.exitCode = problemas.length ? 1 : 0;
}

main().catch((e: unknown) => {
  console.error('\nLa simulación falló:', e);
  process.exitCode = 1;
});
