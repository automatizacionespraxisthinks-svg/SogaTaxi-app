import 'dotenv/config';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { io, type Socket } from 'socket.io-client';
import { CENTRO } from './coordenadas';

/**
 * Todos a la vez: taxis, clientes de la aplicación y operadoras, contra la
 * API en marcha (24/12/2026). `carga.ts` mide solo la flota; aquí cada quien
 * hace su recorrido completo, como un día de mucho movimiento:
 *
 *  - el taxi entra, abre turno, manda su posición, recibe la oferta, acepta (o
 *    no), va al punto, marca «Llegué», sube al pasajero y finaliza;
 *  - el cliente se registra, busca su dirección, pide, pregunta cada cinco
 *    segundos y a veces cancela o toca dos veces;
 *  - la operadora tiene el panel abierto, con sus consultas y su socket, y de
 *    vez en cuando crea una carrera.
 *
 * Mientras corre se vigila cada segundo que no se rompan las reglas: un taxi
 * con dos carreras o dos ofertas, una carrera con dos conductores, un doble
 * toque que mande dos taxis, un cliente que vea viajes ajenos. Con una
 * duración larga sirve de prueba de estabilidad: imprime una línea por minuto
 * y compara la memoria del comienzo con la del final.
 *
 *   tsx src/test/carga-todos.ts [--taxis 300] [--clientes 200] [--operadoras 5]
 *     [--minutos 10] [--pausa 60] [--posicion-cada 2] [--cortes 0]
 *
 * Con `--cortes 2` se provoca un corte cada dos minutos, por turnos: se
 * cierran las conexiones con Postgres, las de Redis, se congela Redis, se
 * congela Postgres y se reinicia Redis. Mientras dura se admiten fallas; lo
 * que se exige es que a los 30 segundos no quede ninguna y que las reglas no
 * se rompan nunca.
 *
 * SOLO contra una API de desarrollo, arrancada sin GOOGLE_GEOCODING_API_KEY
 * (cada búsqueda podría costar una consulta) y con MIN_DURACION_CARRERA_MIN=0.
 * Los conductores (9001 en adelante) quedan inactivos y las cuentas de los
 * clientes se borran al terminar.
 */

const BASE = process.env.API_BASE ?? 'http://localhost:3000';
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw new Error('Solo contra una API local');

function opcion(nombre: string, porDefecto: number): number {
  const i = process.argv.indexOf(`--${nombre}`);
  const valor = i > 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(valor) && valor >= 0 ? valor : porDefecto;
}
const TAXIS = opcion('taxis', 300);
const CLIENTES = opcion('clientes', 200);
const OPERADORAS = opcion('operadoras', 5);
const MINUTOS = opcion('minutos', 10);
/** Lo que descansa un cliente entre un viaje y el siguiente, en promedio. */
const PAUSA_S = opcion('pausa', 60);
const POSICION_CADA_S = opcion('posicion-cada', 2);
const CORTES_MIN = opcion('cortes', 0);
/** Hasta cuándo se admiten fallas por el corte que se provocó. */
let enCorteHasta = 0;
let fallasPorCorte = 0;

type Punto = { lat: number; lng: number };
type Cuerpo = Record<string, any>;
const esperar = (ms: number) => new Promise((listo) => setTimeout(listo, ms));
const entre = (a: number, b: number) => a + Math.random() * (b - a);

