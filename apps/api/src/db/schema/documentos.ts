import { sql } from 'drizzle-orm';
import { boolean, check, date, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { drivers, vehicles } from './fleet';
import { users } from './identity';

/**
 * Los documentos que la empresa exige (29/11/2026).
 *
 * Hasta aquí el sistema conocía tres vencimientos, cada uno en su columna:
 * la licencia del conductor y el SOAT y la técnico-mecánica del carro. Un
 * taxi vence en más cosas —tarjeta de operación, pólizas— y la empresa puede
 * pedir otras mañana, así que la lista pasa a ser una tabla que la oficina
 * administra en «Qué se exige».
 *
 * Los tres de siempre siguen en sus columnas (`license_expires_on`,
 * `soat_expires_on`, `rto_expires_on`): las leen la carga desde Autocab, el
 * listado maestro y los reportes, y moverlas no arreglaba nada. Aquí tienen
 * su fila con `fijo = true` para que la lista sea una sola, y su fecha se
 * lee de la columna. Los demás guardan la fecha en `documentos`.
 */
export const tiposDeDocumento = pgTable(
  'document_types',
  {
    id: uuid('id').primaryKey(),
    /** `licencia`, `soat`, `tecnomecanica`, `tarjeta_operacion`… No cambia. */
    clave: text('clave').notNull(),
    nombre: text('nombre').notNull(),
    /** De quién es: del conductor o del vehículo. */
    entidad: text('entidad').$type<'conductor' | 'vehiculo'>().notNull(),
    /** Entra al calendario de recordatorios. */
    avisa: boolean('avisa').notNull().default(true),
    /** Vencido, impide abrir turno (si el bloqueo general está activado). */
    bloquea: boolean('bloquea').notNull().default(false),
    /** Los tres de siempre: no se borran ni se les quita el aviso. */
    fijo: boolean('fijo').notNull().default(false),
    activo: boolean('activo').notNull().default(true),
    orden: integer('orden').notNull().default(100),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('document_types_clave_key').on(table.clave),
    check('document_types_entidad_check', sql`${table.entidad} in ('conductor', 'vehiculo')`),
  ],
);

/**
 * El documento de un conductor o de un vehículo: su número y cuándo vence.
 * Una fila por (tipo, dueño). Los tres fijos no tienen fila aquí.
 *
 * Una fecha vacía no bloquea ni avisa: es un dato por completar.
 */
export const documentos = pgTable(
  'documents',
  {
    id: uuid('id').primaryKey(),
    tipoId: uuid('type_id')
      .notNull()
      .references(() => tiposDeDocumento.id),
    driverId: uuid('driver_id').references(() => drivers.id),
    vehicleId: uuid('vehicle_id').references(() => vehicles.id),
    /** Opcional: el número de la póliza o de la tarjeta. */
    numero: text('numero'),
    /** `AAAA-MM-DD`. */
    venceEl: date('vence_el', { mode: 'string' }),
    updatedBy: uuid('updated_by').references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('documents_driver_key').on(table.tipoId, table.driverId).where(sql`${table.driverId} is not null`),
    uniqueIndex('documents_vehicle_key').on(table.tipoId, table.vehicleId).where(sql`${table.vehicleId} is not null`),
    index('documents_vence_idx').on(table.venceEl),
    /*
     * Por dueño (auditoría del 12/12/2026): el despacho mira los papeles de
     * cada candidato y la lista de conductores los de todos. Los índices
     * únicos empiezan por el tipo y no sirven para buscar por conductor o
     * por carro: sin estos, cada búsqueda leía la tabla entera.
     */
    index('documents_driver_idx').on(table.driverId).where(sql`${table.driverId} is not null`),
    index('documents_vehicle_idx').on(table.vehicleId).where(sql`${table.vehicleId} is not null`),
    check('documents_un_dueno_check', sql`(${table.driverId} is null) <> (${table.vehicleId} is null)`),
  ],
);

/**
 * Habilitar a un conductor o a un vehículo aunque tenga un documento vencido
 * (29/11/2026): el caso especial —ya renovó y trae el papel el lunes—.
 *
 * Tiene fecha de fin y motivo, y queda quién la autorizó. Al cumplirse deja
 * de valer sola: no hay nada que apagar. Retirarla antes de tiempo pone
 * `revoked_at`.
 */
export const excepcionesDeDocumentos = pgTable(
  'document_exceptions',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id').references(() => drivers.id),
    vehicleId: uuid('vehicle_id').references(() => vehicles.id),
    motivo: text('motivo').notNull(),
    hasta: timestamp('hasta', { withTimezone: true }).notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdByName: text('created_by_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByName: text('revoked_by_name'),
  },
  (table) => [
    index('document_exceptions_driver_idx').on(table.driverId, table.hasta),
    index('document_exceptions_vehicle_idx').on(table.vehicleId, table.hasta),
    check('document_exceptions_un_dueno_check', sql`(${table.driverId} is null) <> (${table.vehicleId} is null)`),
  ],
);

/**
 * Cada recordatorio que se le mostró a un conductor, y si lo cerró.
 *
 * Una fila por conductor, documento, fecha de vencimiento y plazo («faltando
 * 15 días»): así el mismo aviso no se repite cada vez que abre la
 * aplicación, y la oficina ve a quién ya le llegó y quién lo leyó. Si la
 * fecha del documento cambia, es otro vencimiento y se avisa de nuevo.
 */
export const recordatoriosDeDocumentos = pgTable(
  'document_reminders',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    /** La clave del tipo de documento. */
    clave: text('clave').notNull(),
    /** El carro del documento; nulo si es del conductor. */
    vehicleId: uuid('vehicle_id').references(() => vehicles.id),
    venceEl: date('vence_el', { mode: 'string' }).notNull(),
    /** El plazo que lo disparó, en días; 0 es «ya vencido». */
    plazo: integer('plazo').notNull(),
    shownAt: timestamp('shown_at', { withTimezone: true }).notNull().defaultNow(),
    /** Cuándo lo cerró con la X: es el «visto». */
    seenAt: timestamp('seen_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('document_reminders_key').on(
      table.driverId,
      table.clave,
      sql`coalesce(${table.vehicleId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      table.venceEl,
      table.plazo,
    ),
    index('document_reminders_driver_idx').on(table.driverId, table.shownAt),
  ],
);

/** Un cambio de una carga desde Excel: qué fecha había y cuál quedó. */
export interface CambioDeCarga {
  /** El id del conductor o del vehículo. */
  de: string;
  /** Para leerlo sin buscar: el código del conductor o la placa. */
  quien: string;
  clave: string;
  antes: string | null;
  despues: string;
}

/**
 * Una carga de fechas desde Excel (29/11/2026), con lo que cambió. Se guarda
 * entera para poder deshacerla: una carga masiva con el archivo equivocado es
 * muy difícil de corregir a mano. Deshacer devuelve cada fecha a lo que
 * tenía, salvo las que alguien haya vuelto a cambiar después.
 */
export const cargasDeDocumentos = pgTable(
  'document_import_batches',
  {
    id: uuid('id').primaryKey(),
    entidad: text('entidad').$type<'conductor' | 'vehiculo'>().notNull(),
    cambios: jsonb('cambios').$type<CambioDeCarga[]>().notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdByName: text('created_by_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneByName: text('undone_by_name'),
  },
  (table) => [index('document_import_batches_created_idx').on(table.createdAt)],
);
