import { Inject, Injectable } from '@nestjs/common';
import { gt, sql } from 'drizzle-orm';
import { DB, type Database } from '../../db/db.module';
import { auditLog } from '../../db/schema';
import { createHmac } from 'node:crypto';
import { safeEqual, sha256Hex } from '../../common/crypto';
import { loadEnv } from '../../config/env';

export interface AuditEntryInput {
  actorId?: string;
  actorName: string;
  role: string;
  action: string;
  entity: string;
  entityId?: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  ip?: string;
}

/** Hash de la primera fila: la cadena tiene que empezar en algo conocido. */
const GENESIS = '0'.repeat(64);

/**
 * El orden en que `jsonb` guarda las claves de un objeto: las más cortas
 * primero y, a igual largo, por bytes.
 *
 * El hash se calculaba con el orden en que el código armó el objeto, y la
 * base lo devuelve en este otro. Al verificar, cualquier fila cuyo `before`
 * o `after` no viniera ya en este orden salía «rota» sin que nadie la
 * hubiera tocado: la primera fue un «Aceptó la carrera» del 21/10/2026.
 * Desde el 17/11/2026 el hash se calcula con este orden.
 */
export function ordenJsonb(valor: unknown): unknown {
  if (Array.isArray(valor)) return valor.map(ordenJsonb);
  if (valor && typeof valor === 'object' && !(valor instanceof Date)) {
    const claves = Object.keys(valor).sort((a, b) => {
      const largo = Buffer.byteLength(a) - Buffer.byteLength(b);
      return largo !== 0 ? largo : Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
    return Object.fromEntries(claves.map((clave) => [clave, ordenJsonb((valor as Record<string, unknown>)[clave])]));
  }
  return valor;
}

export interface Sellable {
  prevHash: string;
  actorName: string;
  role: string;
  action: string;
  entity: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  at: Date;
}

export function sello(fila: Sellable): string {
  return sha256Hex(
    JSON.stringify({
      prevHash: fila.prevHash,
      actorName: fila.actorName,
      role: fila.role,
      action: fila.action,
      entity: fila.entity,
      entityId: fila.entityId ?? null,
      before: fila.before ?? null,
      after: fila.after ?? null,
      at: fila.at.toISOString(),
    }),
  );
}

/**
 * El sello desde el 24/12/2026: con una clave que no está en la base, y con
 * quién lo hizo y desde dónde. El de antes era un resumen sin clave: quien
 * pudiera escribir en la base podía rehacer toda la cadena, y cambiar el
 * autor o la IP no se notaba. El «2.» dice qué sello es.
 */
export function selloConClave(fila: Sellable & { actorId: string | null; ip: string | null }, claveHex: string): string {
  const clave = createHmac('sha256', Buffer.from(claveHex, 'hex')).update('bitacora').digest();
  const texto = JSON.stringify([sello(fila), fila.actorId, fila.ip]);
  return `2.${createHmac('sha256', clave).update(texto).digest('hex')}`;
}

/**
 * Cuánto después del primer sello con clave es normal todavía uno sin clave:
 * lo que dura un despliegue, con la versión de antes terminando su trabajo.
 * Pasado eso, la verificación lo cuenta aparte.
 */
const RELEVO_DE_SELLOS_MS = 60 * 60_000;

/**
 * Desde esta fecha toda fila lleva sello con clave, haya o no otras con clave
 * antes. Sin una fecha fija, quien rehiciera la bitácora entera con sellos de
 * los viejos la dejaba «completa».
 */
const TODAS_CON_CLAVE_DESDE = Date.UTC(2027, 1, 1);

export interface RevisionDeLaBitacora {
  ok: boolean;
  revisadas?: number;
  brokenAtSeq?: number;
  /**
   * Filas sin clave después del relevo. No es lo mismo que una alterada: si se
   * volvió un rato a la versión anterior, son de esas horas. Si no, las
   * escribió alguien directo en la base.
   */
  sinClave?: { cuantas: number; desdeSeq: number; hastaSeq: number };
}

/**
 * Si el hash guardado corresponde a la fila: con el orden de `jsonb` (filas
 * desde el 17/11/2026) o, para las de antes, con el orden en que se armó.
 */
export function selloValido(fila: Sellable, hash: string): boolean {
  const ordenada = { ...fila, before: ordenJsonb(fila.before ?? null), after: ordenJsonb(fila.after ?? null) };
  if (sello(ordenada) === hash) return true;
  const busqueda = buscarSelloAntiguo(ordenada, hash);
  let paso = busqueda.next();
  while (!paso.done) paso = busqueda.next();
  return paso.value;
}

/** Cada cuántas combinaciones probadas se le cede el turno al resto de la API. */
const COMBINACIONES_POR_TURNO = 1000;

/**
 * Lo mismo que `selloValido`, pero cediendo el turno mientras prueba órdenes
 * de claves (03/12/2026): una fila vieja puede pedir hasta 200 000 sellos, y
 * hechos de corrido frenaban el despacho mientras se verificaba la bitácora.
 * `permuto` dice si hizo falta buscar el orden, para ceder también después.
 */
export async function selloValidoCediendo(fila: Sellable, hash: string): Promise<{ valido: boolean; permuto: boolean }> {
  const ordenada = { ...fila, before: ordenJsonb(fila.before ?? null), after: ordenJsonb(fila.after ?? null) };
  if (sello(ordenada) === hash) return { valido: true, permuto: false };
  const busqueda = buscarSelloAntiguo(ordenada, hash);
  let paso = busqueda.next();
  while (!paso.done) {
    await cederTurno();
    paso = busqueda.next();
  }
  return { valido: paso.value, permuto: true };
}

function cederTurno(): Promise<void> {
  return new Promise<void>((listo) => setImmediate(listo));
}

/** La «forma» de un objeto: sus claves, sin importar el orden. */
const formaDe = (objeto: object) => Object.keys(objeto).sort().join('\u0000');

/** Las formas distintas de objeto que aparecen en un valor, con sus claves. */
function formas(valor: unknown, encontradas = new Map<string, string[]>()): Map<string, string[]> {
  if (Array.isArray(valor)) {
    for (const v of valor) formas(v, encontradas);
  } else if (valor && typeof valor === 'object') {
    encontradas.set(formaDe(valor), Object.keys(valor));
    for (const v of Object.values(valor)) formas(v, encontradas);
  }
  return encontradas;
}

function permutaciones<T>(lista: T[]): T[][] {
  if (lista.length <= 1) return [lista];
  return lista.flatMap((x, i) => permutaciones([...lista.slice(0, i), ...lista.slice(i + 1)]).map((resto) => [x, ...resto]));
}

/** El valor con las claves de cada forma en el orden que dice `orden`. */
function reordenar(valor: unknown, orden: Map<string, string[]>): unknown {
  if (Array.isArray(valor)) return valor.map((v) => reordenar(v, orden));
  if (valor && typeof valor === 'object') {
    const claves = orden.get(formaDe(valor)) ?? Object.keys(valor);
    return Object.fromEntries(claves.map((c) => [c, reordenar((valor as Record<string, unknown>)[c], orden)]));
  }
  return valor;
}

/** Cuántas combinaciones se prueban como mucho por fila antes de darla por rota. */
const MAX_COMBINACIONES = 200_000;

/**
 * Una fila de antes del arreglo: se busca el orden de claves con que se
 * selló. No se vuelve a sellar nada; si ningún orden da el hash guardado, la
 * fila de verdad fue alterada.
 *
 * Se prueba un orden por FORMA de objeto, el mismo para todos los objetos
 * con las mismas claves: el código arma siempre igual los objetos de una
 * misma forma (las tres oleadas de una zona, «nuevos / sinCambios /
 * actualizados» del listado). Probar cada objeto por separado multiplicaba
 * las combinaciones hasta los millones.
 */
function* buscarSelloAntiguo(fila: Sellable, hash: string): Generator<void, boolean> {
  const todas = [...formas(fila.after, formas(fila.before)).entries()];
  // El total se cuenta ANTES de generar nada (03/12/2026): un objeto de once
  // claves son casi 40 millones de órdenes, y generarlos para luego ver que
  // pasaban del tope dejaba la API sin memoria.
  let total = 1;
  for (const [, claves] of todas) {
    for (let k = 2; k <= claves.length; k++) {
      total *= k;
      if (total > MAX_COMBINACIONES) return false;
    }
  }
  const grupos = todas.map(([forma, claves]) => ({ forma, ordenes: permutaciones(claves) }));

  const indices = grupos.map(() => 0);
  for (let n = 0; n < total; n++) {
    const orden = new Map(grupos.map((g, i) => [g.forma, g.ordenes[indices[i]!]!]));
    if (sello({ ...fila, before: reordenar(fila.before, orden), after: reordenar(fila.after, orden) }) === hash) return true;
    // Una pausa cada tanto: quien recorre la búsqueda decide si cede el turno.
    if (n % COMBINACIONES_POR_TURNO === COMBINACIONES_POR_TURNO - 1) yield;
    for (let i = 0; i < indices.length; i++) {
      indices[i]! += 1;
      if (indices[i]! < grupos[i]!.ordenes.length) break;
      indices[i] = 0;
    }
  }
  return false;
}

/**
 * Bitácora de auditoría (§5, §6).
 *
 * Solo inserción y con hash encadenado: cada fila incluye el hash de la
 * anterior, así que borrar o editar una rompe la verificación.
 *
 * El encadenado obliga a serializar las escrituras: dos inserciones a la vez
 * leerían el mismo «último hash» y producirían una bifurcación. Se resuelve
 * con un lock de asesoramiento de PostgreSQL dentro de la transacción, que se
 * libera solo al terminar y no deja bloqueos huérfanos si el proceso muere.
 */
@Injectable()
export class AuditService {
  /** Identificador arbitrario pero fijo del lock de la cadena. */
  private static readonly LOCK_KEY = 4713_0001;

  private readonly clave = loadEnv().ENCRYPTION_KEY;

  constructor(@Inject(DB) private readonly db: Database) {}

  async record(entry: AuditEntryInput, tx?: Database): Promise<void> {
    const run = async (database: Database) => {
      // Una IPv6 se sella escrita como la base la devuelve: si no, la misma
      // dirección escrita de otra forma parecería una fila alterada. Antes del
      // cerrojo: con él puesto espera toda la API.
      const ip = entry.ip?.includes(':')
        ? ((await database.execute<{ ip: string }>(sql`select host(${entry.ip}::inet) as ip`)).rows[0]?.ip ?? entry.ip)
        : (entry.ip ?? null);

      /*
       * El cerrojo y el último sello, en un solo viaje a la base (31/12/2026):
       * cada viaje con el cerrojo puesto lo pagan todos los que esperan. Son
       * dos instrucciones y no una: la segunda tiene que ver lo que guardó
       * quien lo tenía antes. Sin parámetros, que es como se pueden mandar juntas.
       */
      const respuesta = (await database.execute(
        sql.raw(`select pg_advisory_xact_lock(${AuditService.LOCK_KEY}); select hash from audit_log order by seq desc limit 1`),
      )) as unknown as { rows: { hash: string }[] }[];
      const prevHash = respuesta[1]?.rows[0]?.hash ?? GENESIS;
      const at = new Date();

      const hash = selloConClave({
        actorId: entry.actorId ?? null,
        ip,
        prevHash,
        actorName: entry.actorName,
        role: entry.role,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId ?? null,
        // En el orden en que `jsonb` las va a guardar: así la verificación,
        // que lee lo guardado, calcula el mismo hash.
        before: ordenJsonb(entry.before ?? null),
        after: ordenJsonb(entry.after ?? null),
        at,
      }, this.clave);

      await database.insert(auditLog).values({
        actorId: entry.actorId,
        actorName: entry.actorName,
        role: entry.role,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        before: entry.before ?? null,
        after: entry.after ?? null,
        ip: entry.ip,
        at,
        prevHash,
        hash,
      });
    };

    // Si ya hay una transacción en curso, se escribe dentro: la auditoría de
    // un cambio no puede sobrevivir a un rollback de ese cambio.
    if (tx) {
      await run(tx);
      return;
    }
    await this.db.transaction(async (inner) => run(inner as unknown as Database));
  }

  /**
   * Recorre la cadena y devuelve la primera fila que no cuadra.
   * Lo usa el administrador para demostrar que la bitácora no se ha tocado.
   */
  async verifyChain(): Promise<RevisionDeLaBitacora> {
    /*
     * Toda la cadena, por tandas (03/12/2026). Antes se leían solo las
     * primeras 5000 filas y se respondía «ok»: lo reciente, que es lo que
     * importa, nunca se revisaba. Entre tanda y tanda se le cede el turno al
     * resto de la API, para no frenar el despacho mientras se verifica.
     */
    const TANDA = 2000;
    const FILAS_POR_TURNO = 100;
    let expectedPrev = GENESIS;
    let ultimo = 0;
    let revisadas = 0;
    // Hasta cuándo vale un sello sin clave. Se acorta con la primera fila con clave.
    let relevoHasta = TODAS_CON_CLAVE_DESDE;
    let relevoCumplido = false;
    let sinClave: RevisionDeLaBitacora['sinClave'];
    for (;;) {
      const rows = await this.db
        .select()
        .from(auditLog)
        .where(gt(auditLog.seq, ultimo))
        .orderBy(auditLog.seq)
        .limit(TANDA);
      if (rows.length === 0) return { ok: true, revisadas, ...(sinClave ? { sinClave } : {}) };

      for (const row of rows) {
        if (row.prevHash !== expectedPrev) return { ok: false, brokenAtSeq: row.seq };

        const fila: Sellable = {
          prevHash: row.prevHash,
          actorName: row.actorName,
          role: row.role,
          action: row.action,
          entity: row.entity,
          entityId: row.entityId ?? null,
          before: row.before ?? null,
          after: row.after ?? null,
          at: row.at,
        };

        let valido: boolean;
        let permuto = false;
        if (row.hash.startsWith('2.')) {
          relevoHasta = Math.min(relevoHasta, row.at.getTime() + RELEVO_DE_SELLOS_MS);
          // Por el orden de las filas y no solo por su fecha: la fecha de una
          // fila sin clave la pone quien la escribe.
          relevoCumplido ||= row.at.getTime() > relevoHasta;
          const ordenada = { ...fila, before: ordenJsonb(fila.before), after: ordenJsonb(fila.after), actorId: row.actorId, ip: row.ip };
          valido = safeEqual(selloConClave(ordenada, this.clave), row.hash);
        } else {
          ({ valido, permuto } = await selloValidoCediendo(fila, row.hash));
          if (relevoCumplido || row.at.getTime() > relevoHasta) {
            sinClave = { cuantas: (sinClave?.cuantas ?? 0) + 1, desdeSeq: sinClave?.desdeSeq ?? row.seq, hastaSeq: row.seq };
          }
        }
        if (!valido) return { ok: false, brokenAtSeq: row.seq };
        expectedPrev = row.hash;
        ultimo = row.seq;
        revisadas++;
        // También dentro de la tanda (03/12/2026): dos mil sellos seguidos, o
        // una fila vieja que pidió buscar el orden, frenaban igual el despacho.
        if (permuto || revisadas % FILAS_POR_TURNO === 0) await cederTurno();
      }
      await cederTurno();
    }
  }
}
