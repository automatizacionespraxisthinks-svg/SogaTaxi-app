import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Redis } from 'ioredis';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import {
  MEDIOS_ELECTRONICOS,
  VEHICULOS_QUE_ATIENDEN,
  type Capacidad,
  type MedioDePago,
  type MapaDeTaxis,
  type Point,
  type RideStatus,
  type Servicio,
  type TaxiEnElMapa,
  type VehicleType,
} from '@tax/shared';
import {
  ACTIVE_RIDE_STATUSES,
  estimateEtaMinutes,
  haversineKm,
  ZONA_HORARIA_LOCAL,
  DIAS_DE_AVISO_POR_DEFECTO,
  avisosDeLosDocumentos,
  documentosVencidos,
  finDeSuspension,
  sigueSuspendido,
  type AvisoDeDocumento,
  type DocumentoConFecha,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { REDIS, redisKeys } from '../../redis/redis.module';
import {
  reglasDeFlota,
  documentos,
  excepcionesDeDocumentos,
  recordatoriosDeDocumentos,
  tiposDeDocumento,
  driverDevices,
  driverPauses,
  driverPositions,
  driverShifts,
  drivers,
  rideOffers,
  rides,
  vehicleDrivers,
  vehicles,
} from '../../db/schema';
import { AppError } from '../../common/problem';
import { loadEnv } from '../../config/env';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { ZonesService } from '../pricing/zones.service';
import { isUniqueViolation } from '../../common/pg-errors';
import { tocaGuardar } from './recorrido';
import { MOVIMIENTO_PARA_RUMBO_M, POSICION_VIGENTE_MS, estadoEnElMapa, idDelDia, rumboEntre } from './mapa-de-taxis';
import { TurnosService } from './turnos.service';

/**
 * Sin suspensión en pie: nunca suspendido, o la suspensión ya se cumplió. Se
 * compara con la hora de la base, así una suspensión vence sola sin que
 * nadie tenga que quitarla.
 */
export const noSuspendido = sql`(${drivers.suspendidoHasta} is null or ${drivers.suspendidoHasta} <= now())`;

/** Sin emergencia abierta (etapa 4): mientras la oficina no la cierre, no recibe servicios. */
export const sinEmergencia = sql`not ${drivers.enEmergencia}`;

const HOY_EN_SOGAMOSO = sql`(now() at time zone 'America/Bogota')::date`;
/** Cuánto se recuerda el turno abierto al recibir posiciones (ver `recordPosition`). */
/** Sin ubicaciones por más de esto cuenta como hueco sin señal. */
const HUECO_SIN_SENAL_MS = 30_000;
/** Una posición que llega hasta esto después de salir de la PWA iba en camino: no quiere decir que volvió. */
const MARGEN_SEGUNDO_PLANO_MS = 10_000;
/** Por cuánto tiempo, tras volver la señal, el hueco sigue sirviendo de piso. */
const HUECO_RECIENTE_MS = 30 * 60_000;
const TURNO_EN_CACHE_MS = 60_000;

/** Una excepción en pie para este conductor: lo habilita aunque tenga algo vencido. */
const conductorHabilitado = sql`exists (
  select 1 from document_exceptions e
  where e.driver_id = ${drivers.id} and e.revoked_at is null and e.hasta > now()
)`;

/** Lo mismo para el carro del turno. */
const vehiculoHabilitado = sql`exists (
  select 1 from document_exceptions e
  where e.vehicle_id = ${vehicles.id} and e.revoked_at is null and e.hasta > now()
)`;

/**
 * Con el bloqueo por documentos activado, solo quien tiene al día todo lo que
 * bloquea (27/11/2026; ampliado el 29/11/2026): la licencia, el SOAT y la
 * técnico-mecánica, que están en sus columnas, y los demás documentos que la
 * oficina marcó con «bloquea» en «Qué se exige». Una fecha vacía no cuenta
 * como vencida.
 *
 * Los del conductor y los del carro se miran por separado, porque la
 * excepción también es por separado: habilitar a la persona cubre sus
 * documentos, y habilitar el carro, los del carro.
 *
 * Dice lo mismo que `vencidosQueBloquean()`, con la fecha de Sogamoso.
 * Necesita `drivers` y `vehicles` en la consulta.
 */
export const documentosAlDia = sql`(
  not coalesce((select r.bloquear_por_documentos from fleet_rules r where r.id = 1), false)
  or (
    (
      ${conductorHabilitado}
      or (
        (${drivers.licenseExpiresOn} is null or ${drivers.licenseExpiresOn} >= ${HOY_EN_SOGAMOSO})
        and not exists (
          select 1 from documents d join document_types t on t.id = d.type_id
          where d.driver_id = ${drivers.id} and t.activo and t.bloquea and d.vence_el < ${HOY_EN_SOGAMOSO}
        )
      )
    )
    and (
      ${vehiculoHabilitado}
      or (
        (${vehicles.soatExpiresOn} is null or ${vehicles.soatExpiresOn} >= ${HOY_EN_SOGAMOSO})
        and (${vehicles.rtoExpiresOn} is null or ${vehicles.rtoExpiresOn} >= ${HOY_EN_SOGAMOSO})
        and not exists (
          select 1 from documents d join document_types t on t.id = d.type_id
          where d.vehicle_id = ${vehicles.id} and t.activo and t.bloquea and d.vence_el < ${HOY_EN_SOGAMOSO}
        )
      )
    )
  )
)`;

/** Una excepción en pie, para decirle al conductor hasta cuándo vale. */
export interface ExcepcionVigente {
  /** `conductor` si lo habilita a él; `vehiculo` si habilita un carro suyo. */
  de: 'conductor' | 'vehiculo';
  placa?: string;
  hasta: Date;
}

/** Lo que la oficina configuró sobre los recordatorios. */
export interface ReglasDeDocumentos {
  bloqueo: boolean;
  diasDeAviso: number[];
  avisarAlConductor: boolean;
  avisarALaOficina: boolean;
}

/** Un vehículo permitido del conductor: del listado maestro o del panel. */
export interface MovilVinculado {
  vehicleId: string;
  origen: 'listado' | 'panel';
  internalNumber: string | null;
  plate: string;
  brand: string | null;
  modelYear: number | null;
  role: 'conductor' | 'relevador';
  active: boolean;
}

export interface DriverWithPosition {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  licenseExpiresOn: string | null;
  licenseRestriction: string | null;
  /** Si tiene la cédula registrada; la cédula no sale de la API. */
  tieneCedula: boolean;
  /** Cuándo y quién le generó el código de acceso de seis caracteres; nulo si aún tiene el PIN viejo. */
  codigoDeAccesoEn: Date | null;
  codigoDeAccesoPor: string | null;
  extra: Record<string, string>;
  moviles: MovilVinculado[];
  status: string;
  active: boolean;
  esPrueba: boolean;
  aceptaPagoElectronico: boolean;
  capacidades: Capacidad[];
  /** Solo mientras la suspensión sigue en pie. */
  suspendidoHasta?: Date;
  motivoSuspension?: string;
  shiftStartedAt: Date | null;
  /** El turno abierto es en un móvil que el listado no le asigna. */
  fueraDeListado: boolean | null;
  plate: string | null;
  vehicleType: string | null;
  capacity: number | null;
  vehicleActive: boolean | null;
  position?: { lat: number; lng: number };
  positionAgeSeconds?: number;
  /** La PWA avisó que salió de la pantalla y desde entonces no llega ubicación: ver `marcarPantalla`. */
  appEnSegundoPlano?: boolean;
}

/**
 * Un conductor del listado sin los datos propios de Flota, para quien no
 * tiene `flota.ver` (03/12/2026). Queda lo que usa Operación: quién es, su
 * código, estado, móvil y placa, posición, turno, y lo que sirve para asignar
 * a mano (si está suspendido, qué medios de pago y servicios atiende). Se van
 * el teléfono, la licencia, los campos adicionales, el motivo de la
 * suspensión, quién y cuándo le generó el código, si tiene cédula, el
 * vencimiento de papeles y la marca y modelo de sus móviles.
 */
export function soloParaOperacion(
  conductor: DriverWithPosition & { papelesVence?: string | null; movilSinFechas?: boolean },
): DriverWithPosition {
  return {
    ...conductor,
    phone: null,
    licenseExpiresOn: null,
    licenseRestriction: null,
    tieneCedula: false,
    codigoDeAccesoEn: null,
    codigoDeAccesoPor: null,
    extra: {},
    motivoSuspension: undefined,
    ...(conductor.papelesVence !== undefined ? { papelesVence: null } : {}),
    ...(conductor.movilSinFechas !== undefined ? { movilSinFechas: false } : {}),
    moviles: conductor.moviles.map((movil) => ({ ...movil, brand: null, modelYear: null })),
  };
}

/** Un conductor que puede recibir carreras, con su última ubicación (ver `libresParaDespacho`). */
export interface LibreParaDespacho {
  driverId: string;
  name: string;
  code: string;
  /** Null si nunca la mandó en este turno. */
  point: Point | null;
  /** Hace cuántos segundos la mandó. */
  edadSeg: number | null;
}

export interface Candidate {
  driverId: string;
  name: string;
  code: string;
  vehicleId: string;
  plate: string;
  distanceKm: number;
  etaMinutes: number;
}

/**
 * Flota.
 *
 * Es dueño de conductores, vehículos, turnos y posición en vivo, y expone al
 * despacho una sola cosa: la búsqueda de candidatos por radio y tipo (§4.1).
 *
 * La última posición vive en Redis (GEOSEARCH responde en milisegundos sin
 * otra instancia, ADR-05); el histórico se muestrea a Postgres.
 */
/** Lo que una carrera le exige al conductor además del tipo de vehículo. */
export interface ExigenciasDeCarrera {
  medioPago?: MedioDePago | null;
  servicio?: Servicio | null;
}

/**
 * Las condiciones SQL de `conductorPuede()` (packages/shared): el medio de
 * pago exacto, o cualquiera de los electrónicos si la carrera no dijo cuál,
 * y el servicio. Tienen que decir lo mismo que esa función: con ella se
 * valida la asignación manual.
 */
function cumpleLasExigencias(exige: ExigenciasDeCarrera) {
  const condiciones = [];
  const medio = exige.medioPago ?? 'efectivo';
  if (medio === 'electronico') {
    condiciones.push(
      sql`(${drivers.aceptaPagoElectronico} or ${drivers.capacidades} && ${sql.raw(`array['${MEDIOS_ELECTRONICOS.join("','")}']::text[]`)})`,
    );
  } else if (medio !== 'efectivo') {
    /*
     * El medio exacto, o la marca vieja de «pago electrónico» en quien aún
     * no tiene ningún medio anotado: mientras no se carguen los medios de
     * cada conductor, una carrera con Nequi no puede quedarse sin nadie a
     * quien ofrecérsela. En cuanto a un conductor se le anota un medio, vale
     * solo lo anotado.
     */
    condiciones.push(
      sql`(${drivers.capacidades} @> array[${medio}]::text[] or (${drivers.aceptaPagoElectronico} and not ${drivers.capacidades} && ${sql.raw(`array['${MEDIOS_ELECTRONICOS.join("','")}']::text[]`)}))`,
    );
  }
  if (exige.servicio) condiciones.push(sql`${drivers.capacidades} @> array[${exige.servicio}]::text[]`);
  return condiciones;
}

@Injectable()
export class FleetService {
  private readonly logger = new Logger(FleetService.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly zonesService: ZonesService,
    private readonly realtime: RealtimeGateway,
    // Las colas de turnos (etapa 2). Opcional: las pruebas que arman la flota a mano no las traen.
    @Optional() private readonly turnos?: TurnosService,
  ) {}

  /* ------------------------------------------------------------- turnos */

  async openShift(
    driverId: string,
    plate: string,
  ): Promise<{ shiftId: string; plate: string; fueraDeListado: boolean }> {
    await this.exigirNoSuspendido(driverId);
    // La marca de una sanción automática ya cumplida se borra al abrir turno
    // (03/12/2026): si quedaba, la reactivación de cada minuto confundía con
    // ella cualquier pausa de este turno.
    await this.db.execute(sql`
      update drivers set suspendido_hasta = null, motivo_suspension = null
       where id = ${driverId} and suspendido_hasta <= now() and motivo_suspension like 'Automática:%'
    `);
    // Vuelve a abrir: el aviso del cierre automático anterior ya no aplica.
    await this.redis.del(`turno:cierre:${driverId}`);

    const [vehicle] = await this.db
      .select()
      .from(vehicles)
      .where(and(eq(vehicles.plate, plate.toUpperCase()), eq(vehicles.active, true)))
      .limit(1);

    if (!vehicle) throw new AppError('NOT_FOUND', `No hay un vehículo activo con placa ${plate}`);

    // Antes de relevar: si no, con la placa de un compañero se le cerraba el
    // turno aunque después no se pudiera abrir el propio.
    await this.exigirPermitido(driverId, vehicle.id, vehicle.plate);
    await this.exigirDocumentosAlDia(driverId, vehicle);
    await this.relevar(vehicle.id, vehicle.plate, driverId);

    const shiftId = uuidv7();
    // Desde que solo se puede abrir turno en un vehículo permitido, ya no hay
    // turnos «fuera de listado». La columna queda por los turnos de antes.
    const fueraDeListado = false;

    // Los índices parciales `one_open_shift_per_*` garantizan que no haya dos
    // turnos abiertos del mismo conductor ni del mismo vehículo; si los hay,
    // la base rechaza la inserción y aquí se traduce a un error legible.
    try {
      await this.db.transaction(async (tx) => {
        // Se vuelve a mirar el carro con candado (07/12/2026): si la oficina lo
        // eliminó o lo desactivó mientras tanto, no se abre turno en él. El
        // candado espera a que termine quien lo esté eliminando.
        const [sigue] = await tx
          .select({ id: vehicles.id })
          .from(vehicles)
          .where(and(eq(vehicles.id, vehicle.id), eq(vehicles.active, true), isNull(vehicles.eliminadoAt)))
          .for('share');
        if (!sigue) throw new AppError('NOT_FOUND', `No hay un vehículo activo con placa ${vehicle.plate}`);
        await tx.insert(driverShifts).values({ id: shiftId, driverId, vehicleId: vehicle.id, fueraDeListado });
        await tx.update(drivers).set({ status: 'AVAILABLE' }).where(eq(drivers.id, driverId));
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError('DRIVER_BUSY', 'Ya hay un turno abierto para este conductor o vehículo');
      }
      throw error;
    }

    // Turno nuevo: si quedó guardado el anterior (ver `recordPosition`), se olvida.
    await this.redis.hdel(redisKeys.driverMeta(driverId), 'shiftId', 'shiftAt').catch(() => undefined);
    this.realtime.driverChanged(driverId);
    return { shiftId, plate: vehicle.plate, fueraDeListado };
  }

  /**
   * Los vehículos que la oficina le permite manejar (18/11/2026): los de
   * sus vínculos, del listado maestro o asignados en el panel, y activos.
   */
  async vehiculosPermitidos(driverId: string): Promise<{ id: string; plate: string; interno: string | null }[]> {
    return this.db
      .select({ id: vehicles.id, plate: vehicles.plate, interno: vehicles.internalNumber })
      .from(vehicleDrivers)
      .innerJoin(vehicles, eq(vehicles.id, vehicleDrivers.vehicleId))
      .where(and(eq(vehicleDrivers.driverId, driverId), eq(vehicles.active, true)))
      .orderBy(vehicles.internalNumber, vehicles.plate);
  }

  /**
   * Solo puede abrir turno en un vehículo permitido (18/11/2026).
   *
   * Antes bastaba con escribir cualquier placa activa: con la de un
   * compañero se le quitaba el carro y se trabajaba a su nombre. El mensaje
   * dice cuáles sí puede usar, para que un error de dedo no parezca un
   * bloqueo sin salida.
   */
  private async exigirPermitido(driverId: string, vehicleId: string, plate: string): Promise<void> {
    const permitidos = await this.vehiculosPermitidos(driverId);
    if (permitidos.some((v) => v.id === vehicleId)) return;
    const lista = permitidos.map((v) => v.plate).join(', ');
    throw new AppError(
      'VEHICLE_NOT_ALLOWED',
      permitidos.length
        ? `El móvil ${plate} no está entre tus vehículos permitidos. Puedes trabajar en: ${lista}. Si necesitas otro, llama a la oficina.`
        : 'No tienes vehículos asignados. Llama a la oficina para que te asignen uno.',
    );
  }

  /**
   * Cambiar de carro: el mismo conductor, con su misma sesión, pasa a otro
   * móvil (17/11/2026).
   *
   * Todo lo que puede fallar se comprueba ANTES de cerrar el turno actual:
   * la placa, la suspensión, la carrera propia y que el otro carro no esté
   * en una carrera con alguien. Si no, un error a medio camino dejaba al
   * conductor fuera de turno sin haber pedido salir.
   */
  async switchVehicle(
    driverId: string,
    plate: string,
  ): Promise<{ shiftId: string; plate: string; fueraDeListado: boolean }> {
    await this.exigirNoSuspendido(driverId);

    if (await this.tieneCarreraActiva(driverId)) {
      throw new AppError('DRIVER_BUSY', 'Termina la carrera antes de cambiar de carro.');
    }

    const [vehicle] = await this.db
      .select()
      .from(vehicles)
      .where(and(eq(vehicles.plate, plate.toUpperCase()), eq(vehicles.active, true)))
      .limit(1);
    if (!vehicle) throw new AppError('NOT_FOUND', `No hay un vehículo activo con placa ${plate}`);

    const actual = await this.openShiftOf(driverId);
    if (actual?.vehicleId === vehicle.id) {
      throw new AppError('VALIDATION_FAILED', `Ya estás en el móvil ${vehicle.plate}.`);
    }

    // Antes de cerrar nada: un carro no permitido no le cuesta el turno.
    await this.exigirPermitido(driverId, vehicle.id, vehicle.plate);
    await this.exigirDocumentosAlDia(driverId, vehicle);

    // Quien tenga ahora ese carro lo suelta, salvo que vaya en carrera.
    await this.relevar(vehicle.id, vehicle.plate, driverId);

    if (actual && !(await this.closeShift(driverId, undefined, 'cambio_de_carro'))) {
      // Tomó una carrera entre la comprobación de arriba y el cierre.
      throw new AppError('DRIVER_BUSY', 'Termina la carrera antes de cambiar de carro.');
    }
    return this.openShift(driverId, vehicle.plate);
  }

  /** La placa del turno abierto del conductor, o nulo si no tiene turno. */
  async placaDelTurno(driverId: string): Promise<string | null> {
    const [fila] = await this.db
      .select({ plate: vehicles.plate })
      .from(driverShifts)
      .innerJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .limit(1);
    return fila?.plate ?? null;
  }

  /**
   * Cambiar de conductor: quien entrega el celular sale de él (17/11/2026).
   *
   * Su turno se cierra —el carro queda libre para el que entra— y la sesión
   * del celular la revoca Identidad. Con una carrera asignada o en curso no
   * se puede: el carro y el cliente siguen siendo suyos.
   */
  async salirDelCelular(driverId: string): Promise<void> {
    if (await this.tieneCarreraActiva(driverId)) {
      throw new AppError('DRIVER_BUSY', 'Termina la carrera antes de cambiar de conductor.');
    }
    if ((await this.openShiftOf(driverId)) && !(await this.closeShift(driverId, undefined, 'cambio_de_conductor'))) {
      throw new AppError('DRIVER_BUSY', 'Termina la carrera antes de cambiar de conductor.');
    }
  }

  /**
   * Relevo: un carro lo manejan varios conductores —el titular y sus
   * relevadores— con la misma placa, y lo normal es que quien entrega el
   * carro olvide cerrar su turno en la PWA.
   *
   * Si el carro sigue con el turno abierto de otro, ese turno se cierra y el
   * que llega abre el suyo: el carro solo puede estar en una mano a la vez, y
   * la que manda es la de quien lo tiene ahora. La única excepción es una
   * carrera en curso: entonces el carro está ocupado de verdad y no se le
   * quita a nadie a mitad de camino.
   */
  private async relevar(vehicleId: string, plate: string, driverId: string): Promise<void> {
    const [otro] = await this.db
      .select({ driverId: driverShifts.driverId, name: drivers.name })
      .from(driverShifts)
      .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
      .where(and(eq(driverShifts.vehicleId, vehicleId), isNull(driverShifts.endedAt)))
      .limit(1);

    if (!otro || otro.driverId === driverId) return;

    if (await this.tieneCarreraActiva(otro.driverId)) {
      throw new AppError(
        'DRIVER_BUSY',
        `El móvil ${plate} está en una carrera con ${otro.name}. Cuando la termine, vuelve a intentarlo.`,
      );
    }

    if (!(await this.closeShift(otro.driverId, undefined, 'relevo'))) {
      // Tomó una carrera entre la comprobación de arriba y el cierre.
      throw new AppError(
        'DRIVER_BUSY',
        `El móvil ${plate} está en una carrera con ${otro.name}. Cuando la termine, vuelve a intentarlo.`,
      );
    }
    this.realtime.turnoCerrado(otro.driverId, `Otro conductor tomó el móvil ${plate}. Tu turno quedó cerrado.`);
  }

  /** Si tiene una carrera asignada, en el punto o en curso. */
  async tieneCarreraActiva(driverId: string): Promise<boolean> {
    const [fila] = await this.db
      .select({ id: rides.id })
      .from(rides)
      .where(and(eq(rides.driverId, driverId), inArray(rides.status, ACTIVE_RIDE_STATUSES)))
      .limit(1);
    return fila !== undefined;
  }

  /** Hasta cuándo está suspendido, o nulo si no lo está (o ya se cumplió). */
  async suspensionDe(driverId: string): Promise<Date | null> {
    const [fila] = await this.db
      .select({ hasta: drivers.suspendidoHasta })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    return fila?.hasta && sigueSuspendido(fila.hasta) ? fila.hasta : null;
  }

  /* ------------------------------------------------ documentos al día --- */

  /** Las reglas de los documentos: el bloqueo, los plazos y a quién se avisa. */
  async reglasDeDocumentos(): Promise<ReglasDeDocumentos> {
    const [regla] = await this.db.select().from(reglasDeFlota).where(eq(reglasDeFlota.id, 1)).limit(1);
    return {
      bloqueo: regla?.bloquearPorDocumentos ?? false,
      diasDeAviso: regla?.diasDeAviso?.length ? regla.diasDeAviso : [...DIAS_DE_AVISO_POR_DEFECTO],
      avisarAlConductor: regla?.avisarAlConductor ?? true,
      avisarALaOficina: regla?.avisarALaOficina ?? true,
    };
  }

  /** Si la empresa activó el bloqueo por documentos vencidos. */
  async bloqueoPorDocumentos(): Promise<boolean> {
    return (await this.reglasDeDocumentos()).bloqueo;
  }

  async fijarBloqueoPorDocumentos(activo: boolean): Promise<void> {
    await this.db
      .insert(reglasDeFlota)
      .values({ id: 1, bloquearPorDocumentos: activo })
      .onConflictDoUpdate({ target: reglasDeFlota.id, set: { bloquearPorDocumentos: activo, updatedAt: new Date() } });
  }

  /**
   * Los documentos del conductor con su fecha: su licencia y los papeles del
   * carro, más lo que la oficina haya agregado en «Qué se exige». Con turno
   * abierto, el carro del turno; sin turno, los que tiene permitidos, porque
   * todavía no se sabe en cuál va a salir.
   */
  async documentosDelConductor(driverId: string, soloEsteCarro?: string): Promise<DocumentoConFecha[]> {
    const [conductor] = await this.db
      .select({ licencia: drivers.licenseExpiresOn })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    if (!conductor) return [];

    const delTurno = soloEsteCarro ?? (await this.openShiftOf(driverId))?.vehicleId;
    const columnas = {
      id: vehicles.id,
      placa: vehicles.plate,
      soat: vehicles.soatExpiresOn,
      tecnomecanica: vehicles.rtoExpiresOn,
    };
    const carros = delTurno
      ? await this.db.select(columnas).from(vehicles).where(eq(vehicles.id, delTurno))
      : await this.db
          .select(columnas)
          .from(vehicleDrivers)
          .innerJoin(vehicles, eq(vehicles.id, vehicleDrivers.vehicleId))
          .where(and(eq(vehicleDrivers.driverId, driverId), eq(vehicles.active, true)));

    const lista: DocumentoConFecha[] = [
      { clave: 'licencia', nombre: 'Licencia de conducción', fecha: conductor.licencia, avisa: true, bloquea: true },
    ];
    for (const carro of carros) {
      const delCarro = { avisa: true, bloquea: true, placa: carro.placa, vehicleId: carro.id };
      lista.push(
        { clave: 'soat', nombre: 'SOAT', fecha: carro.soat, ...delCarro },
        { clave: 'tecnomecanica', nombre: 'Técnico-mecánica', fecha: carro.tecnomecanica, ...delCarro },
      );
    }

    // Los que agregó la oficina: del conductor y de esos carros.
    const idsDeCarros = carros.map((c) => c.id);
    const otros = await this.db
      .select({
        clave: tiposDeDocumento.clave,
        nombre: tiposDeDocumento.nombre,
        avisa: tiposDeDocumento.avisa,
        bloquea: tiposDeDocumento.bloquea,
        fecha: documentos.venceEl,
        vehicleId: documentos.vehicleId,
      })
      .from(documentos)
      .innerJoin(tiposDeDocumento, eq(tiposDeDocumento.id, documentos.tipoId))
      .where(
        and(
          eq(tiposDeDocumento.activo, true),
          eq(tiposDeDocumento.fijo, false),
          idsDeCarros.length
            ? or(eq(documentos.driverId, driverId), inArray(documentos.vehicleId, idsDeCarros))
            : eq(documentos.driverId, driverId),
        ),
      );
    const placaDe = new Map(carros.map((c) => [c.id, c.placa]));
    for (const d of otros) {
      lista.push({
        clave: d.clave,
        nombre: d.nombre,
        fecha: d.fecha,
        avisa: d.avisa,
        bloquea: d.bloquea,
        ...(d.vehicleId ? { vehicleId: d.vehicleId, placa: placaDe.get(d.vehicleId) } : {}),
      });
    }
    return lista;
  }

  /** Lo que el conductor tiene vencido o por vencer, lo vencido primero. */
  async avisosDeDocumentos(driverId: string, soloEsteCarro?: string): Promise<AvisoDeDocumento[]> {
    const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: ZONA_HORARIA_LOCAL }).format(new Date());
    const [lista, reglas] = await Promise.all([
      this.documentosDelConductor(driverId, soloEsteCarro),
      this.reglasDeDocumentos(),
    ]);
    return avisosDeLosDocumentos(hoy, lista, reglas.diasDeAviso);
  }

  /**
   * Las excepciones en pie que le sirven a este conductor: la suya y las de
   * sus carros. Una excepción vencida o retirada no cuenta.
   */
  async excepcionesVigentes(
    driverId: string,
    vehicleIds: string[],
  ): Promise<{ driver: Date | null; vehiculos: Map<string, Date> }> {
    const filas = await this.db
      .select({
        driverId: excepcionesDeDocumentos.driverId,
        vehicleId: excepcionesDeDocumentos.vehicleId,
        hasta: excepcionesDeDocumentos.hasta,
      })
      .from(excepcionesDeDocumentos)
      .where(
        and(
          isNull(excepcionesDeDocumentos.revokedAt),
          gt(excepcionesDeDocumentos.hasta, new Date()),
          vehicleIds.length
            ? or(eq(excepcionesDeDocumentos.driverId, driverId), inArray(excepcionesDeDocumentos.vehicleId, vehicleIds))
            : eq(excepcionesDeDocumentos.driverId, driverId),
        ),
      );
    const delConductor = filas.filter((f) => f.driverId).map((f) => f.hasta.getTime());
    const driver = delConductor.length ? new Date(Math.max(...delConductor)) : null;
    const vehiculos = new Map<string, Date>();
    for (const f of filas) {
      if (f.vehicleId) {
        const ya = vehiculos.get(f.vehicleId);
        vehiculos.set(f.vehicleId, !ya || f.hasta > ya ? f.hasta : ya);
      }
    }
    return { driver, vehiculos };
  }

  /**
   * De los avisos, los que de verdad le impiden trabajar: vencidos, que
   * bloquean y sin una excepción que los cubra. La excepción del conductor
   * cubre sus documentos; la del carro, los del carro.
   */
  async vencidosQueBloquean(avisos: AvisoDeDocumento[], driverId: string): Promise<AvisoDeDocumento[]> {
    const vencidos = avisos.filter((a) => a.vencido && a.bloqueaAlVencer);
    if (vencidos.length === 0) return [];
    const carros = [...new Set(vencidos.map((a) => a.vehicleId).filter((v): v is string => Boolean(v)))];
    const excepciones = await this.excepcionesVigentes(driverId, carros);
    return vencidos.filter((a) => (a.vehicleId ? !excepciones.vehiculos.has(a.vehicleId) : !excepciones.driver));
  }

  /** No deja abrir turno con documentos vencidos, si el bloqueo está activado. */
  private async exigirDocumentosAlDia(driverId: string, vehicle: { id: string }): Promise<void> {
    if (!(await this.bloqueoPorDocumentos())) return;
    const bloquean = await this.vencidosQueBloquean(await this.avisosDeDocumentos(driverId, vehicle.id), driverId);
    const vencidos = documentosVencidos(bloquean);
    if (vencidos) {
      throw new AppError(
        'DOCUMENTS_EXPIRED',
        `${vencidos} No puede abrir turno hasta renovarlo: lleve el documento nuevo a la oficina para que lo actualicen.`,
      );
    }
  }

  /** Lo que impide asignarle una carrera a mano por documentos; `null` si nada. */
  async impedimentoPorDocumentos(driverId: string): Promise<string | null> {
    if (!(await this.bloqueoPorDocumentos())) return null;
    return documentosVencidos(await this.vencidosQueBloquean(await this.avisosDeDocumentos(driverId), driverId));
  }

  /**
   * Los avisos tal como los ve el conductor en su aplicación (29/11/2026).
   *
   * Cada recordatorio queda anotado la primera vez que se le muestra —una
   * fila por documento, vencimiento y plazo—, y de ahí sale si ya lo cerró
   * con la X. Uno cerrado no vuelve a salir hasta el plazo siguiente; uno
   * vencido que le impide trabajar sale siempre, porque es la explicación de
   * por qué no puede iniciar turno.
   */
  async avisosParaElConductor(driverId: string): Promise<{
    avisos: (AvisoDeDocumento & { id: string; visto: boolean; bloquea: boolean })[];
    excepciones: ExcepcionVigente[];
  }> {
    const [avisos, reglas] = await Promise.all([this.avisosDeDocumentos(driverId), this.reglasDeDocumentos()]);
    const carros = [...new Set(avisos.map((a) => a.vehicleId).filter((v): v is string => Boolean(v)))];
    const vigentes = await this.excepcionesVigentes(driverId, carros);
    const excepciones: ExcepcionVigente[] = [];
    if (vigentes.driver) excepciones.push({ de: 'conductor', hasta: vigentes.driver });
    for (const [vehicleId, hasta] of vigentes.vehiculos) {
      excepciones.push({ de: 'vehiculo', placa: avisos.find((a) => a.vehicleId === vehicleId)?.placa, hasta });
    }
    const cubierto = (a: AvisoDeDocumento) => (a.vehicleId ? vigentes.vehiculos.has(a.vehicleId) : Boolean(vigentes.driver));
    const bloquea = (a: AvisoDeDocumento) => reglas.bloqueo && a.vencido && a.bloqueaAlVencer && !cubierto(a);

    if (avisos.length === 0) return { avisos: [], excepciones };
    if (!reglas.avisarAlConductor) {
      // Con el aviso al conductor apagado, igual se le dice lo que lo bloquea.
      return { avisos: avisos.filter(bloquea).map((a) => ({ ...a, id: '', visto: false, bloquea: true })), excepciones };
    }

    await this.db
      .insert(recordatoriosDeDocumentos)
      .values(
        avisos.map((a) => ({
          id: uuidv7(),
          driverId,
          clave: a.clase,
          vehicleId: a.vehicleId ?? null,
          venceEl: a.fecha,
          plazo: a.plazo,
        })),
      )
      .onConflictDoNothing();
    const anotados = await this.db
      .select({
        id: recordatoriosDeDocumentos.id,
        clave: recordatoriosDeDocumentos.clave,
        vehicleId: recordatoriosDeDocumentos.vehicleId,
        venceEl: recordatoriosDeDocumentos.venceEl,
        plazo: recordatoriosDeDocumentos.plazo,
        seenAt: recordatoriosDeDocumentos.seenAt,
      })
      .from(recordatoriosDeDocumentos)
      .where(eq(recordatoriosDeDocumentos.driverId, driverId));
    const llave = (clave: string, vehicleId: string | null | undefined, venceEl: string, plazo: number) =>
      `${clave}|${vehicleId ?? ''}|${venceEl}|${plazo}`;
    const porLlave = new Map(anotados.map((r) => [llave(r.clave, r.vehicleId, r.venceEl, r.plazo), r]));

    return {
      avisos: avisos.map((a) => {
        const fila = porLlave.get(llave(a.clase, a.vehicleId, a.fecha, a.plazo));
        return { ...a, id: fila?.id ?? '', visto: Boolean(fila?.seenAt), bloquea: bloquea(a) };
      }),
      excepciones,
    };
  }

  /** El conductor cerró un recordatorio con la X: queda como visto. */
  async marcarRecordatorioVisto(driverId: string, recordatorioId: string): Promise<void> {
    await this.db
      .update(recordatoriosDeDocumentos)
      .set({ seenAt: new Date() })
      .where(
        and(
          eq(recordatoriosDeDocumentos.id, recordatorioId),
          eq(recordatoriosDeDocumentos.driverId, driverId),
          isNull(recordatoriosDeDocumentos.seenAt),
        ),
      );
  }

  /* -------------------------------------------------- sanción automática --- */

  /**
   * Suspende al conductor por unos minutos (27/11/2026). Es la misma
   * suspensión de la oficina —mismas columnas, mismos efectos— pero corta y
   * puesta por el sistema; se levanta sola al cumplirse. Si ya tenía una
   * suspensión más larga, se respeta esa.
   */
  async sancionar(driverId: string, minutos: number, motivo: string): Promise<Date> {
    const hasta = new Date(Date.now() + minutos * 60_000);
    const actual = await this.suspensionDe(driverId);
    if (actual && actual.getTime() >= hasta.getTime()) return actual;
    await this.db
      .update(drivers)
      .set({ suspendidoHasta: hasta, motivoSuspension: motivo, updatedAt: new Date() })
      .where(eq(drivers.id, driverId));
    return hasta;
  }

  async exigirNoSuspendido(driverId: string): Promise<void> {
    const hasta = await this.suspensionDe(driverId);
    if (hasta) {
      throw new AppError(
        'DRIVER_SUSPENDED',
        `Estás suspendido hasta el ${finDeSuspension(hasta)}; para cualquier duda, llama a la oficina.`,
      );
    }
  }

  /**
   * `terminoEn`: cuándo terminó de verdad, si no es ahora. Lo usa el cierre
   * por inactividad (30/11/2026): el turno acaba en la última ubicación que
   * mandó, no veinte minutos después, para que las horas trabajadas sean
   * las reales.
   */
  /**
   * Devuelve si cerró (02/12/2026). Antes cerraba sin mirar: quien llamaba
   * comprobaba «no tiene carrera» en una consulta aparte y cerraba después,
   * y entre las dos el conductor podía aceptar una oferta (o la operadora
   * asignarle una). Quedaba con una carrera tomada y fuera de turno, sin
   * posición en el mapa. Ahora se bloquea al conductor y se vuelve a mirar
   * aquí dentro: si tiene carrera, no se toca nada y se devuelve falso.
   *
   * Orden de los bloqueos, siempre el mismo para que no se traben entre sí:
   * la aceptación bloquea la carrera y después al conductor; el cierre solo
   * al conductor (la carrera la lee sin bloquear).
   */
  async closeShift(driverId: string, terminoEn?: Date, cierre?: CierreDeTurno): Promise<boolean> {
    const retiradas = await this.db.transaction(async (tx) => {
      await tx.execute(sql`select id from drivers where id = ${driverId} for update`);
      const [activa] = await tx
        .select({ id: rides.id })
        .from(rides)
        .where(and(eq(rides.driverId, driverId), inArray(rides.status, ACTIVE_RIDE_STATUSES)))
        .limit(1);
      if (activa) return null;

      await tx
        .update(driverShifts)
        .set({ endedAt: terminoEn ?? new Date(), cierre: cierre ?? null })
        .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)));
      // Una pausa abierta termina con el turno.
      await tx
        .update(driverPauses)
        .set({ endedAt: terminoEn ?? new Date() })
        .where(and(eq(driverPauses.driverId, driverId), isNull(driverPauses.endedAt)));

      await tx.update(drivers).set({ status: 'OFF_SHIFT' }).where(eq(drivers.id, driverId));

      /*
       * Sus ofertas pendientes se retiran (17/11/2026): fuera de turno ya no
       * puede tomarlas, y antes le quedaban en pantalla. Solo las suyas: las
       * de los demás conductores para la misma carrera siguen vivas.
       */
      return tx
        .update(rideOffers)
        .set({ response: 'revoked', revokedAt: new Date() })
        .where(and(eq(rideOffers.driverId, driverId), eq(rideOffers.response, 'pending')))
        .returning({ rideId: rideOffers.rideId });
    });
    if (!retiradas) return false;
    for (const { rideId } of retiradas) this.realtime.retirarOfertaDe(driverId, rideId);
    // Quien cierra el turno de trabajo sale de la cola en la que estuviera (etapa 2).
    await this.turnos?.sacar(driverId, 'cerro_turno', { avisar: false });
    this.realtime.driverChanged(driverId);

    // Fuera de turno no se guarda posición: se borra la que hubiera (§9.2).
    // Si Redis falla aquí el turno ya quedó cerrado: se anota y no se
    // propaga, para que quien suspendió no reciba un error con la suspensión
    // ya guardada. La posición caduca sola.
    await this.olvidarPosicion(driverId).catch((error: unknown) =>
      this.logger.warn({ err: error, driverId }, 'No se borró la posición al cerrar el turno'),
    );
    return true;
  }

  /**
   * Vuelve a «disponible» al terminar o cancelarse su carrera, solo si de
   * verdad quedó libre (02/12/2026); sin turno abierto queda fuera de turno. Antes era un cambio de estado sin
   * condiciones: una cancelación que llegaba tarde liberaba a un conductor
   * que ya iba en otra carrera, y le empezaban a llegar ofertas.
   */
  async liberarSiQuedoLibre(driverId: string): Promise<boolean> {
    const resultado = await this.db.execute(sql`
      update drivers
         set status = case
           when exists (select 1 from driver_shifts s where s.driver_id = ${driverId} and s.ended_at is null)
             then 'AVAILABLE'::driver_status
           else 'OFF_SHIFT'::driver_status
         end
       where id = ${driverId}
         and status = 'ON_RIDE'
         and not exists (
           select 1 from rides r
            where r.driver_id = ${driverId}
              and r.status in ('ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS')
         )
    `);
    const cambio = (resultado.rowCount ?? 0) > 0;
    if (cambio) this.realtime.driverChanged(driverId);
    return cambio;
  }

  /**
   * Los que quedaron «en carrera» sin tener carrera (02/12/2026): la API se
   * cayó entre cerrar la carrera y liberarlos. No recibían ofertas ni podían
   * pausar. `margenSeg` deja pasar la liberación normal, que va justo después
   * de cerrar la carrera.
   */
  async enCarreraSinCarrera(margenSeg = 60): Promise<{ id: string; code: string }[]> {
    const resultado = await this.db.execute<{ id: string; code: string }>(sql`
      select d.id, d.code from drivers d
       where d.status = 'ON_RIDE'
         and not exists (
           select 1 from rides r
            where r.driver_id = d.id
              and (r.status in ('ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS')
                   or r.updated_at > now() - make_interval(secs => ${margenSeg}))
         )
    `);
    return resultado.rows;
  }

  /**
   * Por qué se le cerró el turno sin que él lo pidiera (30/11/2026). El
   * cierre por inactividad le pasa casi siempre con la aplicación cerrada o
   * el celular bloqueado: el aviso del socket no le llega, y al volver veía
   * «fuera de turno» sin explicación. Se guarda aquí y la aplicación lo
   * muestra al abrir; se borra cuando vuelve a abrir turno.
   */
  async anotarCierreAutomatico(driverId: string, motivo: string): Promise<void> {
    await this.redis.set(`turno:cierre:${driverId}`, motivo, 'EX', 12 * 60 * 60);
  }

  async cierreAutomaticoDe(driverId: string): Promise<string | null> {
    return this.redis.get(`turno:cierre:${driverId}`);
  }

  /** Quita su última posición de Redis: deja de aparecer en el mapa. */
  async olvidarPosicion(driverId: string): Promise<void> {
    await this.redis.zrem(redisKeys.driverPositions, driverId);
    await this.redis.del(redisKeys.driverMeta(driverId));
  }

  /**
   * Pausa y reanudación del turno.
   *
   * La pausa existía solo en el teléfono: la PWA se pintaba «En pausa» y no
   * se lo decía a nadie, así que el conductor seguía `AVAILABLE` en la base,
   * el despacho le seguía ofreciendo carreras y la siguiente recuperación de
   * estado le devolvía la pantalla a «esperando carrera».
   *
   * Va como UPDATE condicional y no como lectura-y-escritura a propósito. El
   * despacho pone `ON_RIDE` desde otro proceso; entre un `select` y un
   * `update` cabe perfectamente una asignación, y el conductor se quedaría
   * «en pausa» con una carrera asignada que nadie le mostraría. Al exigir el
   * estado de partida en el `where`, o la fila era la que creíamos o no se
   * toca nada.
   */
  async pauseShift(driverId: string): Promise<void> {
    const cambio = await this.cambiarEstadoDeTurno(driverId, 'AVAILABLE', 'PAUSED');
    // La pausa queda en la historia del turno (02/12/2026). Solo si de verdad
    // empezó ahora: un segundo toque no abre otra.
    if (cambio) {
      await this.anotarPausa(driverId).catch((error: unknown) =>
        this.logger.warn({ err: error, driverId }, 'No se anotó el inicio de la pausa'),
      );
    }

    /*
     * Las ofertas que tenía pendientes se le retiran (25/11/2026): antes
     * podía pausar con una oferta en pantalla y aceptarla igual. El
     * temporizador de cada oleada sigue su curso y, si era el último que la
     * tenía, escala al vencer.
     */
    const retiradas = await this.db
      .update(rideOffers)
      .set({ response: 'revoked', revokedAt: new Date() })
      .where(
        and(
          eq(rideOffers.driverId, driverId),
          eq(rideOffers.response, 'pending'),
          isNull(rideOffers.revokedAt),
        ),
      )
      .returning({ rideId: rideOffers.rideId });
    // Y se le quita de la pantalla, como al cerrar turno.
    for (const { rideId } of retiradas) this.realtime.retirarOfertaDe(driverId, rideId);
    // En pausa no se hace cola (etapa 2): al volver se enturna de nuevo.
    await this.turnos?.sacar(driverId, 'pausa', { avisar: false });
    this.realtime.driverChanged(driverId);
  }

  /**
   * Sanción automática por cancelar (03/12/2026): el turno sigue abierto y en
   * pausa; vuelve solo a «disponible» al cumplirse la hora. Si no tenía turno
   * abierto no hay nada que pausar.
   */
  async pausarPorSancion(driverId: string): Promise<void> {
    await this.pauseShift(driverId).catch((error: unknown) =>
      this.logger.warn({ err: error, driverId }, 'No se pausó el turno del sancionado'),
    );
  }

  /**
   * Cada minuto: los que cumplieron la sanción automática y siguen en pausa
   * con el turno abierto vuelven a «disponible» sin tocar nada (03/12/2026).
   * Se borra la suspensión cumplida para que una pausa suya de después no se
   * confunda con esta. La de la oficina (por días) cierra el turno y no entra
   * aquí.
   */
  async reactivarSancionesCumplidas(soloDe?: string): Promise<number> {
    // Con `soloDe`, solo ese conductor: lo usa `/me` (03/12/2026) para que la
    // app, que pregunta justo al cumplirse la hora, no lo vea todavía en
    // pausa mientras el barrido de cada minuto llega.
    const resultado = await this.db.execute<{ id: string; code: string }>(sql`
      update drivers d
         set status = 'AVAILABLE'::driver_status, suspendido_hasta = null, motivo_suspension = null, updated_at = now()
       where d.status = 'PAUSED'
         and d.suspendido_hasta is not null
         and d.suspendido_hasta <= now()
         and d.motivo_suspension like 'Automática:%'
         and (${soloDe ?? null}::uuid is null or d.id = ${soloDe ?? null}::uuid)
         and exists (select 1 from driver_shifts s where s.driver_id = d.id and s.ended_at is null)
         -- Solo si la pausa abierta es la de la sanción (03/12/2026): una
         -- marca vieja que quedó de otro día (turno cerrado antes de cumplirla)
         -- le quitaba al conductor su pausa de almuerzo y le mandaba ofertas.
         and exists (
           select 1 from driver_pauses p
            where p.driver_id = d.id and p.ended_at is null and p.started_at <= d.suspendido_hasta
         )
      returning d.id, d.code
    `);
    for (const { id, code } of resultado.rows) {
      await this.cerrarPausa(id).catch((error: unknown) =>
        this.logger.warn({ err: error, driverId: id }, 'No se anotó el fin de la pausa de la sanción'),
      );
      this.realtime.driverChanged(id);
      // Al teléfono también (12/12/2026): si la oficina la levantó antes de
      // tiempo, la aplicación seguía diciendo «Suspendido» hasta un minuto.
      this.realtime.turnoCambio(id);
      this.logger.log({ code }, 'Sanción cumplida: vuelve a estar disponible');
    }
    return resultado.rows.length;
  }

  async resumeShift(driverId: string): Promise<void> {
    // Suspendido con el turno abierto (sanción automática): espera la hora.
    await this.exigirNoSuspendido(driverId);
    await this.cambiarEstadoDeTurno(driverId, 'PAUSED', 'AVAILABLE');
    await this.cerrarPausa(driverId).catch((error: unknown) =>
      this.logger.warn({ err: error, driverId }, 'No se anotó el fin de la pausa'),
    );
    this.realtime.driverChanged(driverId);
  }

  private async anotarPausa(driverId: string): Promise<void> {
    const turno = await this.openShiftOf(driverId);
    if (!turno) return;
    // Si quedó alguna abierta (salió de la pausa por otro camino), se cierra aquí.
    await this.cerrarPausa(driverId);
    await this.db.insert(driverPauses).values({ id: uuidv7(), driverId, shiftId: turno.id });
  }

  /** Cierra la pausa abierta del conductor, si la hay. */
  async cerrarPausa(driverId: string): Promise<void> {
    await this.db
      .update(driverPauses)
      .set({ endedAt: new Date() })
      .where(and(eq(driverPauses.driverId, driverId), isNull(driverPauses.endedAt)));
  }

  private async cambiarEstadoDeTurno(
    driverId: string,
    desde: 'AVAILABLE' | 'PAUSED',
    hasta: 'AVAILABLE' | 'PAUSED',
  ): Promise<boolean> {
    const cambiadas = await this.db
      .update(drivers)
      .set({ status: hasta })
      .where(and(eq(drivers.id, driverId), eq(drivers.status, desde)))
      .returning({ id: drivers.id });

    if (cambiadas.length > 0) return true;

    /*
     * No cambió nada. Puede ser que ya estuviera en el estado pedido —dos
     * toques seguidos, o el reenvío de la cola al volver la señal— y eso no
     * es un error: el resultado es el que el conductor quería. Lo demás sí.
     */
    const [actual] = await this.db
      .select({ status: drivers.status })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);

    if (!actual) throw new AppError('NOT_FOUND', 'El conductor no existe');
    if (actual.status === hasta) return false;

    if (actual.status === 'ON_RIDE') {
      throw new AppError('DRIVER_BUSY', 'No se puede pausar con una carrera en curso');
    }

    throw new AppError('DRIVER_OFF_SHIFT', 'No hay un turno abierto para pausar');
  }

  /**
   * Turno abierto del conductor, si lo hay.
   *
   * Lo necesita la PWA al arrancar: sin esto, un conductor cuyo turno quedó
   * abierto —app reinstalada, celular cambiado— ve la pantalla de «fuera de
   * turno» y al intentar abrirlo choca contra el índice único, sin salida.
   */
  async currentShift(
    driverId: string,
  ): Promise<{ shiftId: string; plate: string; startedAt: Date; paused: boolean } | null> {
    const [shift] = await this.db
      .select({
        shiftId: driverShifts.id,
        plate: vehicles.plate,
        startedAt: driverShifts.startedAt,
        status: drivers.status,
      })
      .from(driverShifts)
      .innerJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .limit(1);

    if (!shift) return null;

    // La pausa viaja con el turno porque es justo cuando importa: al abrir la
    // aplicación hay que devolver al conductor a la pantalla que dejó, no a
    // «esperando carrera».
    const { status, ...resto } = shift;
    return { ...resto, paused: status === 'PAUSED' };
  }

  /**
   * Carreras que el conductor lleva hoy. Hoy en Paipa: la base corre en UTC,
   * y a las siete de la tarde allí ya es el día siguiente.
   */
  async todayTotals(driverId: string): Promise<{ rides: number }> {
    const result = await this.db.execute<{ rides: number }>(sql`
      select count(*)::int as rides
        from rides
       where driver_id = ${driverId}
         and status = 'COMPLETED'
         and finished_at >= date_trunc('day', now() at time zone 'America/Bogota') at time zone 'America/Bogota'
    `);

    return result.rows[0] ?? { rides: 0 };
  }

  /** Si el conductor tiene un turno abierto. */
  async tieneTurnoAbierto(driverId: string): Promise<boolean> {
    return (await this.openShiftOf(driverId)) !== null;
  }

  private async openShiftOf(driverId: string): Promise<{ id: string; vehicleId: string } | null> {
    const [shift] = await this.db
      .select({ id: driverShifts.id, vehicleId: driverShifts.vehicleId })
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .limit(1);
    return shift ?? null;
  }

  /* ----------------------------------------------------------- posición */

  /**
   * Registra la posición del conductor.
   *
   * Solo con turno abierto (§9.2). Redis guarda la última, que es la que
   * usan el panel y el despacho; a Postgres se muestrea a la cadencia de
   * `POSITION_SAMPLE_*`, que es la que fija el tamaño del histórico (§6).
   * Andando se guarda además un punto cada `POSITION_SAMPLE_DISTANCE_METERS`
   * (02/12/2026), para que la línea del rastreo siga la calle: ver `tocaGuardar`.
   *
   * El muestreo NO sigue a la cadencia de envío. La PWA manda cada dos
   * segundos para que el mapa de la oficina vaya en vivo, y si cada envío
   * se guardara, `driver_positions` crecería quince veces: 62 taxis en un
   * turno de doce horas pasarían de unas 90.000 filas al día a 1,3 millones.
   */
  async recordPosition(
    driverId: string,
    point: Point,
    options: { rideId?: string; accuracyMeters?: number } = {},
  ): Promise<void> {
    const now = Date.now();
    const metaKey = redisKeys.driverMeta(driverId);

    /*
     * El turno abierto se recuerda un minuto en el mismo hash (03/12/2026).
     * Antes se consultaba en Postgres en cada posición —unas 31 por segundo
     * con la flota en turno— para un dato que cambia dos veces al día. Cerrar
     * el turno borra el hash (`olvidarPosicion`) y abrirlo quita el turno
     * guardado, así que no se cuela un punto en un turno que ya no es el suyo;
     * el minuto es la red por si algo de eso fallara.
     */
    const [turnoGuardado, turnoLeidoEn, sampledAt, sampledLat, sampledLng, anterior, latAntes, lngAntes] = await this.redis.hmget(
      metaKey,
      'shiftId',
      'shiftAt',
      'sampledAt',
      'sampledLat',
      'sampledLng',
      'at',
      'lat',
      'lng',
    );
    // Hacia dónde va, para el carro del mapa de los conductores (12/12/2026).
    // Solo si se movió de verdad: parado, el GPS tiembla y lo haría girar.
    const desde = latAntes && lngAntes ? { lat: Number(latAntes), lng: Number(lngAntes) } : null;
    const rumbo =
      desde && haversineKm(desde, point) * 1000 >= MOVIMIENTO_PARA_RUMBO_M ? rumboEntre(desde, point) : null;
    let shiftId = turnoGuardado && now - Number(turnoLeidoEn ?? 0) < TURNO_EN_CACHE_MS ? turnoGuardado : null;
    const turnoLeido = !shiftId;
    if (!shiftId) {
      const shift = await this.openShiftOf(driverId);
      if (!shift) throw new AppError('DRIVER_OFF_SHIFT', 'No se registra GPS sin turno abierto');
      shiftId = shift.id;
    }

    await this.redis
      .multi()
      .geoadd(redisKeys.driverPositions, point.lng, point.lat, driverId)
      // `lat` y `lng` tal como los mandó el teléfono (02/12/2026): Redis GEO
      // redondea lo que guarda (unos 60 cm) y con eso un taxi parado en el
      // borde del radio de una ronda entraba unas veces sí y otras no.
      .hset(metaKey, {
        at: String(now),
        rideId: options.rideId ?? '',
        lat: String(point.lat),
        lng: String(point.lng),
        ...(rumbo != null ? { rumbo: String(rumbo) } : {}),
        ...(turnoLeido ? { shiftId, shiftAt: String(now) } : {}),
        // El último hueco sin señal (03/12/2026): ver `pisoDeEtapa`.
        ...(anterior && now - Number(anterior) > HUECO_SIN_SENAL_MS
          ? { huecoDesde: anterior, huecoHasta: String(now) }
          : {}),
      })
      /*
       * La clave caduca sola, por si el proceso no se entera de que el turno
       * terminó. Eran 15 minutos, y eso hacía de tope escondido: pasado ese
       * tiempo el conductor dejaba de recibir ofertas aunque «Ubicación
       * vieja» dijera 30, y el panel dejaba de marcarlo «Sin señal de GPS»
       * (30/11/2026). Ahora dura más que el tope más largo que se puede
       * poner (240 min); quien decide es el ajuste, y el cierre por
       * inactividad la borra al cerrar el turno.
       */
      .expire(metaKey, 5 * 60 * 60)
      .exec();

    const sampleEverySeconds = options.rideId
      ? this.env.POSITION_SAMPLE_RIDE_SECONDS
      : this.env.POSITION_SAMPLE_IDLE_SECONDS;
    // Sin el punto guardado (una clave de antes del cambio) cuenta solo el tiempo, como antes.
    const ultima =
      sampledAt && sampledLat && sampledLng
        ? { t: Number(sampledAt), lat: Number(sampledLat), lng: Number(sampledLng) }
        : null;

    if (
      (!ultima && now - Number(sampledAt ?? 0) >= sampleEverySeconds * 1000) ||
      (ultima &&
        tocaGuardar({
          ahora: now,
          punto: point,
          precision: options.accuracyMeters,
          ultima,
          cadaSegundos: sampleEverySeconds,
          cadaMetros: this.env.POSITION_SAMPLE_DISTANCE_METERS,
        }))
    ) {
      await this.redis.hset(metaKey, { sampledAt: String(now), sampledLat: String(point.lat), sampledLng: String(point.lng) });
      await this.db.insert(driverPositions).values({
        id: uuidv7(),
        driverId,
        shiftId,
        lat: point.lat,
        lng: point.lng,
        accuracyMeters: options.accuracyMeters,
        rideId: options.rideId,
      });
    }

    // Si está enturnado, se mira si sigue en su cola (etapa 2). No frena la ubicación.
    if (this.turnos && !options.rideId) {
      await this.turnos
        .alMoverse(driverId, point)
        .catch((error: unknown) => this.logger.warn({ err: error, driverId }, 'No se revisó la cola con la ubicación'));
    }
  }

  /** Tiene una emergencia abierta: no se le ofrece, no se le asigna y no se le sanciona. */
  async enEmergencia(driverId: string): Promise<boolean> {
    const [fila] = await this.db.select({ si: drivers.enEmergencia }).from(drivers).where(eq(drivers.id, driverId)).limit(1);
    return fila?.si === true;
  }

  /**
   * Todos los que pueden recibir una carrera ahora, con dónde están (etapa
   * 2): disponibles, en turno, sin suspensión, con los documentos al día y
   * con lo que la carrera exige. El despacho por turnos decide con esta
   * lista a quién le toca; va en dos idas, una a la base y una a Redis, sin
   * importar cuántos sean.
   */
  async libresParaDespacho(vehicleType: VehicleType, exige: ExigenciasDeCarrera = {}): Promise<LibreParaDespacho[]> {
    const filas = await this.db
      .select({ driverId: drivers.id, name: drivers.name, code: drivers.code })
      .from(drivers)
      .innerJoin(driverShifts, and(eq(driverShifts.driverId, drivers.id), isNull(driverShifts.endedAt)))
      .innerJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      .where(
        and(
          eq(drivers.status, 'AVAILABLE'),
          eq(drivers.active, true),
          noSuspendido,
          sinEmergencia,
          documentosAlDia,
          ...cumpleLasExigencias(exige),
          eq(vehicles.active, true),
          inArray(vehicles.type, [...VEHICULOS_QUE_ATIENDEN[vehicleType]]),
        ),
      );
    if (filas.length === 0) return [];
    const lectura = this.redis.pipeline();
    for (const f of filas) lectura.hmget(redisKeys.driverMeta(f.driverId), 'lat', 'lng', 'at');
    const metas = (await lectura.exec()) ?? [];
    const ahora = Date.now();
    return filas.map((f, i) => {
      const [lat, lng, at] = (metas[i]?.[1] as (string | null)[] | undefined) ?? [];
      const punto = lat && lng ? { lat: Number(lat), lng: Number(lng) } : null;
      const valido = punto !== null && Number.isFinite(punto.lat) && Number.isFinite(punto.lng);
      return {
        ...f,
        point: valido ? punto : null,
        edadSeg: at ? Math.max(0, Math.round((ahora - Number(at)) / 1000)) : null,
      };
    });
  }

  /**
   * Desde cuándo se puede fechar una etapa que llega con `haceSeg`
   * (03/12/2026): desde la última ubicación que llegó de este conductor, o,
   * si acaba de volver de un hueco sin señal, desde que empezó ese hueco. Al
   * volver la señal la ubicación llega antes que las etapas guardadas; medir
   * con esa ubicación recortaba justo las etapas hechas sin señal.
   * `null` si no se sabe nada de su posición.
   */
  async pisoDeEtapa(driverId: string): Promise<number | null> {
    const [at, huecoDesde, huecoHasta] = await this.redis.hmget(
      redisKeys.driverMeta(driverId),
      'at',
      'huecoDesde',
      'huecoHasta',
    );
    if (!at) return null;
    if (huecoDesde && huecoHasta && Date.now() - Number(huecoHasta) <= HUECO_RECIENTE_MS) {
      return Number(huecoDesde);
    }
    return Number(at);
  }

  /**
   * La PWA avisa cuando el conductor sale de ella y cuando vuelve
   * (04/12/2026). Una PWA no puede leer el GPS tapada, así que el panel
   * marcaba «Sin señal de GPS» a quien solo había abierto WhatsApp; con esto
   * dice «App en segundo plano». El APK no lo usa: sigue mandando la
   * ubicación en segundo plano.
   *
   * Se guarda en el mismo hash de la posición, que se borra al cerrar el
   * turno. Sin hash (todavía sin ninguna posición) no se marca nada, para no
   * dejar una clave sin caducidad.
   */
  async marcarPantalla(driverId: string, visible: boolean): Promise<void> {
    const clave = redisKeys.driverMeta(driverId);
    if (visible) {
      await this.redis.hdel(clave, 'fondoDesde');
      return;
    }
    if (!(await this.redis.exists(clave))) return;
    await this.redis.hset(clave, { fondoDesde: String(Date.now()) });
  }

  /** Antigüedad en segundos de la última posición conocida. */
  async positionAgeSeconds(driverId: string): Promise<number | null> {
    const at = await this.redis.hget(redisKeys.driverMeta(driverId), 'at');
    if (!at) return null;
    return Math.round((Date.now() - Number(at)) / 1000);
  }

  /* --------------------------------------------------------- candidatos */

  /**
   * Candidatos para una oleada (§5.2).
   *
   * Dos pasos a propósito: Redis responde «quién está cerca» en milisegundos,
   * y Postgres decide «quién puede» con los datos que mandan (estado, tipo de
   * vehículo, turno). Hacerlo al revés obligaría a recorrer toda la flota.
   */
  /**
   * Con `exige`, solo los que reciben ese medio de pago y prestan ese
   * servicio: es un filtro más, como el tipo de vehículo, y no cambia las
   * oleadas ni sus radios por zona.
   */
  async findCandidates(
    pickup: Point,
    radiusKm: number,
    vehicleType: VehicleType,
    limit: number,
    exclude: string[] = [],
    exige: ExigenciasDeCarrera = {},
    /**
     * Deja fuera a quien lleva más de estos segundos sin reportar posición.
     * Siempre viene: el tope de seguridad de los ajustes del despacho (30 min
     * de fábrica) vale para todas las rondas, y la ronda 1 pide además el
     * suyo, más corto (`POSITION_OLEADA1_MAX_AGE_SECONDS`), porque es la de
     * «el que está a pocas cuadras».
     */
    edadMaximaSeg?: number,
  ): Promise<Candidate[]> {
    const nearby = (await this.redis.geosearch(
      redisKeys.driverPositions,
      'FROMLONLAT',
      pickup.lng,
      pickup.lat,
      'BYRADIUS',
      // Con diez metros de holgura: quién entra de verdad se decide abajo con
      // las coordenadas exactas, no con el redondeo de Redis (02/12/2026).
      radiusKm + 0.01,
      'km',
      'ASC',
      'WITHDIST',
      /*
       * Se pide de sobra, y no poco: en el conjunto están TODOS los que
       * tienen turno abierto, también los ocupados y los que están en pausa.
       * Con «los 20 más cercanos», en hora pico esos veinte podían estar
       * todos en carrera y la búsqueda decía «no hay nadie» habiendo taxis
       * libres un poco más allá (26/11/2026). El filtro de Postgres decide
       * después quién puede.
       */
      'COUNT',
      Math.max(limit * 8, 1000),
    )) as [string, string][];

    const excluded = new Set(exclude);
    const distanceByDriver = new Map<string, number>();
    for (const entry of nearby) {
      const [driverId, distance] = entry;
      if (!excluded.has(driverId)) distanceByDriver.set(driverId, Number(distance));
    }

    if (distanceByDriver.size === 0) return [];

    const ids = [...distanceByDriver.keys()];

    const rows = await this.db
      .select({
        driverId: drivers.id,
        name: drivers.name,
        code: drivers.code,
        vehicleId: vehicles.id,
        plate: vehicles.plate,
      })
      .from(drivers)
      .innerJoin(driverShifts, and(eq(driverShifts.driverId, drivers.id), isNull(driverShifts.endedAt)))
      .innerJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      .where(
        and(
          inArray(drivers.id, ids),
          eq(drivers.status, 'AVAILABLE'),
          eq(drivers.active, true),
          noSuspendido,
          sinEmergencia,
          documentosAlDia,
          ...cumpleLasExigencias(exige),
          eq(vehicles.active, true),
          inArray(vehicles.type, [...VEHICULOS_QUE_ATIENDEN[vehicleType]]),
        ),
      );

    const zone = this.zonesService.masCercana(pickup)?.zona;
    const tortuosity = zone?.tortuosity ?? 1.5;

    /*
     * Dos montones: posición reciente y posición vieja. Entran los dos.
     *
     * Una posición vieja sirve menos para prometer un ETA (§5.2), así que si
     * el cupo de la oleada no alcanza para todos, los recientes van primero.
     * Pero no se descarta a nadie que esté en el radio: la PWA no puede
     * reportar con el teléfono bloqueado —Android congela la pestaña—, y un
     * conductor en turno y disponible no puede quedarse sin la carrera por
     * haber guardado el celular. El aviso le llega igual (Web Push funciona
     * con la aplicación cerrada) y él decide si le sirve.
     *
     * Antes, habiendo un solo conductor con GPS reciente, los demás se
     * descartaban. En la prueba de producción del 3 de noviembre, con cuatro
     * taxis en el mismo punto, la oleada 2 avisó a uno solo y la 3 a los
     * otros tres: los que tenían el teléfono bloqueado.
     *
     * La distancia sale del GEOSEARCH, o sea de esa última posición
     * guardada: es la mejor que hay, no una inventada.
     */
    const candidates: Candidate[] = [];
    const conPosicionVieja: Candidate[] = [];

    for (const row of rows) {
      // La distancia, con el punto exacto que mandó el teléfono. Si el
      // conductor reportó antes de que se guardara (no trae lat/lng), vale
      // la de Redis, como siempre.
      const [latExacta, lngExacta] = await this.redis.hmget(redisKeys.driverMeta(row.driverId), 'lat', 'lng');
      const exacta =
        latExacta && lngExacta && Number.isFinite(Number(latExacta)) && Number.isFinite(Number(lngExacta))
          ? haversineKm(pickup, { lat: Number(latExacta), lng: Number(lngExacta) })
          : null;
      const distanceKm = exacta ?? distanceByDriver.get(row.driverId) ?? 0;
      if (distanceKm > radiusKm) continue;
      const candidate: Candidate = {
        driverId: row.driverId,
        name: row.name,
        code: row.code,
        vehicleId: row.vehicleId,
        plate: row.plate,
        distanceKm: Math.round(distanceKm * 100) / 100,
        etaMinutes: estimateEtaMinutes(distanceKm, tortuosity),
      };

      const age = await this.positionAgeSeconds(row.driverId);
      const reciente = age !== null && age <= this.env.POSITION_MAX_AGE_SECONDS;
      if (!reciente && edadMaximaSeg !== undefined && (age === null || age > edadMaximaSeg)) continue;
      (reciente ? candidates : conPosicionVieja).push(candidate);
    }

    if (conPosicionVieja.length > 0) {
      // Queda en el registro: el ETA de esos conductores vale menos de lo normal.
      this.logger.log(
        {
          conPosicionVieja: conPosicionVieja.length,
          maxEdadSegundos: this.env.POSITION_MAX_AGE_SECONDS,
        },
        'Candidatos con la última posición conocida',
      );
    }

    // Se ordena por ETA, no por distancia: en vereda, dos kilómetros de
    // destapado pesan más que tres de pavimento.
    const porEta = (a: Candidate, b: Candidate) => a.etaMinutes - b.etaMinutes;
    return [...candidates.sort(porEta), ...conPosicionVieja.sort(porEta)].slice(0, limit);
  }

  /**
   * Los taxis conectados, para el mapa de la aplicación del conductor
   * (12/12/2026). Todos los que tienen turno abierto, libres u ocupados; los
   * de pausa no. Sin nombre, código ni placa: solo dónde están, hacia dónde
   * van y en qué andan. Los de prueba solo los ve otro de prueba.
   */
  async mapaDeTaxis(driverId: string): Promise<MapaDeTaxis> {
    const [yo] = await this.db
      .select({ esPrueba: drivers.esPrueba })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    const filas = await this.db
      .select({ id: drivers.id, status: drivers.status })
      .from(drivers)
      .innerJoin(driverShifts, and(eq(driverShifts.driverId, drivers.id), isNull(driverShifts.endedAt)))
      .where(
        and(
          inArray(drivers.status, ['AVAILABLE', 'ON_RIDE']),
          eq(drivers.active, true),
          isNull(drivers.eliminadoAt),
          eq(drivers.esPrueba, yo?.esPrueba === true),
        ),
      );
    const ids = [...new Set([driverId, ...filas.map((f) => f.id)])];
    const pipeline = this.redis.pipeline();
    for (const id of ids) pipeline.hmget(redisKeys.driverMeta(id), 'at', 'lat', 'lng', 'rumbo');
    const metas = (await pipeline.exec()) ?? [];
    const donde = new Map<string, { lat: number; lng: number; rumbo: number | null }>();
    const ahora = Date.now();
    ids.forEach((id, i) => {
      const [at, lat, lng, rumbo] = (metas[i]?.[1] as (string | null)[] | undefined) ?? [];
      if (!at || !lat || !lng || ahora - Number(at) > POSICION_VIGENTE_MS) return;
      donde.set(id, { lat: Number(lat), lng: Number(lng), rumbo: rumbo != null ? Number(rumbo) : null });
    });

    const enCarrera = filas.filter((f) => f.status === 'ON_RIDE' && f.id !== driverId).map((f) => f.id);
    const carreras = enCarrera.length
      ? await this.db
          .select({ driverId: rides.driverId, status: rides.status })
          .from(rides)
          .where(and(inArray(rides.driverId, enCarrera), inArray(rides.status, ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'])))
      : [];
    const carreraDe = new Map<string, RideStatus>(carreras.map((c) => [c.driverId!, c.status as RideStatus]));

    const dia = new Date().toLocaleDateString('en-CA', { timeZone: ZONA_HORARIA_LOCAL });
    const taxis: TaxiEnElMapa[] = [];
    for (const f of filas) {
      const p = donde.get(f.id);
      if (f.id === driverId || !p) continue;
      taxis.push({ id: idDelDia(f.id, dia), ...p, estado: estadoEnElMapa(f.status === 'ON_RIDE' ? carreraDe.get(f.id) ?? 'ASSIGNED' : null) });
    }
    return { yo: donde.get(driverId) ?? null, taxis };
  }

  /**
   * Flota completa con la posición en vivo, para el mapa del panel.
   *
   * Las posiciones se piden a Redis en un solo `GEOPOS` en vez de una
   * consulta por conductor: con 62 taxis la diferencia entre una ida y 62 es
   * la que se nota en el refresco del mapa.
   */
  async listWithPositions(): Promise<DriverWithPosition[]> {
    const rows = await this.db
      .select({
        id: drivers.id,
        code: drivers.code,
        name: drivers.name,
        phone: drivers.phone,
        licenseExpiresOn: drivers.licenseExpiresOn,
        licenseRestriction: drivers.licenseRestriction,
        tieneCedula: sql<boolean>`${drivers.documentHash} is not null`,
        codigoDeAccesoEn: drivers.accessCodeAt,
        codigoDeAccesoPor: drivers.accessCodeBy,
        extra: drivers.extra,
        status: drivers.status,
        active: drivers.active,
        esPrueba: drivers.esPrueba,
        aceptaPagoElectronico: drivers.aceptaPagoElectronico,
        capacidades: drivers.capacidades,
        suspendidoHasta: drivers.suspendidoHasta,
        motivoSuspension: drivers.motivoSuspension,
        shiftStartedAt: driverShifts.startedAt,
        fueraDeListado: driverShifts.fueraDeListado,
        plate: vehicles.plate,
        vehicleType: vehicles.type,
        capacity: vehicles.capacity,
        vehicleActive: vehicles.active,
      })
      .from(drivers)
      .leftJoin(driverShifts, and(eq(driverShifts.driverId, drivers.id), isNull(driverShifts.endedAt)))
      .leftJoin(vehicles, eq(vehicles.id, driverShifts.vehicleId))
      // Los eliminados solo siguen existiendo para su historial.
      .where(isNull(drivers.eliminadoAt))
      .orderBy(drivers.code);

    if (rows.length === 0) return [];

    const ids = rows.map((row) => row.id);
    const positions = await this.redis.geopos(redisKeys.driverPositions, ...ids);

    // Un pipeline para las antigüedades: igual que arriba, una ida en vez de
    // una por conductor.
    const pipeline = this.redis.pipeline();
    for (const id of ids) pipeline.hmget(redisKeys.driverMeta(id), 'at', 'fondoDesde');
    const ages = await pipeline.exec();

    /*
     * Qué conductores tienen celular vivo.
     *
     * El panel lo daba por cierto siempre —estaba escrito a mano como `true`
     * en su mapeador—, así que la alerta «dispositivo sin registrar» no se
     * encendía nunca y la ficha decía «Sí» incluso para alguien a quien le
     * acababan de revocar el teléfono. Una consulta más, en vez de una por
     * conductor.
     */
    const conDispositivo = await this.db
      .selectDistinct({ driverId: driverDevices.driverId })
      .from(driverDevices)
      .where(and(inArray(driverDevices.driverId, ids), isNull(driverDevices.revokedAt)));
    const registrados = new Set(conDispositivo.map((row) => row.driverId));

    // Los móviles de cada uno, del listado maestro: una consulta para todos.
    const vinculos = await this.db
      .select({
        driverId: vehicleDrivers.driverId,
        vehicleId: vehicleDrivers.vehicleId,
        role: vehicleDrivers.role,
        origen: vehicleDrivers.origen,
        internalNumber: vehicles.internalNumber,
        plate: vehicles.plate,
        brand: vehicles.brand,
        modelYear: vehicles.modelYear,
        active: vehicles.active,
      })
      .from(vehicleDrivers)
      .innerJoin(vehicles, eq(vehicles.id, vehicleDrivers.vehicleId))
      .where(inArray(vehicleDrivers.driverId, ids))
      .orderBy(vehicles.internalNumber);
    const movilesDe = new Map<string, MovilVinculado[]>();
    for (const { driverId, ...movil } of vinculos) {
      movilesDe.set(driverId, [...(movilesDe.get(driverId) ?? []), movil]);
    }

    /*
     * Lo primero que se le vence a cada uno (29/11/2026): su licencia, los
     * papeles de los carros que maneja y lo que la oficina haya agregado en
     * «Qué se exige». Con esa sola fecha la tabla de Flota pinta la columna
     * «Papeles» sin pedir la ficha de cada conductor.
     */
    const vencimientos = await this.db.execute<{ id: string; vence: string | null; sin_fechas: boolean }>(sql`
      select d.id, min(x.vence)::text as vence,
        -- Algún móvil activo suyo sin fecha de SOAT o de técnico-mecánica (07/12/2026).
        exists (
          select 1 from vehicle_drivers vd join vehicles v on v.id = vd.vehicle_id
          where vd.driver_id = d.id and v.active and v.eliminado_at is null
            and (v.soat_expires_on is null or v.rto_expires_on is null)
        ) as sin_fechas
      from drivers d
      left join lateral (
        select d.license_expires_on as vence
        union all
        select least(v.soat_expires_on, v.rto_expires_on)
          from vehicle_drivers vd join vehicles v on v.id = vd.vehicle_id
          where vd.driver_id = d.id and v.active
        union all
        select doc.vence_el
          from documents doc join document_types t on t.id = doc.type_id and t.activo
          where doc.driver_id = d.id
        union all
        select doc.vence_el
          from documents doc
          join document_types t on t.id = doc.type_id and t.activo
          join vehicle_drivers vd on vd.vehicle_id = doc.vehicle_id
          join vehicles v on v.id = vd.vehicle_id and v.active
          where vd.driver_id = d.id
      ) x on true
      where d.eliminado_at is null
      group by d.id
    `);
    const venceDe = new Map(vencimientos.rows.map((f) => [f.id, f.vence]));
    const sinFechas = new Set(vencimientos.rows.filter((f) => f.sin_fechas).map((f) => f.id));

    const now = Date.now();

    return rows.map(({ suspendidoHasta, motivoSuspension, ...row }, index) => {
      const position = positions[index];
      const [recordedAt, fondoDesde] = (ages?.[index]?.[1] as (string | null)[] | null | undefined) ?? [];
      // Una suspensión cumplida no se manda: para el panel ya no existe.
      const suspendido = suspendidoHasta && sigueSuspendido(suspendidoHasta) ? suspendidoHasta : undefined;

      return {
        ...row,
        suspendidoHasta: suspendido,
        motivoSuspension: suspendido ? (motivoSuspension ?? undefined) : undefined,
        moviles: movilesDe.get(row.id) ?? [],
        papelesVence: venceDe.get(row.id) ?? null,
        movilSinFechas: sinFechas.has(row.id),
        deviceRegistered: registrados.has(row.id),
        position:
          position && position[0] && position[1]
            ? { lat: Number(position[1]), lng: Number(position[0]) }
            : undefined,
        positionAgeSeconds: recordedAt ? Math.round((now - Number(recordedAt)) / 1000) : undefined,
        /*
         * Solo si después de salir no llegó otra posición: una que llegue
         * más tarde (con margen para la que iba en camino al taparse) quiere
         * decir que volvió aunque el aviso de vuelta se haya perdido.
         */
        appEnSegundoPlano: Boolean(
          fondoDesde && (!recordedAt || Number(fondoDesde) >= Number(recordedAt) - MARGEN_SEGUNDO_PLANO_MS),
        ),
      };
    });
  }

  async setStatus(driverId: string, status: 'AVAILABLE' | 'ON_RIDE' | 'PAUSED'): Promise<void> {
    await this.db.update(drivers).set({ status }).where(eq(drivers.id, driverId));
  }
}

/** Por qué se cerró un turno; queda en `driver_shifts.cierre`. */
export type CierreDeTurno = import('@tax/shared').CierreDeTurno;