function cerca(p: Punto, metros: number): Punto {
  const d = metros * Math.sqrt(Math.random());
  const a = Math.random() * 2 * Math.PI;
  return { lat: p.lat + (d * Math.cos(a)) / 111_320, lng: p.lng + (d * Math.sin(a)) / (111_320 * Math.cos((p.lat * Math.PI) / 180)) };
}
function metros(a: Punto, b: Punto): number {
  const y = (b.lat - a.lat) * 111_320;
  const x = (b.lng - a.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(x, y);
}
function avanzar(de: Punto, a: Punto, paso: number): Punto {
  const d = metros(de, a);
  if (d <= paso) return { ...a };
  return { lat: de.lat + ((a.lat - de.lat) * paso) / d, lng: de.lng + ((a.lng - de.lng) * paso) / d };
}

/* ------------------------------------------------------------- medidas */

class Medida {
  readonly ms: number[] = [];
  readonly estados = new Map<number, number>();
  anotar(ms: number, estado: number): void {
    this.ms.push(ms);
    this.estados.set(estado, (this.estados.get(estado) ?? 0) + 1);
  }
  percentil(p: number): number {
    if (!this.ms.length) return 0;
    const orden = [...this.ms].sort((a, b) => a - b);
    return Math.round(orden[Math.min(orden.length - 1, Math.floor((p / 100) * orden.length))]!);
  }
  resumen(): string {
    const estados = [...this.estados].sort((a, b) => a[0] - b[0]).map(([e, n]) => `${e}×${n}`).join(' ');
    return `${String(this.ms.length).padStart(7)} · p50 ${this.percentil(50)} · p95 ${this.percentil(95)} · p99 ${this.percentil(99)} · máx ${this.percentil(100)} ms · ${estados}`;
  }
}
const medidas = new Map<string, Medida>();
const deEsteMinuto = { ms: [] as number[], fallas: 0 };
const ejemplosDeFalla = new Map<string, number>();

interface Opciones {
  cuerpo?: unknown;
  token?: string;
  sesion?: string;
  idem?: string;
  metodo?: string;
  ip?: string;
}
async function pedir(que: string, ruta: string, o: Opciones = {}): Promise<{ estado: number; cuerpo: Cuerpo }> {
  const h: Record<string, string> = {};
  if (o.cuerpo !== undefined) h['content-type'] = 'application/json';
  if (o.token) h.authorization = `Bearer ${o.token}`;
  if (o.sesion) h.cookie = `tax_session=${o.sesion}`;
  if (o.idem) h['idempotency-key'] = o.idem;
  // Cada teléfono sale por su dirección, como en la calle: así los límites por
  // red siguen puestos durante la prueba en vez de apagarlos.
  if (o.ip) h['x-forwarded-for'] = o.ip;
  const inicio = performance.now();
  let estado = 0;
  let cuerpo: Cuerpo = {};
  try {
    const r = await fetch(BASE + ruta, {
      method: o.metodo ?? (o.cuerpo !== undefined ? 'POST' : 'GET'),
      headers: h,
      body: o.cuerpo !== undefined ? JSON.stringify(o.cuerpo) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const texto = await r.text();
    estado = r.status;
    try {
      cuerpo = texto ? (JSON.parse(texto) as Cuerpo) : {};
    } catch {
      cuerpo = { crudo: texto.slice(0, 200) };
    }
  } catch (error) {
    cuerpo = { error: String(error) };
  }
  const ms = performance.now() - inicio;
  let m = medidas.get(que);
  if (!m) medidas.set(que, (m = new Medida()));
  m.anotar(ms, estado);
  deEsteMinuto.ms.push(ms);
  // Un 400 aquí es la prueba mal escrita, y un 401 o 403, una sesión que se perdió sola.
  if (estado === 0 || estado >= 500 || [400, 401, 403, 404, 422].includes(estado)) {
    deEsteMinuto.fallas += 1;
    // Cuenta cuándo salió, no cuándo volvió: una que esperó puede contestar tarde.
    if (Date.now() - ms < enCorteHasta) {
      fallasPorCorte += 1;
      return { estado, cuerpo };
    }
    const clave = `${que} ${estado} ${String(cuerpo.detail ?? cuerpo.error ?? '').slice(0, 120)}`;
    ejemplosDeFalla.set(clave, (ejemplosDeFalla.get(clave) ?? 0) + 1);
  }
  return { estado, cuerpo };
}
const bien = (r: { estado: number }) => r.estado >= 200 && r.estado < 300;

async function porTandas<T>(lista: T[], aLaVez: number, tarea: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(aLaVez, lista.length) }, async () => {
      while (i < lista.length) await tarea(lista[i++]!);
    }),
  );
}

/* --------------------------------------------------------------- estado */

const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
db.on('error', () => undefined);
const q = async <T extends Cuerpo>(s: string, p: unknown[] = []) => (await db.query<T>(s, p)).rows;

let corriendo = true;
const problemas = new Map<string, number>();
const problema = (texto: string) => problemas.set(texto, (problemas.get(texto) ?? 0) + 1);
const cuenta = { pedidos: 0, llenos: 0, dobles: 0, canceladosPorCliente: 0, terminados: 0, sinTaxi: 0, ofertas: 0, aceptadas: 0, ganoOtro: 0, eventosOficina: 0, reconexiones: 0 };
const hastaOferta: number[] = [];
const creadaEn = new Map<string, number>();

/* ---------------------------------------------------------------- taxis */

interface Taxi {
  codigo: string;
  placa: string;
  ip: string;
  token?: string;
  socket?: Socket;
  punto: Punto;
  carrera?: { id: string; destino: Punto; etapa: 'yendo' | 'llego' | 'abordo'; hasta: number };
  ocupado: boolean;
  reloj?: NodeJS.Timeout;
}
const PIN = 'SG4821';
// 198.18.0.0/15 está reservado para pruebas de rendimiento: no es de nadie.
const ipDe = (n: number) => `198.18.${Math.floor(n / 250)}.${(n % 250) + 1}`;

async function prepararFlota(flota: Taxi[]): Promise<void> {
  const [base] = await q<{ pin_hash: string }>(`select pin_hash from drivers where code = '101'`);
  if (!base?.pin_hash) throw new Error('No existe el conductor 101: ¿falta sembrar la base?');
  for (const t of flota) {
    await q(`insert into vehicles (id, plate, type, capacity) values ($1, $2, 'sedan', 4) on conflict (plate) where eliminado_at is null do nothing`, [randomUUID(), t.placa]);
    await q(
      `insert into drivers (id, code, name, phone, pin_hash, es_prueba) values ($1, $2, $3, $4, $5, true)
       on conflict (code) do update set active = true, failed_attempts = 0, locked_until = null, suspendido_hasta = null, motivo_suspension = null, pin_hash = excluded.pin_hash`,
      [randomUUID(), t.codigo, `Carga ${t.codigo}`, `+57319${t.codigo}000`, base.pin_hash],
    );
    await q(
      `insert into vehicle_drivers (id, vehicle_id, driver_id, role, origen)
       select $1, v.id, d.id, 'conductor', 'panel' from vehicles v, drivers d where v.plate = $2 and d.code = $3 on conflict do nothing`,
      [randomUUID(), t.placa, t.codigo],
    );
  }
}

