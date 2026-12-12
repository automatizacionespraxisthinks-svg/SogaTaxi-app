import type { EventoDeCola } from '@tax/shared';
import { boolean, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { drivers } from './fleet';
import { rides } from './rides';

/**
 * Quién está enturnado y dónde (etapa 2, 11/12/2026).
 *
 * Una fila por conductor: un taxi está en una sola cola. El puesto no se
 * guarda: es el orden por `desde` dentro de la cola, así que nadie se cuela
 * por un número mal puesto y quien se enturna de nuevo queda de último.
 */
export const turnos = pgTable(
  'turnos',
  {
    driverId: uuid('driver_id')
      .primaryKey()
      .references(() => drivers.id, { onDelete: 'cascade' }),
    /** La cola: un barrio, un pueblo o un paradero (`Colas`). */
    colaId: text('cola_id').notNull(),
    desde: timestamp('desde', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Salió del barrio o perdió la señal: desde cuándo. Conserva el puesto
     * los minutos de espera; mientras tanto no se le llama ni se le sanciona.
     */
    fueraDesde: timestamp('fuera_desde', { withTimezone: true }),
    motivoFuera: text('motivo_fuera').$type<'fuera_del_barrio' | 'sin_senal'>(),
    /** Ya se le avisó que está por perder el puesto. */
    avisadoFuera: boolean('avisado_fuera').notNull().default(false),
    /**
     * Tomó esta carrera estando enturnado. Ya no está en la cola, pero se le
     * guarda el puesto: si se la cancelan antes de recoger, lo recupera.
     */
    rideId: uuid('ride_id').references(() => rides.id, { onDelete: 'cascade' }),
    /** Ya se le avisó que quedó de segundo. */
    avisadoPuesto2: boolean('avisado_puesto_2').notNull().default(false),
  },
  (table) => [index('turnos_cola_idx').on(table.colaId, table.desde)],
);

/** Lo que pasó en cada cola: quién entró, quién salió y por qué. */
export const turnosEventos = pgTable(
  'turnos_eventos',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id, { onDelete: 'cascade' }),
    colaId: text('cola_id').notNull(),
    tipo: text('tipo').$type<EventoDeCola['tipo']>().notNull(),
    detalle: text('detalle'),
    rideId: uuid('ride_id'),
    /** Quién lo hizo, cuando fue la oficina. */
    actor: text('actor'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('turnos_eventos_cola_idx').on(table.colaId, table.at), index('turnos_eventos_conductor_idx').on(table.driverId, table.at)],
);
