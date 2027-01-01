import { relations, sql } from 'drizzle-orm';
import type { EtapaDeBusqueda, MedioDePago, NivelDeRecogida, Servicio, WaveLogEntry } from '@tax/shared';
import {
  boolean,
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
import { drivers, vehicles } from './fleet';
import { bytea } from './bytea';
import { zones } from './geo';
import { users } from './identity';
import { clientesApp } from './clientes-app';
import { offerResponse, rideStatus, transitionActor, vehicleType } from './enums';

/**
 * Por dónde va la búsqueda de taxi de una carrera con el despacho por turnos
 * (etapa 2, 11/12/2026). Se guarda en la carrera para que un reinicio del
 * servidor la retome donde iba.
 */
export interface EstadoDeBusqueda {
  etapa: EtapaDeBusqueda;
  /** Contador de pasos del intento: es lo que identifica cada temporizador. */
  paso: number;
  /** La cola del punto de recogida; null si no cae en ninguna o el punto no se sabe. */
  colaId: string | null;
  /** Ya se avisó a los libres que estaban al lado. */
  alLadoHecho: boolean;
  /** El enturnado al que se llamó en el paso en curso: solo él tiene la oferta. */
  llamado: string | null;
  /** Turnos llamados que cuentan para el tope. */
  turnosLlamados: number;
  /** Llamados a los que la oferta no les llegó: no cuentan. */
  turnosSinSenal: number;
  /** En la cercanía, hasta qué distancia se ha avisado, en metros. */
  radioM: number | null;
  /** A cuántos se les ha ofrecido en esta vuelta. */
  avisados: number;
  /** Ya se avisó a los más cercanos que existan. */
  lejanosHecho: boolean;
  /** Cuándo empezó esta vuelta. */
  vueltaDesde: string;
  /** Cuándo terminó la primera vuelta: desde ahí cuentan los minutos antes de cancelar. */
  primeraVueltaEn: string | null;
  /**
   * El móvil que escogió la oficina al crear la carrera (27/12/2026): se le
   * ofrece primero solo a él. `pendiente`: falta ofrecérsela; `ofrecida`: la
   * tiene en pantalla; `cerrada`: no la tomó, y sigue la búsqueda de siempre.
   */
  movil?: { driverId: string; estado: 'pendiente' | 'ofrecida' | 'cerrada' };
}

/**
 * El consecutivo de las carreras, uno por año (02/12/2026).
 *
 * La secuencia de arriba era una sola para siempre: el 1 de enero el código
 * habría seguido en R-2027-041238 en vez de volver a R-2027-000001, y el
 * número dejaba de decir cuántas carreras lleva el año. Aquí hay una fila por
 * año (en hora de Colombia) con el último número entregado. La secuencia se
 * conserva sin uso: borrarla no aporta nada.
 */
export const rideCodeCounters = pgTable('ride_code_counters', {
  year: integer('year').primaryKey(),
  last: integer('last').notNull(),
});

/** Una fila por número de WhatsApp (§6). */
export const customers = pgTable(
  'customers',
  {
    id: uuid('id').primaryKey(),
    /** E.164. */
    phone: text('phone').notNull(),
    name: text('name'),
    /** Autorización previa, informada y verificable (Ley 1581): se guarda la
        versión de la política, la hora y el canal por el que se dio. */
    consentVersion: text('consent_version'),
    consentAt: timestamp('consent_at', { withTimezone: true }),
    consentChannel: text('consent_channel'),
    /**
     * Un teléfono del equipo con el que se prueba el servicio. Sus carreras
     * no cuentan en Reportes con «No incluir pruebas»; se marca desde la
     * ficha de cualquiera de sus carreras y vale también para las de antes.
     */
    esPrueba: boolean('es_prueba').notNull().default(false),
    /**
     * Cuándo se suprimieron sus datos a petición del titular (Ley 1581,
     * art. 8 y 15; 17/11/2026). La fila queda —las carreras la necesitan para
     * las cifras— pero sin teléfono, nombre ni ubicaciones; la autorización
     * que dio en su momento se conserva como prueba.
     */
    suprimidoAt: timestamp('suprimido_at', { withTimezone: true }),
    /**
     * La nota de la oficina sobre este cliente (02/12/2026): «hay que timbrar
     * y esperarla». Es del cliente, no de una carrera —para eso está
     * `rides.notes`—, y SOLO la ve la oficina: no viaja en la oferta al
     * conductor, ni en los eventos hacia n8n, ni en la API pública. Es un
     * dato personal: sale en la consulta del titular y se borra al suprimir.
     */
    notaOperadora: text('nota_operadora'),
    /** Quién la cambió por última vez (el nombre, como en la bitácora) y cuándo. */
    notaPor: text('nota_por'),
    notaEn: timestamp('nota_en', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('customers_phone_key').on(table.phone)],
);

export const rides = pgTable(
  'rides',
  {
    id: uuid('id').primaryKey(),
    /** Código legible R-2026-004812 (§6). */
    code: text('code').notNull(),
    status: rideStatus('status').notNull().default('PENDING'),
    /** Bloqueo optimista y orden de eventos hacia n8n: cada evento lleva este
        número y n8n descarta uno menor al ya procesado (§5.1, §7.1). */
    version: integer('version').notNull().default(1),

    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id),
    /**
     * A nombre de quién se pidió ESTA carrera (01/01/2027). De un mismo
     * celular piden varias personas, y `customers.name` es solo el último:
     * sin esto, la carrera de Marta pasaba a decir «Carlos» cuando Carlos
     * pedía la suya. Nulo si no se dijo ninguno; ahí vale el del cliente.
     */
    nombreCliente: text('nombre_cliente'),

    pickupText: text('pickup_text').notNull(),
    pickupReference: text('pickup_reference'),
    pickupLat: doublePrecision('pickup_lat'),
    pickupLng: doublePrecision('pickup_lng'),
    /**
     * De donde salieron esas coordenadas.
     *
     * `compartida` es la ubicacion que mando el cliente por WhatsApp, exacta
     * al metro. `geocodificada` es una direccion en palabras que resolvio el
     * geocodificador, y esa puede quedarse en la calle sin el numero. Cuando
     * un conductor dice que el cliente no estaba ahi, esta columna es la
     * diferencia entre buscar el fallo en el GPS o en la direccion.
     * `catalogo` es un lugar del catalogo reconocido por sus palabras clave
     * («frente a la terminal»): el punto es el del lugar, no el de la puerta.
     */
    pickupSource: text('pickup_source').$type<'compartida' | 'catalogo' | 'geocodificada' | 'sin_ubicar'>(),
    /**
     * Qué tanto se le cree a ese punto (11/12/2026): ver `NivelDeRecogida`.
     * Nulo en las carreras anteriores; ahí vale lo que diga `pickupSource`.
     */
    pickupNivel: text('pickup_nivel').$type<NivelDeRecogida>(),
    /**
     * Si el taxi estaba detenido al marcar «Llegué» (11/12/2026): sus últimas
     * posiciones guardadas quedan junto al punto de la marca. Un «Llegué»
     * marcado andando no enseña dónde es la recogida. Nulo si no se supo
     * (carreras anteriores, o sin posiciones en esos segundos).
     */
    llegoDetenido: boolean('llego_detenido'),
    /**
     * El enlace de ubicación que mandó el cliente, tal cual. El botón «Ir con
     * Maps» de la PWA abre este mismo enlace. Solo se guarda si es de un
     * servicio de mapas; nulo si el cliente no compartió ubicación.
     */
    pickupLink: text('pickup_link'),
    dropoffText: text('dropoff_text'),
    dropoffLat: doublePrecision('dropoff_lat'),
    dropoffLng: doublePrecision('dropoff_lng'),
    /**
     * De donde salio el destino.
     *
     * Casi nadie lo dice por WhatsApp: lo dicen ya montados en el carro. Asi
     * que cuando el conductor marca finalizada, su posicion se guarda como
     * destino y queda `conductor`. Importa distinguirlos: una distancia
     * medida hasta donde el taxi realmente paro no es lo mismo que una
     * calculada contra una direccion que el cliente dicto por chat, y los
     * informes no deberian mezclarlas.
     */
    dropoffSource: text('dropoff_source').$type<'cliente' | 'conductor'>(),

    zoneId: uuid('zone_id').references(() => zones.id),
    /**
     * Casco urbano o vereda (03/12/2026): en qué lado cuenta en los
     * informes. Toda carrera tiene uno, tenga o no
     * zona dibujada (`ambitoDelPunto` en @tax/shared).
     */
    ambito: text('ambito').$type<'urbano' | 'rural'>().notNull().default('urbano'),
    vehicleType: vehicleType('vehicle_type').notNull().default('sedan'),
    passengers: integer('passengers').notNull().default(1),
    /**
     * El cliente paga con pago electrónico (Nequi, transferencia, datáfono).
     * Pesa en el despacho igual que el tipo de vehículo: solo se le ofrece a
     * conductores que lo aceptan (`drivers.acepta_pago_electronico`).
     */
    pagoElectronico: boolean('pago_electronico').notNull().default(false),
    /**
     * El medio exacto (27/11/2026): `efectivo`, `nequi`, `daviplata`,
     * `llave`, o `electronico` para las carreras que solo dijeron «pago
     * electrónico». `pago_electronico` sigue al día: verdadero si no es
     * efectivo.
     */
    medioPago: text('medio_pago').$type<MedioDePago>().notNull().default('efectivo'),
    /** Mascotas, licorera o cables de inicio; nulo en una carrera corriente. */
    servicio: text('servicio').$type<Servicio>(),

    /**
     * Distancia recorrida, calculada al finalizar con el destino ya conocido.
     * Queda en nulo si el conductor finalizó sin GPS.
     */
    distanceKm: doublePrecision('distance_km'),

    driverId: uuid('driver_id').references(() => drivers.id),
    vehicleId: uuid('vehicle_id').references(() => vehicles.id),

    /** Línea de WhatsApp por la que entró. */
    line: text('line'),
    /**
     * Cuándo llegó la foto del lugar que mandó el cliente; nulo si no hay.
     * La foto en sí va en `ride_photos`, para que listar carreras no arrastre
     * cientos de KB por fila.
     */
    pickupPhotoAt: timestamp('pickup_photo_at', { withTimezone: true }),

    etaMinutes: integer('eta_minutes'),
    notes: text('notes'),
    /** Oleada de despacho en curso (§5.2). */
    wave: integer('wave'),
    /**
     * Con el despacho por turnos (etapa 2, 11/12/2026): la cola del punto de
     * recogida y por dónde va la búsqueda. Nulo con el despacho de rondas.
     */
    colaId: text('cola_id'),
    despachoTurnos: jsonb('despacho_turnos').$type<EstadoDeBusqueda>(),
    /**
     * Cada oleada que se lanzo, con su radio, su vencimiento y cuantos
     * conductores encontro. Las que no hallaron a nadie no dejan ofertas, y
     * sin esto el panel no podia contar que la carrera busco en 1,5 km,
     * no encontro a nadie y paso a la siguiente.
     */
    waveLog: jsonb('wave_log').$type<WaveLogEntry[]>().notNull().default([]),
    /**
     * Cuantas veces se lanzo el despacho: 1 al crearla, y uno mas por cada
     * «Relanzar» de la oficina. Las ofertas se cuentan por intento, para que
     * un relanzamiento pueda volver a contar con quien no contesto antes.
     */
    intentoDespacho: integer('intento_despacho').notNull().default(0),
    cancelReason: text('cancel_reason'),
    /**
     * Quién la canceló y, si fue el conductor, la clave del motivo
     * (`MOTIVOS_CANCELACION_CONDUCTOR`). Con esto Reportes cuenta las
     * cancelaciones por quién y por conductor sin leer la bitácora entera.
     */
    cancelledBy: transitionActor('cancelled_by'),
    cancelCode: text('cancel_code'),

    /**
     * El operador autorizó una segunda carrera simultánea para este cliente.
     * Sin esta marca, el índice parcial de más abajo la rechaza (§7.1).
     */
    allowsConcurrent: boolean('allows_concurrent').notNull().default(false),

    /**
     * La persona de la oficina que la registró desde «Nueva carrera»
     * (28/11/2026). Nulo en las que entraron por WhatsApp. Con esto la
     * sección Operadoras cuenta cuántas despachó cada una.
     */
    createdBy: uuid('created_by').references(() => users.id),
    /** El celular con la aplicación del cliente desde el que se pidió (15/12/2026). Nulo en las demás. */
    clienteAppId: uuid('cliente_app_id').references(() => clientesApp.id, { onDelete: 'set null' }),

    /**
     * Reserva (02/12/2026). `scheduled_for` es para cuándo quiere el taxi el
     * cliente y `scheduled_lead_minutes` con cuánta anticipación se busca;
     * nulos en una carrera para ya. Mientras espera, la carrera está en
     * `SCHEDULED` y `created_at` es cuándo se reservó. Al lanzarse,
     * `created_at` pasa a ser ESE momento —así los tiempos de espera, los
     * vencimientos y los reportes la cuentan como una carrera pedida a esa
     * hora, sin tocar ninguno— y la hora en que se reservó queda en
     * `reservada_en`. Una reserva que nunca se lanzó (sigue esperando, o se
     * canceló antes) es la que tiene `scheduled_for` y no `reservada_en`.
     */
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
    scheduledLeadMinutes: integer('scheduled_lead_minutes'),
    reservadaEn: timestamp('reservada_en', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }),
    arrivedAt: timestamp('arrived_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('rides_code_key').on(table.code),
    index('rides_status_idx').on(table.status, table.createdAt),
    index('rides_driver_idx').on(table.driverId),
    /* Informes y listados por fecha, sin filtrar por estado (02/12/2026). */
    index('rides_created_idx').on(table.createdAt),
    /* Las carreras de un turno: las de este conductor entre dos horas. */
    index('rides_driver_assigned_idx').on(table.driverId, table.assignedAt),
    index('rides_customer_idx').on(table.customerId, table.createdAt),
    index('rides_cliente_app_idx')
      .on(table.clienteAppId, table.createdAt)
      .where(sql`${table.clienteAppId} is not null`),
    index('rides_created_by_idx')
      .on(table.createdBy, table.createdAt)
      .where(sql`${table.createdBy} is not null`),
    // La pasada de cada minuto busca aquí las reservas que ya toca lanzar.
    index('rides_scheduled_for_idx')
      .on(table.scheduledFor)
      .where(sql`${table.scheduledFor} is not null and ${table.reservadaEn} is null`),

    /**
     * Respaldo estructural de la exclusividad (§5.1): un conductor no puede
     * tener dos carreras activas. Si la lógica de la app fallara, la base
     * rechaza igual la segunda.
     */
    uniqueIndex('one_active_ride_per_driver')
      .on(table.driverId)
      .where(sql`${table.status} in ('ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS')`),

    /**
     * Una sola carrera viva por cliente (§7.1, RIDE_ALREADY_ACTIVE), salvo
     * que el operador lo autorice marcando `allows_concurrent`.
     */
    uniqueIndex('one_active_ride_per_customer')
      .on(table.customerId)
      .where(
        sql`${table.status} in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS','UNASSIGNED') and ${table.allowsConcurrent} = false`,
      ),
  ],
);

/** Base de RF-44: tiempos de asignación y de recogida (§6). */
export const rideStatusHistory = pgTable(
  'ride_status_history',
  {
    id: uuid('id').primaryKey(),
    rideId: uuid('ride_id')
      .notNull()
      .references(() => rides.id, { onDelete: 'cascade' }),
    fromStatus: rideStatus('from_status'),
    toStatus: rideStatus('to_status').notNull(),
    actor: transitionActor('actor').notNull(),
    actorName: text('actor_name').notNull(),
    actorId: uuid('actor_id'),
    /** Dónde estaba quien hizo el cambio, cuando se sabe (§6: cada cambio con
        actor, hora y ubicación). */
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    note: text('note'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('ride_status_history_ride_idx').on(table.rideId, table.at),
    /* Los informes leen el historial por fecha, no carrera por carrera. */
    index('ride_status_history_at_idx').on(table.at),
  ],
);

/** Explica por qué un conductor recibió o no una carrera (§6). */
export const rideOffers = pgTable(
  'ride_offers',
  {
    id: uuid('id').primaryKey(),
    rideId: uuid('ride_id')
      .notNull()
      .references(() => rides.id, { onDelete: 'cascade' }),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    wave: integer('wave').notNull(),
    /** El lanzamiento al que pertenece. Ver `rides.intentoDespacho`. */
    intento: integer('intento').notNull().default(1),
    distanceKm: doublePrecision('distance_km').notNull(),
    etaMinutes: integer('eta_minutes').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    response: offerResponse('response').notNull().default('pending'),
    /*
     * Qué pasó con el aviso al teléfono (21/11/2026). Antes el panel decía
     * «notificado» con solo crear la oferta, aunque el aviso nunca saliera.
     *  - aviso: 'enviado' (el servicio de push lo aceptó), 'reenviado',
     *    'sin_dispositivo' (ni aplicación conectada ni avisos activados),
     *    'solo_app' (sin aviso web, pero salió por la aplicación conectada),
     *    'fallido' (el servicio lo rechazó) o 'apagado' (sin claves VAPID).
     *  - recibidaAt: cuando el teléfono confirmó que le llegó, por el aviso o
     *    por la aplicación abierta. Es la única prueba de entrega.
     */
    aviso: text('aviso'),
    avisoEnviadoAt: timestamp('aviso_enviado_at', { withTimezone: true }),
    recibidaAt: timestamp('recibida_at', { withTimezone: true }),
    /**
     * Con el despacho por turnos (etapa 2, 11/12/2026):
     *  - deTurno: la cola en la que estaba enturnado cuando se le llamó por
     *    su turno. Solo esa oferta obliga: si no la acepta, sale de la cola.
     *  - recordatorios: cuántas veces se le ha recordado (máximo 3).
     */
    deTurno: text('de_turno'),
    recordatorios: integer('recordatorios').notNull().default(0),
  },
  (table) => [
    index('ride_offers_ride_idx').on(table.rideId, table.wave),
    /* La consulta del UPDATE atómico busca por carrera + conductor vigente. */
    index('ride_offers_driver_open_idx').on(table.driverId, table.expiresAt),
    // Las que están sonando ahora: sin esto se recorría todo su historial de ofertas (24/12/2026).
    index('ride_offers_pendientes_idx').on(table.driverId).where(sql`${table.response} = 'pending'`),
    /*
     * Una oferta por conductor, oleada e INTENTO. Antes no llevaba el
     * intento, y al relanzar una carrera la ronda final intentaba ofrecersela
     * otra vez al mismo conductor en la misma oleada: el indice lo rechazaba
     * y el relanzamiento entero caia con un 500.
     */
    uniqueIndex('one_offer_per_driver_per_wave').on(
      table.rideId,
      table.driverId,
      table.wave,
      table.intento,
    ),
  ],
);

/**
 * El conductor soltó la carrera por fuerza mayor antes de recoger al cliente
 * (21/11/2026). La carrera no se cancela —se le busca otro taxi—, así que
 * esto es lo que queda de esa cancelación: quién, por qué y dónde estaba.
 * Reportes la cuenta aquí como «cancelada por el conductor», y el despacho no
 * le vuelve a ofrecer esa carrera a quien la soltó.
 */
export const rideDriverCancellations = pgTable(
  'ride_driver_cancellations',
  {
    id: uuid('id').primaryKey(),
    rideId: uuid('ride_id')
      .notNull()
      .references(() => rides.id, { onDelete: 'cascade' }),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id),
    /** Clave de `MOTIVOS_CANCELACION_CONDUCTOR`. */
    motivo: text('motivo').notNull(),
    /** El texto que se muestra: «Falla mecánica o pinchazo», o lo que escribió con «Otro». */
    motivoTexto: text('motivo_texto').notNull(),
    /** En qué estado iba: «ASSIGNED» o «DRIVER_ARRIVED». */
    desde: text('desde').notNull(),
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('ride_driver_cancellations_ride_idx').on(table.rideId),
    index('ride_driver_cancellations_fecha_idx').on(table.createdAt),
  ],
);

/** RF-11: historial de ediciones de dirección. */
export const rideAddressEdits = pgTable(
  'ride_address_edits',
  {
    id: uuid('id').primaryKey(),
    rideId: uuid('ride_id')
      .notNull()
      .references(() => rides.id, { onDelete: 'cascade' }),
    field: text('field').notNull(),
    previousValue: text('previous_value'),
    newValue: text('new_value').notNull(),
    actor: transitionActor('actor').notNull(),
    actorName: text('actor_name').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ride_address_edits_ride_idx').on(table.rideId, table.at)],
);

/**
 * La foto del punto de recogida que manda el cliente por WhatsApp: la puerta,
 * la esquina, la tienda de al lado. Al conductor le dice en un vistazo lo que
 * una dirección de vereda no dice nunca.
 *
 * Una por carrera: si el cliente manda otra, reemplaza a la anterior. Se borra
 * a los 30 días (§9.3); puede verse la casa del cliente y no hace falta más.
 */
export const ridePhotos = pgTable('ride_photos', {
  rideId: uuid('ride_id')
    .primaryKey()
    .references(() => rides.id, { onDelete: 'cascade' }),
  content: bytea('content').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  /** De dónde salió: un enlace que la API descargó, o el archivo enviado tal cual. */
  source: text('source').$type<'enlace' | 'archivo'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Direcciones con problemas (11/12/2026, estándar de direcciones §6).
 *
 * Toda dirección escrita que quede «aproximada» o «en duda» se anota sola
 * aquí, una fila por dirección, con las veces que se ha pedido. Es la lista
 * que la oficina revisa cuando tenga tiempo: no detiene ninguna carrera.
 * Las direcciones precisas no se anotan.
 */
export const direccionesConProblemas = pgTable(
  'direcciones_con_problemas',
  {
    id: uuid('id').primaryKey(),
    /** `claveDeDireccion`: con ella dos maneras de escribir lo mismo son una fila. */
    clave: text('clave').notNull(),
    /** La dirección en forma estándar: el núcleo, o el texto limpio si no tiene nomenclatura. */
    direccion: text('direccion').notNull(),
    conNomenclatura: boolean('con_nomenclatura').notNull(),
    /** El barrio, cuando se conozca (lo llenará la comprobación contra el barrio). */
    barrio: text('barrio'),
    /**
     * Por qué está en la lista. `recogida_lejos`: el sistema la ubica con
     * precisión, pero los conductores recogen a más de 150 m de ese punto
     * (estándar §11); solo se muestra cuando son dos conductores distintos.
     */
    nivel: text('nivel').$type<'aproximada' | 'en_duda' | 'recogida_lejos'>().notNull(),
    /** El punto sugerido, si hay alguno. */
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    /**
     * De quién es ese punto: de las fuentes (DANE, mapa), de un cliente que
     * compartió su ubicación con esa misma dirección escrita, o de un
     * conductor que recogió ahí con el taxi detenido. Es una sugerencia:
     * nada de esto se usa para ubicar hasta que la oficina lo guarde.
     */
    sugeridoPor: text('sugerido_por').$type<'fuentes' | 'cliente' | 'conductor'>(),
    /** Los conductores que recogieron lejos del punto, sin repetir. */
    conductoresLejos: jsonb('conductores_lejos').$type<string[]>().notNull().default([]),
    /**
     * Un conductor avisó desde la aplicación que estaba mal ubicada (etapa 3,
     * pantalla 4). Con eso basta para que la oficina la vea: no espera al
     * segundo conductor.
     */
    conductorAviso: boolean('conductor_aviso').notNull().default(false),
    /** Cómo se dedujo ese punto («esquina por la vía que cruza»…). */
    ubicadaComo: text('ubicada_como'),
    /** Por qué no se ubicó, tal como lo dice el geocodificador. */
    motivo: text('motivo'),
    veces: integer('veces').notNull().default(1),
    /** La última carrera que la pidió: de ella sale lo que escribió el cliente. */
    ultimaCarreraId: uuid('ultima_carrera_id').references(() => rides.id, { onDelete: 'set null' }),
    primeraVez: timestamp('primera_vez', { withTimezone: true }).notNull().defaultNow(),
    ultimaVez: timestamp('ultima_vez', { withTimezone: true }).notNull().defaultNow(),
    /** Cuándo salió de la lista: el sistema ya la ubica con precisión. Nulo mientras siga por revisar. */
    resueltaEn: timestamp('resuelta_en', { withTimezone: true }),
    /** Cuándo la descartó la oficina («mi casa» no es una dirección). No vuelve a la lista aunque se pida otra vez. */
    descartadaEn: timestamp('descartada_en', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('direcciones_con_problemas_clave_key').on(table.clave),
    index('direcciones_con_problemas_lista_idx').on(table.resueltaEn, table.veces),
  ],
);

/**
 * Direcciones guardadas por la oficina (11/12/2026, estándar §8).
 *
 * La operadora marca en el mapa dónde queda una dirección y desde ahí toda
 * carrera que la pida sale a ese punto. Es la fuente de más confianza después
 * de la ubicación que comparte el cliente, y no se borra al actualizar el
 * DANE ni el mapa de calles. Quién y cuándo queda aquí; el historial de
 * correcciones, en la bitácora.
 */
export const direccionesFijadas = pgTable(
  'direcciones_fijadas',
  {
    id: uuid('id').primaryKey(),
    /** `claveDeDireccion`, la misma del registro de direcciones con problemas. */
    clave: text('clave').notNull(),
    direccion: text('direccion').notNull(),
    conNomenclatura: boolean('con_nomenclatura').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    nota: text('nota'),
    guardadaPorId: uuid('guardada_por_id'),
    guardadaPorNombre: text('guardada_por_nombre').notNull(),
    creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
    actualizadaEn: timestamp('actualizada_en', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('direcciones_fijadas_clave_key').on(table.clave)],
);

export const ridesRelations = relations(rides, ({ one, many }) => ({
  customer: one(customers, { fields: [rides.customerId], references: [customers.id] }),
  driver: one(drivers, { fields: [rides.driverId], references: [drivers.id] }),
  vehicle: one(vehicles, { fields: [rides.vehicleId], references: [vehicles.id] }),
  zone: one(zones, { fields: [rides.zoneId], references: [zones.id] }),
  history: many(rideStatusHistory),
  offers: many(rideOffers),
  addressEdits: many(rideAddressEdits),
}));

export const rideOffersRelations = relations(rideOffers, ({ one }) => ({
  ride: one(rides, { fields: [rideOffers.rideId], references: [rides.id] }),
  driver: one(drivers, { fields: [rideOffers.driverId], references: [drivers.id] }),
}));

export const rideStatusHistoryRelations = relations(rideStatusHistory, ({ one }) => ({
  ride: one(rides, { fields: [rideStatusHistory.rideId], references: [rides.id] }),
}));