async function tomarla(t: Taxi, rideId: string): Promise<void> {
  const r = await pedir('taxi: aceptar', `/v1/driver/rides/${rideId}/accept`, { token: t.token, cuerpo: {}, idem: randomUUID(), ip: t.ip });
  if (r.estado === 409) cuenta.ganoOtro += 1;
  if (!bien(r)) return;
  cuenta.aceptadas += 1;
  const [d] = await q<Punto>(`select pickup_lat lat, pickup_lng lng from rides where id = $1`, [rideId]);
  if (d) t.carrera = { id: rideId, destino: d, etapa: 'yendo', hasta: 0 };
}

/** Un latido del teléfono: su etapa si le toca, y la posición. */
async function latido(t: Taxi): Promise<void> {
  if (!corriendo || t.ocupado) return;
  t.ocupado = true;
  try {
    const c = t.carrera;
    if (!c) t.punto = cerca(t.punto, 12);
    else if (c.etapa === 'yendo') {
      t.punto = avanzar(t.punto, c.destino, 60 * POSICION_CADA_S);
      if (metros(t.punto, c.destino) < 40) {
        const r = await pedir('taxi: llegué', `/v1/driver/rides/${c.id}/arrived`, { token: t.token, cuerpo: { at: t.punto }, ip: t.ip });
        if (bien(r)) Object.assign(c, { etapa: 'llego', hasta: Date.now() + entre(3_000, 10_000) });
        else if (r.estado >= 400 && r.estado < 500 && r.estado !== 429) t.carrera = undefined;
      }
    } else if (c.etapa === 'llego' && Date.now() > c.hasta) {
      const r = await pedir('taxi: a bordo', `/v1/driver/rides/${c.id}/board`, { token: t.token, cuerpo: { at: t.punto }, ip: t.ip });
      if (bien(r)) Object.assign(c, { etapa: 'abordo', hasta: Date.now() + entre(20_000, 60_000) });
      else if (r.estado >= 400 && r.estado < 500 && r.estado !== 429) t.carrera = undefined;
    } else if (c.etapa === 'abordo') {
      t.punto = cerca(t.punto, 60);
      if (Date.now() > c.hasta) {
        const r = await pedir('taxi: finalizar', `/v1/driver/rides/${c.id}/finish`, { token: t.token, cuerpo: { at: t.punto }, ip: t.ip });
        if (bien(r)) cuenta.terminados += 1;
        if (bien(r) || (r.estado >= 400 && r.estado < 500 && r.estado !== 429)) t.carrera = undefined;
      }
    }
    await pedir('taxi: posición', '/v1/driver/position', {
      token: t.token,
      cuerpo: { point: t.punto, accuracyMeters: 8, ...(t.carrera ? { rideId: t.carrera.id } : {}) },
      ip: t.ip,
    });
  } finally {
    t.ocupado = false;
  }
}

async function conectarTaxi(t: Taxi): Promise<void> {
  const socket = io(`${BASE}/rt`, { auth: { token: t.token }, transports: ['websocket'], reconnection: true });
  t.socket = socket;
  socket.io.on('reconnect', () => {
    cuenta.reconexiones += 1;
  });
  socket.on('ride:offer', (oferta: { rideId: string; offerId?: string; firma?: string }) => {
    if (!corriendo) return;
    cuenta.ofertas += 1;
    const nacio = creadaEn.get(oferta.rideId);
    if (nacio) {
      hastaOferta.push(Date.now() - nacio);
      creadaEn.delete(oferta.rideId);
    }
    if (oferta.offerId && oferta.firma) {
      void pedir('taxi: recibido', '/v1/driver/push/recibido', { cuerpo: { offerId: oferta.offerId, firma: oferta.firma }, ip: t.ip });
    }
    if (t.carrera) return;
    const azar = Math.random();
    setTimeout(() => {
      if (!corriendo || t.carrera) return;
      if (azar < 0.75) void tomarla(t, oferta.rideId);
      else if (azar < 0.85) void pedir('taxi: rechazar', `/v1/driver/rides/${oferta.rideId}/reject`, { token: t.token, cuerpo: {}, ip: t.ip });
    }, entre(800, 5_000));
  });
  socket.on('ride:changed', (r: { id?: string; rideId?: string; status?: string }) => {
    if (t.carrera && (r.id ?? r.rideId) === t.carrera.id && r.status === 'CANCELLED') t.carrera = undefined;
  });
  await new Promise<void>((listo) => {
    const tope = setTimeout(listo, 8_000);
    socket.once('connect', () => {
      clearTimeout(tope);
      listo();
    });
  });
}

/* ------------------------------------------------------------- clientes */

