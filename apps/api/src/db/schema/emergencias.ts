import { doublePrecision, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { drivers, vehicles } from './fleet';
import { rides } from './rides';
import { users } from './identity';

/**
 * La campana de emergencia (etapa 4, 11/12/2026).
 *
 * El conductor la deja oprimida un segundo y la oficina recibe la alerta. Una
 * fila por alerta; queda abierta hasta que la oficina la cierra diciendo qué
 * pasó. Mientras esté abierta, el conductor no recibe servicios, no pierde su
 * puesto y no se le sanciona.
 */
export const emergencias = pgTable(
  'emergencias',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id, { onDelete: 'cascade' }),
    /** El carro que llevaba: el turno puede cambiar después. */
    vehicleId: uuid('vehicle_id').references(() => vehicles.id, { onDelete: 'set null' }),
    /** La carrera que llevaba, si llevaba. */
    rideId: uuid('ride_id').references(() => rides.id, { onDelete: 'set null' }),
    /** Dónde estaba al oprimirla (lo último que se supo, si el teléfono no mandó punto). */
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    /**
     * La marca que pone el teléfono: sin señal reintenta, y el reintento no
     * debe abrir otra alerta.
     */
    claveDelTelefono: text('clave_del_telefono'),
    /** Cuándo la oprimió, según el teléfono: sin señal llega más tarde. */
    oprimidaAt: timestamp('oprimida_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    atendidaPorId: uuid('atendida_por_id').references(() => users.id, { onDelete: 'set null' }),
    atendidaPor: text('atendida_por'),
    atendidaAt: timestamp('atendida_at', { withTimezone: true }),
    cerradaPorId: uuid('cerrada_por_id').references(() => users.id, { onDelete: 'set null' }),
    cerradaPor: text('cerrada_por'),
    cerradaAt: timestamp('cerrada_at', { withTimezone: true }),
    resultado: text('resultado').$type<'real' | 'sin_querer'>(),
    nota: text('nota'),
  },
  (table) => [
    // Un conductor tiene, como mucho, una emergencia abierta.
    uniqueIndex('emergencias_abierta_uq').on(table.driverId).where(sql`${table.cerradaAt} is null`),
    index('emergencias_fecha_idx').on(table.createdAt),
  ],
);
