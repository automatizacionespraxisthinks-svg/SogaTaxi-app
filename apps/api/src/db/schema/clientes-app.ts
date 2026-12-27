import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * Los celulares con la aplicación del cliente (15/12/2026).
 *
 * Una fila por registro: el nombre y el celular que escribió, sin comprobar.
 * No apunta a `customers` a propósito: el celular es lo que la persona dice,
 * no una prueba de que sea suyo, y sus viajes se leen por este id
 * (`rides.cliente_app_id`), nunca por el número.
 */
export const clientesApp = pgTable(
  'clientes_app',
  {
    id: uuid('id').primaryKey(),
    /** SHA-256 del token: la base no guarda con qué entrar. */
    tokenHash: text('token_hash').notNull(),
    nombre: text('nombre').notNull(),
    /** E.164. */
    celular: text('celular').notNull(),
    instalacion: uuid('instalacion').notNull(),
    /** Suscripción de avisos del navegador, en JSON. */
    pushSubscription: text('push_subscription'),
    /** La oficina lo bloqueó por pedidos falsos. */
    bloqueadoEn: timestamp('bloqueado_en', { withTimezone: true }),
    cerradoEn: timestamp('cerrado_en', { withTimezone: true }),
    /** La última vez que abrió la aplicación, al día (24/12/2026). */
    vistoEn: timestamp('visto_en', { withTimezone: true }),
    creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('clientes_app_token_key').on(table.tokenHash),
    index('clientes_app_celular_idx').on(table.celular),
    index('clientes_app_instalacion_idx').on(table.instalacion),
  ],
);

/**
 * Las cancelaciones que se le cuentan a cada celular con la aplicación
 * (27/12/2026). Van aparte de `rides` y de `clientes_app` porque la cuenta no
 * puede empezar de cero al cerrar sesión, registrarse otra vez o borrar la
 * cuenta. Sin datos de la persona: el teléfono es su instalación, y el número
 * va cifrado. `RetentionService` las borra a los dos días.
 */
export const cancelacionesApp = pgTable(
  'cancelaciones_app',
  {
    id: uuid('id').primaryKey(),
    instalacion: uuid('instalacion').notNull(),
    /** Resumen con clave del celular que escribió: sirve para comparar, no para leerlo. */
    huella: text('huella').notNull(),
    /** Cuándo se pidió: los taxis de un mismo pedido nacen a la vez y cuentan como uno. */
    pedidoEn: timestamp('pedido_en', { withTimezone: true }).notNull(),
    creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
    /** Ya le costó una suspensión, y hasta cuándo. Nulo: todavía cuenta para la siguiente. */
    suspendidoHasta: timestamp('suspendido_hasta', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('cancelaciones_app_pedido_key').on(table.instalacion, table.pedidoEn),
    index('cancelaciones_app_huella_idx').on(table.huella),
  ],
);