interface Cliente {
  n: number;
  ip: string;
  token?: string;
  suyos: Set<string>;
}
const BUSQUEDAS = ['calle 11 # 10-45', 'terminal', 'hospital regional', 'carrera 10 # 15-30', 'iwoka', 'plaza de la villa'];

async function vivirComoCliente(c: Cliente, fin: number): Promise<void> {
  await esperar(entre(0, PAUSA_S * 1000));
  while (corriendo && Date.now() < fin) {
    const punto = cerca(CENTRO, 1_500);
    if (Math.random() < 0.5) await pedir('cliente: buscar', '/v1/cliente/buscar', { token: c.token, cuerpo: { texto: BUSQUEDAS[Math.floor(Math.random() * BUSQUEDAS.length)] }, ip: c.ip });
    await pedir('cliente: dirección', '/v1/cliente/direccion', { token: c.token, cuerpo: { punto }, ip: c.ip });
    const idem = randomUUID();
    const mandar = () => pedir('cliente: pedir', '/v1/cliente/viajes', { token: c.token, idem, cuerpo: { direccion: `Prueba de carga ${c.n}`, punto }, ip: c.ip });
    const antes = Date.now();
    // Uno de cada diez toca dos veces: tiene que salir un solo taxi.
    const doble = Math.random() < 0.1;
    const respuestas = await Promise.all(doble ? [mandar(), mandar()] : [mandar()]);
    if (doble) cuenta.dobles += 1;
    let buena = respuestas.find(bien);
    // Sin respuesta, la aplicación manda otra vez el mismo pedido: no puede salir otro taxi.
    for (let i = 0; !buena && i < 5 && respuestas.some((r) => r.estado === 0 || r.estado >= 500); i += 1) {
      await esperar(3_000);
      const otra = await mandar();
      if (bien(otra)) buena = otra;
      else if (otra.estado !== 0 && otra.estado < 500 && otra.cuerpo.code !== 'IDEMPOTENCY_IN_PROGRESS') break;
    }
    if (!buena) {
      if (respuestas.some((r) => r.estado === 429 || r.estado === 503 || r.estado === 409)) cuenta.llenos += 1;
      await esperar(entre(10_000, 25_000));
      continue;
    }
    cuenta.pedidos += 1;
    const nuevos = (buena.cuerpo.viajes as { id: string; etapa: string }[]).filter((v) => !c.suyos.has(v.id));
    if (nuevos.length !== 1) problema(`un pedido devolvió ${nuevos.length} viajes nuevos`);
    const id = nuevos[0]?.id;
    if (!id) continue;
    c.suyos.add(id);
    creadaEn.set(id, antes);
    const cancelaEn = Math.random() < 0.12 ? Date.now() + entre(2_000, 40_000) : Infinity;
    let etapa = 'buscando';
    const tope = Date.now() + 8 * 60_000;
    while (corriendo && Date.now() < tope) {
      await esperar(5_000);
      if (Date.now() > cancelaEn && (etapa === 'buscando' || etapa === 'en_camino')) {
        const r = await pedir('cliente: cancelar', `/v1/cliente/viajes/${id}/cancelar`, { token: c.token, cuerpo: { motivo: 'Ya no lo necesito' }, ip: c.ip });
        if (bien(r)) {
          cuenta.canceladosPorCliente += 1;
          break;
        }
      }
      const r = await pedir('cliente: preguntar', '/v1/cliente/viajes?vivos=1', { token: c.token, ip: c.ip });
      if (!bien(r)) continue;
      const viajes = r.cuerpo.viajes as { id: string; etapa: string }[];
      if (viajes.some((v) => !c.suyos.has(v.id))) problema('un cliente vio un viaje que no es suyo');
      const mio = viajes.find((v) => v.id === id);
      if (!mio) break;
      etapa = mio.etapa;
      if (etapa === 'sin_taxi') cuenta.sinTaxi += 1;
      if (['terminado', 'cancelado', 'sin_taxi'].includes(etapa)) break;
    }
    await esperar(entre(0.5, 1.5) * PAUSA_S * 1000);
  }
}

/* -------------------------------------------------------------- oficina */

interface Operadora {
  id: string;
  sesion: string;
  socket?: Socket;
}

async function crearOperadora(): Promise<Operadora> {
  const id = randomUUID();
  const sesion = `token-carga-${randomUUID()}`;
  await q(`insert into users (id, email, name, password_hash, role, totp_enabled) values ($1, $2, 'Prueba Carga', 'x', 'administrador', true)`, [id, `carga-${id}@sogataxi.local`]);
  await q(`insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '12 hours')`, [randomUUID(), id, createHash('sha256').update(sesion).digest('hex')]);
  return { id, sesion };
}

