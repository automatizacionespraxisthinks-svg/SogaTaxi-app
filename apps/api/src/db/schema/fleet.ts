import type { Capacidad } from '@tax/shared';
import { relations, sql } from 'drizzle-orm';
import {
  customType,
  boolean,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { driverStatus, vehicleType } from './enums';

/** Conductores. Datos personales de acceso restringido (§6). */
export const drivers = pgTable(
  'drivers',
  {
    id: uuid('id').primaryKey(),
    /** Código interno que el conductor usa para entrar; se enumera, así que
        va acompañado siempre del PIN (§8.1). */
    code: text('code').notNull(),
    name: text('name').notNull(),
    /** Documento cifrado a nivel de aplicación: el disco del VPS no se
        puede cifrar en Hetzner Cloud (§8.2). */
    documentEncrypted: text('document_encrypted'),
    /**
     * HMAC del documento, para reconocer a la misma persona sin descifrar
     * nada: el cifrado da otro texto cada vez, así que no sirve para buscar.
     * Con él la carga del listado maestro actualiza en vez de duplicar.
     */
    documentHash: text('document_hash'),
    /** Puede faltar: hay conductores vinculados sin celular conocido, y para
        entrar a la PWA no hace falta. */
    phone: text('phone'),
    /** Vencimiento de la licencia de conducción, del listado maestro. */
    licenseExpiresOn: date('license_expires_on', { mode: 'string' }),
    /** Restricción de la licencia («Conducir con lentes»); nula si no tiene. */
    licenseRestriction: text('license_restriction'),
    /**
     * La ficha completa del conductor (29/11/2026). Todo opcional: se llena
     * en la ficha o con la carga desde Excel. El número y la categoría de la
     * licencia son datos del documento; lo que avisa y bloquea es la fecha.
     */
    licenseNumber: text('license_number'),
    licenseCategory: text('license_category'),
    address: text('address'),
    birthDate: date('birth_date', { mode: 'string' }),
    /** A quién llamar si le pasa algo en la calle. */
    emergencyName: text('emergency_name'),
    emergencyPhone: text('emergency_phone'),
    /** El código de acceso (antes, el PIN), en Argon2. */
    pinHash: text('pin_hash').notNull(),
    /**
     * Cuándo y quién generó el código de acceso de seis caracteres
     * (02/12/2026). Nulo: todavía tiene el PIN viejo de cuatro dígitos, que ya
     * no sirve para entrar; la oficina le debe generar uno.
     */
    accessCodeAt: timestamp('access_code_at', { withTimezone: true }),
    accessCodeBy: text('access_code_by'),
    status: driverStatus('status').notNull().default('OFF_SHIFT'),
    active: boolean('active').notNull().default(true),
    /**
     * Cuenta con la que el equipo prueba la PWA. Despacha como cualquiera,
     * pero sus carreras, ofertas y turnos no cuentan en Reportes con «No
     * incluir pruebas».
     */
    esPrueba: boolean('es_prueba').notNull().default(false),
    /**
     * Si recibe pagos electrónicos (Nequi, transferencia, datáfono). Las
     * carreras de clientes que pagan así solo se les ofrecen a ellos.
     */
    aceptaPagoElectronico: boolean('acepta_pago_electronico').notNull().default(false),
    /**
     * Lo que este conductor tiene (27/11/2026): los medios de pago que
     * recibe (`nequi`, `daviplata`, `llave`) y los servicios que presta
     * (`mascotas`, `licorera`, `cables`). Una carrera que exige alguno solo
     * se le ofrece a quien lo tiene. `acepta_pago_electronico` se mantiene
     * al día con esta lista: es verdadero si recibe algún medio electrónico.
     */
    capacidades: text('capacidades')
      .array()
      .$type<Capacidad[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * Suspensión por el reglamento interno: hasta cuándo no puede trabajar.
     *
     * Es la desactivación con fecha de vuelta: mientras dure no recibe
     * carreras, no entra a la PWA ni abre turno; al pasar la fecha vuelve
     * solo, sin que nadie tenga que acordarse de reactivarlo. Nula si no
     * está suspendido; una fecha pasada es una suspensión ya cumplida.
     */
    suspendidoHasta: timestamp('suspendido_hasta', { withTimezone: true }),
    /** Por qué, para la oficina; el conductor solo ve hasta cuándo. */
    motivoSuspension: text('motivo_suspension'),
    /**
     * Tiene una emergencia abierta (etapa 4, 11/12/2026): no recibe servicios
     * hasta que la oficina la cierre. Va aquí, repetido de `emergencias`, para
     * que las búsquedas de taxi libre lo salten sin otra consulta.
     */
    enEmergencia: boolean('en_emergencia').notNull().default(false),
    /**
     * Cuándo lo eliminó la oficina (18/11/2026). La fila se queda porque sus
     * carreras, ofertas y turnos la siguen nombrando, pero sin sus datos
     * personales: cédula, teléfono, licencia y PIN se borran al eliminarlo.
     * El nombre y el código se conservan para que el historial se lea, y el
     * código no se vuelve a asignar. No aparece en Flota ni puede entrar.
     */
    eliminadoAt: timestamp('eliminado_at', { withTimezone: true }),
    /**
     * Los campos adicionales que definió la oficina (`campos_extra`), por id
     * del campo. Texto tal como se escribió; el tipo lo da el campo.
     */
    extra: jsonb('extra').$type<Record<string, string>>().notNull().default({}),
    /** Intentos fallidos seguidos; a los 5 se bloquea el acceso (§8.1). */
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('drivers_code_key').on(table.code),
    uniqueIndex('drivers_document_hash_key').on(table.documentHash),
    index('drivers_status_idx').on(table.status),
  ],
);

/**
 * Los códigos que un conductor tuvo y se le cambiaron (05/12/2026). No se le
 * vuelven a dar a nadie más: la bitácora, que no se borra, nombra a cada
 * conductor por su código, y dos personas con el mismo se mezclarían. El
 * mismo conductor sí puede volver a tomar uno suyo. Lo hace cumplir también
 * la base: un disparador en `drivers` rechaza un código retirado de otro.
 */
export const codigosRetirados = pgTable('codigos_retirados', {
  code: text('code').primaryKey(),
  driverId: uuid('driver_id')
    .notNull()
    .references(() => drivers.id, { onDelete: 'cascade' }),
  retiradoAt: timestamp('retirado_at', { withTimezone: true }).notNull().defaultNow(),
});

export const vehicles = pgTable(
  'vehicles',
  {
    id: uuid('id').primaryKey(),
    plate: text('plate').notNull(),
    /** El número del móvil en la empresa («002»): así lo conocen conductores y clientes. */
    internalNumber: text('internal_number'),
    type: vehicleType('type').notNull().default('sedan'),
    /** Pasajeros, sin contar al conductor. */
    capacity: integer('capacity').notNull().default(4),
    active: boolean('active').notNull().default(true),
    /* La ficha del vehículo, tal como la trae el listado maestro. */
    brand: text('brand'),
    /** Año del modelo. */
    modelYear: integer('model_year'),
    fuel: text('fuel'),
    engineNumber: text('engine_number'),
    chassisNumber: text('chassis_number'),
    weightKg: integer('weight_kg'),
    registeredOn: date('registered_on', { mode: 'string' }),
    /**
     * Vencimientos del carro (26/11/2026): el SOAT y la revisión
     * técnico-mecánica. Vienen de la carga desde Autocab y los mantiene la
     * oficina; el panel avisa antes de que venzan.
     */
    soatExpiresOn: date('soat_expires_on', { mode: 'string' }),
    rtoExpiresOn: date('rto_expires_on', { mode: 'string' }),
    /** Los números del SOAT y de la técnico-mecánica: opcionales (29/11/2026). */
    soatNumber: text('soat_number'),
    rtoNumber: text('rto_number'),
    /** Los campos adicionales que definió la oficina, por id del campo. */
    extra: jsonb('extra').$type<Record<string, string>>().notNull().default({}),
    /** El propietario: a quién se llama por el taxi. La cédula va cifrada (§8.2). */
    ownerName: text('owner_name'),
    ownerDocumentEncrypted: text('owner_document_encrypted'),
    /** El celular del propietario: opcional (29/11/2026). */
    ownerPhone: text('owner_phone'),
    /**
     * Cuándo lo eliminó la oficina (06/12/2026). Si nunca trabajó, la fila se
     * borra; si tiene turnos o carreras, se queda para que el historial se
     * lea, pero no aparece en el panel ni se puede abrir turno en él. La
     * placa y el número interno quedan libres para otro vehículo: un móvil
     * que cambia de carro conserva su número.
     */
    eliminadoAt: timestamp('eliminado_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Únicas solo entre los vigentes: ver `eliminadoAt`.
    uniqueIndex('vehicles_plate_key').on(table.plate).where(sql`eliminado_at is null`),
    uniqueIndex('vehicles_internal_number_key').on(table.internalNumber).where(sql`eliminado_at is null`),
  ],
);

/**
 * Quién maneja cada móvil según el listado maestro: su conductor y sus
 * relevadores.
 *
 * Es el vínculo con la empresa, no el turno: el turno sigue diciendo con qué
 * taxi salió alguien hoy (§6), y un conductor puede abrirlo con otro taxi si
 * hace falta. Esto es lo que la oficina consulta para saber de quién es cada
 * móvil.
 */
/**
 * Campos adicionales de conductores y vehículos (26/11/2026).
 *
 * La oficina puede necesitar guardar un dato que el sistema no trae —la
 * empresa afiliadora, el número de la tarjeta de operación—. En vez de pedir
 * un cambio de programa por cada uno, los define aquí y aparecen en la ficha.
 * El valor de cada conductor o vehículo vive en su columna `extra`.
 *
 * No se borran: se desactivan, y lo ya escrito se conserva por si vuelve.
 */
export const camposExtra = pgTable(
  'campos_extra',
  {
    id: uuid('id').primaryKey(),
    entidad: text('entidad').$type<'conductor' | 'vehiculo'>().notNull(),
    nombre: text('nombre').notNull(),
    tipo: text('tipo').$type<'texto' | 'numero' | 'fecha'>().notNull().default('texto'),
    activo: boolean('activo').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('campos_extra_nombre_key').on(table.entidad, table.nombre)],
);

/**
 * Las reglas de la flota que la empresa prende o apaga desde el panel
 * (27/11/2026). Una sola fila.
 *
 * `bloquear_por_documentos`: con la licencia, el SOAT o la técnico-mecánica
 * vencidos, el conductor no abre turno ni recibe carreras. Nace apagada: los
 * datos de la carga inicial traen fechas viejas, y prenderla sin revisarlas
 * dejaría por fuera a quien sí tiene los papeles al día.
 */
export const reglasDeFlota = pgTable('fleet_rules', {
  id: integer('id').primaryKey().default(1),
  bloquearPorDocumentos: boolean('bloquear_por_documentos').notNull().default(false),
  /**
   * Con cuántos días de anticipación se recuerda un vencimiento
   * (29/11/2026). Antes era un solo plazo fijo de 15 días.
   */
  diasDeAviso: integer('dias_de_aviso')
    .array()
    .notNull()
    .default(sql`'{30,15,7,1}'::integer[]`),
  /** Si el recordatorio se le muestra al conductor en su aplicación. */
  avisarAlConductor: boolean('avisar_al_conductor').notNull().default(true),
  /** Si el recordatorio sale en la sección Documentos del panel. */
  avisarALaOficina: boolean('avisar_a_la_oficina').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const vehicleDrivers = pgTable(
  'vehicle_drivers',
  {
    id: uuid('id').primaryKey(),
    vehicleId: uuid('vehicle_id')
      .notNull()
      .references(() => vehicles.id, { onDelete: 'cascade' }),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id, { onDelete: 'cascade' }),
    role: text('role').$type<'conductor' | 'relevador'>().notNull(),
    /**
     * De dónde salió el vínculo (18/11/2026). Los vínculos son los vehículos
     * que el conductor puede manejar: solo puede abrir turno en ellos. Los
     * del listado maestro los rehace cada carga; los que asignó la oficina
     * en el panel, la carga no los toca.
     */
    origen: text('origen').$type<'listado' | 'panel'>().notNull().default('listado'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('vehicle_drivers_key').on(table.vehicleId, table.driverId),
    index('vehicle_drivers_driver_idx').on(table.driverId),
  ],
);

/**
 * Turnos. La relación conductor-vehículo es por turno, no fija (§6), y el GPS
 * solo se registra dentro de un turno abierto (§9.2).
 */
export const driverShifts = pgTable(
  'driver_shifts',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    vehicleId: uuid('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /**
     * El conductor tomó un móvil al que el listado maestro no lo vincula
     * (17/11/2026). El turno se abre igual —que un Excel desactualizado no
     * deje a nadie sin trabajar— y la oficina lo ve marcado en Flota.
     */
    fueraDeListado: boolean('fuera_de_listado').notNull().default(false),
    /**
     * Por qué se cerró (02/12/2026): `conductor`, `inactividad`,
     * `suspension`, `oficina`, `cambio_de_carro`, `cambio_de_conductor` o
     * `relevo`. Nulo en los turnos de antes: no quedó registrado.
     */
    cierre: text('cierre'),
  },
  (table) => [
    index('driver_shifts_driver_idx').on(table.driverId, table.startedAt),
    /* El historial de un carro: quién lo manejó y cuándo. */
    index('driver_shifts_vehicle_idx').on(table.vehicleId, table.startedAt),
    /* Un conductor no puede tener dos turnos abiertos a la vez. */
    uniqueIndex('one_open_shift_per_driver')
      .on(table.driverId)
      .where(sql`${table.endedAt} is null`),
    /* Ni dos conductores el mismo vehículo a la vez. */
    uniqueIndex('one_open_shift_per_vehicle')
      .on(table.vehicleId)
      .where(sql`${table.endedAt} is null`),
  ],
);

/**
 * Las pausas de cada turno (02/12/2026). Antes la pausa era solo el estado
 * del conductor en ese momento; para decir «estuvo en pausa de 1:10 a 1:40»
 * hay que guardarlas. Los turnos de antes de esta tabla no tienen ninguna, y
 * el panel lo dice en vez de inventarlas.
 */
export const driverPauses = pgTable(
  'driver_pauses',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    shiftId: uuid('shift_id')
      .notNull()
      .references(() => driverShifts.id),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /** No descansaba: llevaba un pasajero por su cuenta («Ocupado», 15/12/2026). */
    ocupado: boolean('ocupado').notNull().default(false),
  },
  (table) => [
    index('driver_pauses_shift_idx').on(table.shiftId),
    index('driver_pauses_open_idx').on(table.driverId).where(sql`${table.endedAt} is null`),
  ],
);

/**
 * Mensajes entre la oficina y el conductor (02/12/2026). Una conversación por
 * conductor. `delivered_at` solo lo pone la aplicación cuando confirma que lo
 * recibió, y `read_at` cuando se vio en pantalla: nunca se marcan al enviar.
 * Se borran solos a los 90 días.
 */
export const driverMessages = pgTable(
  'driver_messages',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id, { onDelete: 'cascade' }),
    /** `oficina` o `conductor`: quién lo escribió. */
    de: text('de').notNull(),
    texto: text('texto').notNull(),
    /** Respuesta de un toque del conductor: `entendido` o `no_puedo`. */
    rapida: text('rapida'),
    /** Quién de la oficina lo escribió. Sin llave foránea: el usuario puede borrarse. */
    userId: uuid('user_id'),
    userName: text('user_name'),
    /** Lo pone quien envía, para que un reintento no lo duplique. */
    clientId: text('client_id').notNull(),
    /** El mismo en todos los mensajes de un «a todos los que están en turno». */
    difusionId: uuid('difusion_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (table) => [
    index('driver_messages_driver_idx').on(table.driverId, table.createdAt),
    uniqueIndex('driver_messages_client_idx').on(table.driverId, table.de, table.clientId),
    index('driver_messages_unread_idx').on(table.driverId, table.de).where(sql`${table.readAt} is null`),
    index('driver_messages_created_idx').on(table.createdAt),
  ],
);

/**
 * Histórico de posiciones del turno abierto. La última posición vive en
 * Redis; esto es el registro: una lectura cada 20 metros andando, y cada 10 s
 * en carrera o 30 s libre si está quieto. Al cerrarse el turno sus lecturas se
 * empacan en `driver_tracks` y salen de aquí (§6, §9.3).
 */
export const driverPositions = pgTable(
  'driver_positions',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    shiftId: uuid('shift_id').references(() => driverShifts.id),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    accuracyMeters: integer('accuracy_meters'),
    rideId: uuid('ride_id'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('driver_positions_recorded_idx').on(table.recordedAt),
    index('driver_positions_driver_idx').on(table.driverId, table.recordedAt),
    // Para empacar un turno al cerrarse: sus lecturas, sin recorrer las del resto.
    index('driver_positions_shift_idx').on(table.shiftId, table.recordedAt),
    // El recorrido de una carrera (02/12/2026): sin esto había que leer todo
    // el turno del conductor para sacar los puntos de un servicio.
    index('driver_positions_ride_idx')
      .on(table.rideId, table.recordedAt)
      .where(sql`${table.rideId} is not null`),
  ],
);

/** `bytea` de Postgres como `Buffer`: drizzle no lo trae de fábrica. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

/**
 * El recorrido de un turno cerrado, empacado en una fila (03/12/2026).
 *
 * Al cerrarse el turno, sus lecturas salen de `driver_positions` y quedan aquí,
 * todas, comprimidas (ver `modules/fleet/empaque.ts`): de 181 bytes por punto
 * a menos de diez, sin perder ninguno. El mapa lo desempaca solo cuando
 * alguien pide ver ese recorrido.
 */
export const driverTracks = pgTable(
  'driver_tracks',
  {
    shiftId: uuid('shift_id')
      .primaryKey()
      .references(() => driverShifts.id),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    /** Primera y última lectura: para saber sin desempacar si toca un rango de horas. */
    desde: timestamp('desde', { withTimezone: true }).notNull(),
    hasta: timestamp('hasta', { withTimezone: true }).notNull(),
    puntos: integer('puntos').notNull(),
    /** La última lectura, para «Ubicar móvil» sin desempacar nada. */
    ultimaLat: doublePrecision('ultima_lat').notNull(),
    ultimaLng: doublePrecision('ultima_lng').notNull(),
    datos: bytea('datos').notNull(),
    empacadoAt: timestamp('empacado_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('driver_tracks_driver_idx').on(table.driverId, table.hasta),
    index('driver_tracks_hasta_idx').on(table.hasta),
  ],
);

/**
 * Dispositivos registrados. La oficina puede revocar un celular perdido y el
 * refresh token va ligado al dispositivo (§8.1).
 */
export const driverDevices = pgTable(
  'driver_devices',
  {
    id: uuid('id').primaryKey(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    label: text('label').notNull(),
    /**
     * Identificador que el celular se genera a sí mismo la primera vez y
     * guarda. Sin esto cada acceso crearía una fila nueva para el mismo
     * teléfono, y como los avisos se mandan a todos los dispositivos vivos
     * del conductor, acabaría recibiendo la misma oferta varias veces.
     *
     * No autentica nada: para llegar aquí hay que haber pasado el PIN. Solo
     * dice «soy la misma instalación de la otra vez».
     */
    installId: text('install_id'),
    refreshTokenHash: text('refresh_token_hash').notNull(),
    pushSubscription: text('push_subscription'),
    /**
     * El número de versión de la app Android con que entró la última vez
     * (29/11/2026). Nulo en la PWA y en las apps anteriores, que no lo mandan.
     */
    appVersion: integer('app_version'),
    /**
     * Cuándo se entró con cédula y código en este celular (02/12/2026). Con el
     * último turno, dice si la sesión lleva demasiados días sin usarse.
     */
    loginAt: timestamp('login_at', { withTimezone: true }).notNull().defaultNow(),
    /** La sesión se cerró sola por pasar los días sin abrir turno. */
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('driver_devices_driver_idx').on(table.driverId),
    /*
     * Cada petición del conductor busca su celular por aquí. Sin índice se
     * leía la tabla entera cada vez, y la ubicación llega cada dos segundos.
     */
    index('driver_devices_token_idx').on(table.refreshTokenHash),
    // Una instalación viva por conductor. Parcial: los dispositivos revocados
    // se quedan en la tabla como historial y no estorban a uno nuevo.
    uniqueIndex('one_live_device_per_install')
      .on(table.driverId, table.installId)
      .where(sql`${table.revokedAt} is null and ${table.installId} is not null`),
  ],
);

export const driversRelations = relations(drivers, ({ many }) => ({
  shifts: many(driverShifts),
  devices: many(driverDevices),
}));

export const driverShiftsRelations = relations(driverShifts, ({ one }) => ({
  driver: one(drivers, { fields: [driverShifts.driverId], references: [drivers.id] }),
  vehicle: one(vehicles, { fields: [driverShifts.vehicleId], references: [vehicles.id] }),
}));