/** El panel abierto: las consultas que repite solo y las que dispara cada cambio. */
async function vivirComoOperadora(o: Operadora, fin: number): Promise<void> {
  const socket = io(`${BASE}/rt`, { transports: ['websocket'], reconnection: true, extraHeaders: { cookie: `tax_session=${o.sesion}` } });
  o.socket = socket;
  socket.onAny(() => {
    cuenta.eventosOficina += 1;
  });
  const hoy = new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);
  const cada: [number, string, string][] = [
    [12, 'oficina: carreras', '/v1/admin/rides?limit=300'],
    [15, 'oficina: abiertas', '/v1/admin/rides?status=PENDING,NOTIFIED,ASSIGNED,DRIVER_ARRIVED,IN_PROGRESS,UNASSIGNED'],
    [15, 'oficina: conductores', '/v1/admin/drivers'],
    [5, 'oficina: colas', '/v1/admin/colas'],
    [30, 'oficina: mensajes', '/v1/admin/mensajes'],
    [30, 'oficina: vehículos', '/v1/admin/vehicles'],
    [60, 'oficina: informe', `/v1/reports/dashboard?desde=${hoy}&hasta=${hoy}`],
    [60, 'oficina: operadoras', `/v1/reports/operadoras?desde=${hoy}&hasta=${hoy}`],
  ];
  const relojes = cada.map(([s, que, ruta]) => setInterval(() => void (corriendo && pedir(que, ruta, { sesion: o.sesion })), s * 1000 * entre(0.9, 1.1)));
  while (corriendo && Date.now() < fin) {
    await esperar(entre(15_000, 45_000));
    if (!corriendo) break;
    const antes = Date.now();
    const r = await pedir('oficina: crear carrera', '/v1/admin/rides', {
      sesion: o.sesion,
      idem: randomUUID(),
      cuerpo: { customerPhone: `+57320${Math.floor(entre(1_000_000, 9_999_999))}`, customerName: 'Prueba Carga', pickup: { text: 'Prueba de carga', point: cerca(CENTRO, 1_500) }, vehicleType: 'sedan', passengers: 1 },
    });
    if (bien(r) && typeof r.cuerpo.id === 'string') creadaEn.set(r.cuerpo.id, antes);
  }
  relojes.forEach((r) => clearInterval(r));
}

/* ------------------------------------------------------------ vigilancia */

/**
 * Lo que hace la aplicación del conductor cuando se le pierde una respuesta:
 * vuelve a preguntar qué carrera tiene. Aquí se pregunta por toda la flota.
 */
async function ponerAlDia(flota: Taxi[]): Promise<void> {
  const vivas = await q<{ codigo: string; id: string; status: string; lat: number; lng: number }>(
    `select d.code codigo, r.id, r.status, r.pickup_lat lat, r.pickup_lng lng from rides r join drivers d on d.id = r.driver_id
      where r.status in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS') and r.updated_at < now() - interval '4 seconds' and d.es_prueba and d.code ~ '^9[0-9]{3}$'`,
  );
  const de = new Map(vivas.map((v) => [v.codigo, v]));
  for (const t of flota) {
    const v = de.get(t.codigo);
    if (!v || t.ocupado) continue;
    const etapa = v.status === 'ASSIGNED' ? 'yendo' : v.status === 'DRIVER_ARRIVED' ? 'llego' : 'abordo';
    if (t.carrera?.id === v.id && t.carrera.etapa === etapa) continue;
    t.carrera = { id: v.id, destino: { lat: v.lat, lng: v.lng }, etapa, hasta: Date.now() + entre(5_000, 20_000) };
  }
}

/* -------------------------------------------------------------- cortes */

const docker = (...a: string[]) => promisify(execFile)('docker', a, { timeout: 60_000 });
const REDIS_C = 'sogataxi-dev-redis-1';
const POSTGRES_C = 'sogataxi-dev-postgres-1';
const congelar = async (contenedor: string, s: number) => {
  await docker('pause', contenedor);
  try {
    await esperar(s * 1000);
  } finally {
    await docker('unpause', contenedor);
  }
};
const CORTES: [string, () => Promise<unknown>][] = [
  ['se cierran las conexiones con Postgres', () => q(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'tax-api'`)],
  ['se cierran las conexiones con Redis', () => docker('exec', REDIS_C, 'redis-cli', 'client', 'kill', 'type', 'normal')],
  ['Redis congelado 15 s', () => congelar(REDIS_C, 15)],
  ['Postgres congelado 8 s', () => congelar(POSTGRES_C, 8)],
  ['Redis se reinicia', () => docker('restart', REDIS_C)],
  // Como si volviera sin sus datos: se borran las colas, los trabajos periódicos y en qué cola está cada quien.
  [
    'Redis vuelve sin las colas',
    () =>
      docker('exec', REDIS_C, 'sh', '-c', `for p in 'tax:bull:*' 'tax:turnos*'; do redis-cli --scan --pattern "$p" | xargs -r redis-cli del; done >/dev/null; redis-cli client kill type normal`),
  ],
];

async function provocarCortes(fin: number): Promise<void> {
  for (let i = 0; Date.now() + CORTES_MIN * 60_000 < fin - 45_000; i += 1) {
    await esperar(CORTES_MIN * 60_000);
    const [que, hacer] = CORTES[i % CORTES.length]!;
    const antes = fallasPorCorte;
    enCorteHasta = Date.now() + 120_000;
    await hacer().catch((error: unknown) => problema(`no se pudo provocar el corte «${que}»: ${String(error).slice(0, 120)}`));
    enCorteHasta = Date.now() + 30_000;
    await esperar(30_000);
    console.log(`   ✂ ${que}: ${fallasPorCorte - antes} peticiones fallaron mientras duró`);
  }
}

async function vigilar(): Promise<void> {
  const vivas = `('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')`;
  const [r] = await q<{ dos_carreras: number; dos_ofertas: number; dos_aceptadas: number }>(`
    select
      (select count(*)::int from (select 1 from rides where driver_id is not null and status in ${vivas} group by driver_id having count(*) > 1) a) dos_carreras,
      (select count(*)::int from (select 1 from ride_offers where response = 'pending' and revoked_at is null and expires_at > now() and driver_id in (select driver_id from turnos) group by driver_id having count(*) > 1) b) dos_ofertas,
      (select count(*)::int from (select 1 from ride_offers o join rides r on r.id = o.ride_id where o.response = 'accepted' and r.status in ${vivas} and o.driver_id <> r.driver_id and o.responded_at > now() - interval '1 minute' and o.responded_at > r.assigned_at group by o.ride_id) c) dos_aceptadas`);
  if (r!.dos_carreras) problema('un taxi con dos carreras a la vez');
  if (r!.dos_ofertas) problema('un taxi enturnado con dos ofertas a la vez');
  if (r!.dos_aceptadas) problema('una carrera aceptada por dos conductores');
}

const promedio = (l: number[]) => (l.length ? Math.round(l.reduce((a, b) => a + b, 0) / l.length) : 0);

async function main(): Promise<void> {
  const flota: Taxi[] = Array.from({ length: TAXIS }, (_, i) => ({ codigo: String(9001 + i), placa: `CRG${String(i + 1).padStart(3, '0')}`, ip: ipDe(i), punto: cerca(CENTRO, 1_800), ocupado: false }));
  // Dos clientes por red, y las redes de los clientes aparte de las de los taxis.
  const clientes: Cliente[] = Array.from({ length: CLIENTES }, (_, n) => ({ n, ip: ipDe(10_000 + Math.floor(n / 2)), suyos: new Set() }));
  const operadoras: Operadora[] = [];
  const memoria: { rss: number; heap: number }[] = [];
  const [inicioBd] = await q<{ d: string; r: string }>(`select deadlocks::text d, xact_rollback::text r from pg_stat_database where datname = current_database()`);
  const desde = new Date();
  let vigia: NodeJS.Timeout | undefined;
  let minutero: NodeJS.Timeout | undefined;
  let alDia: NodeJS.Timeout | undefined;

  console.log(`\n${TAXIS} taxis · ${CLIENTES} clientes · ${OPERADORAS} operadoras · ${MINUTOS} minutos\n`);
  try {
    for (let i = 0; i < Math.max(1, OPERADORAS); i += 1) operadoras.push(await crearOperadora());
    await prepararFlota(flota);
    console.log('1. Entran los taxis y abren turno…');
    await porTandas(flota, 8, async (t) => {
      const r = await pedir('taxi: entrar', '/v1/auth/driver', { cuerpo: { code: t.codigo, pin: PIN, device: 'prueba de carga', install: `carga-${t.codigo}` }, ip: t.ip });
      t.token = r.cuerpo.token as string | undefined;
      if (!t.token) return;
      await pedir('taxi: cerrar turno', '/v1/driver/shift/close', { token: t.token, cuerpo: {}, ip: t.ip });
      await pedir('taxi: abrir turno', '/v1/driver/shift/open', { token: t.token, cuerpo: { plate: t.placa }, ip: t.ip });
      await conectarTaxi(t);
    });
    const dentro = flota.filter((t) => t.token);
    console.log(`   ${dentro.length} de ${TAXIS} en turno`);
    if (dentro.length < TAXIS * 0.95) throw new Error('No entró la flota: no tiene sentido seguir');
    // Cada taxi con su propio ritmo (24/12/2026): con `setInterval`, después de un corte
    // Node los despertaba a todos en el mismo instante y la demora medida era la fila de la prueba.
    const seguir = (t: (typeof dentro)[number]) => {
      if (!corriendo) return;
      void latido(t);
      t.reloj = setTimeout(() => seguir(t), POSICION_CADA_S * entre(850, 1_150));
    };
    for (const t of dentro) t.reloj = setTimeout(() => seguir(t), entre(0, POSICION_CADA_S * 1000));
    await esperar(5_000);
    // La tercera parte se enturna en su barrio; los demás reciben por cercanía.
    let enturnados = 0;
    await porTandas(dentro.filter((_, i) => i % 3 === 0), 10, async (t) => {
      if (bien(await pedir('taxi: enturnarse', '/v1/driver/turno/entrar', { token: t.token, cuerpo: {}, ip: t.ip }))) enturnados += 1;
    });
    console.log(`   ${enturnados} enturnados`);

    console.log('2. Se registran los clientes…');
    await porTandas(clientes, 10, async (c) => {
      const r = await pedir('cliente: registro', '/v1/cliente/registro', { cuerpo: { nombre: 'Prueba Carga', celular: `321${String(7_000_000 + c.n)}`, instalacion: randomUUID() }, ip: c.ip });
      c.token = r.cuerpo.token as string | undefined;
      if (c.token) await pedir('cliente: cuenta', '/v1/cliente/cuenta', { token: c.token, ip: c.ip });
    });
    const registrados = clientes.filter((c) => c.token);
    console.log(`   ${registrados.length} de ${CLIENTES} registrados\n`);

    console.log('3. Todos a la vez');
    console.log('   min · peticiones/s · p95 ms · fallas · carreras vivas · memoria MB (heap) · conexiones');
    const fin = Date.now() + MINUTOS * 60_000;
    vigia = setInterval(() => void vigilar().catch(() => undefined), 1_000);
    alDia = setInterval(() => void ponerAlDia(flota).catch(() => undefined), 5_000);
    const cortes = CORTES_MIN > 0 ? provocarCortes(fin) : Promise.resolve();
    let minuto = 0;
    let ultimo = Date.now();
    deEsteMinuto.ms = [];
    minutero = setInterval(() => {
      void (async () => {
        minuto += 1;
        const { ms, fallas } = deEsteMinuto;
        deEsteMinuto.ms = [];
        deEsteMinuto.fallas = 0;
        const segundos = (Date.now() - ultimo) / 1000;
        ultimo = Date.now();
        ms.sort((a, b) => a - b);
        const estado = await pedir('estado', '/status', { sesion: operadoras[0]!.sesion });
        const p = estado.cuerpo.process as { rssMb: number; heapMb: number } | undefined;
        if (p) memoria.push({ rss: p.rssMb, heap: p.heapMb });
        const [n] = await q<{ v: number; c: number }>(
          `select (select count(*)::int from rides where status in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')) v, (select count(*)::int from pg_stat_activity where application_name = 'tax-api') c`,
        ).catch(() => [{ v: -1, c: -1 }]);
        console.log(`   ${String(minuto).padStart(3)} · ${Math.round(ms.length / segundos)} · ${Math.round(ms[Math.floor(ms.length * 0.95)] ?? 0)} · ${fallas} · ${n!.v} · ${p ? `${p.rssMb} (${p.heapMb})` : 'sin respuesta'} · ${n!.c}`);
      })().catch(() => undefined);
    }, 60_000);
    await Promise.all([...registrados.map((c) => vivirComoCliente(c, fin)), ...operadoras.slice(0, OPERADORAS).map((o) => vivirComoOperadora(o, fin)), cortes, esperar(fin - Date.now())]);

    // Lo que quedó andando termina solo antes de revisar.
    const tope = Date.now() + 120_000;
    while (Date.now() < tope && flota.some((t) => t.carrera)) await esperar(2_000);
  } finally {
    corriendo = false;
    if (vigia) clearInterval(vigia);
    if (minutero) clearInterval(minutero);
    if (alDia) clearInterval(alDia);
    for (const t of flota) if (t.reloj) clearInterval(t.reloj);
    await esperar(3_000);

    console.log('\n4. Revisión y limpieza…');
    const [r] = await q<{ total: number; terminadas: number; canceladas: number; abiertas: number; repetidas: number; sin_conductor: number }>(
      `select count(*)::int total,
              count(*) filter (where status = 'COMPLETED')::int terminadas,
              count(*) filter (where status = 'CANCELLED')::int canceladas,
              count(*) filter (where status in ('PENDING','NOTIFIED','UNASSIGNED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS'))::int abiertas,
              count(*) filter (where status = 'COMPLETED' and driver_id is null)::int sin_conductor,
              0 repetidas
         from rides where created_at >= $1`,
      [desde],
    );
    if (r!.sin_conductor) problema(`${r!.sin_conductor} carreras terminadas sin conductor`);
    // Cada viaje de un cliente en la base tiene que ser uno que la aplicación le contó.
    const suyos = new Set(clientes.flatMap((c) => [...c.suyos]));
    const deLaApp = await q<{ id: string }>(`select id from rides where created_at >= $1 and cliente_app_id is not null`, [desde]);
    const deMas = deLaApp.filter((f) => !suyos.has(f.id)).length;
    if (deMas) problema(`${deMas} viajes de la aplicación que ningún cliente supo que pidió`);
    // Quien no tiene carrera viva no puede figurar en carrera.
    const [pegados] = await q<{ n: number }>(
      `select count(*)::int n from drivers d where es_prueba and code ~ '^9[0-9]{3}$' and status = 'ON_RIDE' and not exists (select 1 from rides r where r.driver_id = d.id and r.status in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS'))`,
    );
    if (pegados!.n) problema(`${pegados!.n} taxis quedaron «en carrera» sin carrera`);

    const abiertas = await q<{ id: string }>(`select id from rides where created_at >= $1 and status in ('PENDING','NOTIFIED','UNASSIGNED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')`, [desde]);
    const oficina = operadoras[0];
    if (oficina) await porTandas(abiertas, 4, async (a) => void (await pedir('limpieza', `/v1/admin/rides/${a.id}/cancel`, { sesion: oficina.sesion, cuerpo: { reason: 'Fin de la prueba de carga' } })));
    await porTandas(flota.filter((t) => t.token), 10, async (t) => {
      t.socket?.disconnect();
      const c = await pedir('taxi: cerrar turno', '/v1/driver/shift/close', { token: t.token, cuerpo: {}, ip: t.ip });
      if (!bien(c)) problema(`un turno no se pudo cerrar (${c.estado})`);
    });
    await porTandas(clientes.filter((c) => c.token), 10, async (c) => {
      const b = await pedir('cliente: borrar cuenta', '/v1/cliente/cuenta', { token: c.token, metodo: 'DELETE', ip: c.ip });
      if (!bien(b)) problema(`una cuenta no se pudo borrar (${b.estado})`);
    });
    if (oficina) {
      const v = await pedir('bitácora', '/v1/audit/verify', { sesion: oficina.sesion });
      if (v.cuerpo.ok !== true) problema('la bitácora no quedó íntegra');
    }
    const [finBd] = await q<{ d: string }>(`select deadlocks::text d from pg_stat_database where datname = current_database()`);
    const interbloqueos = Number(finBd!.d) - Number(inicioBd!.d);
    if (interbloqueos) problema(`${interbloqueos} interbloqueos en la base`);
    await q(`update drivers set active = false, suspendido_hasta = null, motivo_suspension = null where es_prueba and code ~ '^9[0-9]{3}$'`);
    await q(`delete from turnos where driver_id in (select id from drivers where es_prueba and code ~ '^9[0-9]{3}$')`);
    for (const o of operadoras) {
      o.socket?.disconnect();
      await q('delete from sessions where user_id = $1', [o.id]);
      await q('delete from users where id = $1', [o.id]).catch(() => undefined);
    }

    console.log(`\n──────── Resultado ────────`);
    for (const [que, m] of [...medidas].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`${que.padEnd(24)} ${m.resumen()}`);
    console.log(`\nCarreras en la base: ${r!.total} · terminadas ${r!.terminadas} · canceladas ${r!.canceladas} · abiertas al cortar ${r!.abiertas}`);
    console.log(`Clientes: ${cuenta.pedidos} pedidos · ${cuenta.dobles} con doble toque · ${cuenta.canceladosPorCliente} cancelados · ${cuenta.sinTaxi} sin taxi · ${cuenta.llenos} veces «lleno, intente en un momento»`);
    console.log(`Taxis: ${cuenta.ofertas} ofertas · ${cuenta.aceptadas} aceptadas · ${cuenta.ganoOtro} ya no estaban · ${cuenta.terminados} finalizadas · ${cuenta.reconexiones} reconexiones`);
    console.log(`Oficina: ${cuenta.eventosOficina} avisos en vivo`);
    hastaOferta.sort((a, b) => a - b);
    const p95Oferta = hastaOferta[Math.floor(hastaOferta.length * 0.95)] ?? 0;
    console.log(`De pedir a la primera oferta: p50 ${hastaOferta[Math.floor(hastaOferta.length / 2)] ?? 0} ms · p95 ${p95Oferta} ms`);
    if (memoria.length >= 6) {
      const tercio = Math.floor(memoria.length / 3);
      const a = memoria.slice(0, tercio);
      const b = memoria.slice(-tercio);
      console.log(`Memoria: primer tercio ${promedio(a.map((m) => m.rss))} MB (heap ${promedio(a.map((m) => m.heap))}) · último tercio ${promedio(b.map((m) => m.rss))} MB (heap ${promedio(b.map((m) => m.heap))})`);
    }
    if (ejemplosDeFalla.size) {
      console.log('\nFallas (sin respuesta o 5xx):');
      for (const [f, n] of [...ejemplosDeFalla].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`   ${n} × ${f}`);
    }
    const total = [...medidas.values()].reduce((s, m) => s + m.ms.length, 0);
    const fallas = [...ejemplosDeFalla.values()].reduce((s, n) => s + n, 0);
    console.log(`\nPeticiones: ${total} · fallas: ${fallas} (${((100 * fallas) / Math.max(1, total)).toFixed(3)} %)${CORTES_MIN ? ` · más ${fallasPorCorte} durante los cortes provocados` : ''}`);
    // Sin carreras terminadas no se probó nada: eso no es «aguanta».
    if (cuenta.terminados === 0) problema('no se terminó ninguna carrera');
    if (fallas / Math.max(1, total) > 0.001) problema('falló más de una petición de cada mil');
    if ((medidas.get('taxi: posición')?.percentil(95) ?? 0) > 500) problema('el p95 de posición pasa de 500 ms');
    if (p95Oferta > 5_000) problema('el p95 hasta la primera oferta pasa de 5 s');
    console.log(problemas.size === 0 ? '\nAGUANTA: ninguna regla rota.\n' : `\nNO PASA:\n${[...problemas].map(([p, n]) => `   ${p} (${n})`).join('\n')}\n`);
    if (problemas.size) process.exitCode = 1;
    await db.end();
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error: unknown) => {
    console.error('\nLa prueba se cortó:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
