import { capacidadesValidas, esMedioElectronico, type Capacidad } from '@tax/shared';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { CampoExtra, VehicleType } from '@tax/shared';
import {
  ACTIVE_RIDE_STATUSES,
  MAX_CAMPOS_EXTRA,
  finDeSuspension,
  sigueSuspendido,
  valorDeCampoExtraValido,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import {
  camposExtra,
  codigosRetirados,
  driverDevices,
  driverPositions,
  drivers,
  driverShifts,
  rideOffers,
  rides,
  vehicleDrivers,
  vehicles,
} from '../../db/schema';
import { AppError } from '../../common/problem';
import { isUniqueViolation } from '../../common/pg-errors';
import { documentHash, encryptColumn, generarCodigoDeAcceso, hashSecret } from '../../common/crypto';
import { loadEnv } from '../../config/env';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { esperarTurnoDeVinculos } from './turno-de-vinculos';
import { AuditService } from '../audit/audit.service';
import { FleetService } from './fleet.service';

/**
 * Alta y mantenimiento de la flota desde la oficina (§6, §8.1).
 *
 * Hasta aquí los conductores solo se podían crear por terminal, lo que sirve
 * para arrancar con cinco y no para que la oficina opere sola con sesenta y
 * dos. Esto es lo mismo, pero con la sesión del administrador detrás y, sobre
 * todo, dejando rastro: dar de alta a una persona, cambiarle el PIN o
 * revocarle el celular son operaciones sobre datos de personas y tienen que
 * poder demostrarse después.
 *
 * El PIN nunca viaja de vuelta salvo en el momento de generarlo. No hay
 * «ver PIN»: en la base solo existe su hash Argon2, así que la única opción
 * cuando un conductor lo olvida es generarle otro.
 */

export interface AdminActor {
  /** Ausente cuando la operación viene del servidor y no de una persona. */
  id?: string;
  name: string;
  role: string;
  ip?: string;
}

export interface NuevoConductor {
  code: string;
  name: string;
  phone: string;
  /** La cédula, solo dígitos; opcional al dar de alta. */
  cedula?: string;
  /**
   * Los vehículos que podrá manejar, elegidos de los dados de alta
   * (18/11/2026). Es lo que usa el panel.
   */
  vehicleIds?: string[];
  /**
   * La forma de antes: una placa escrita, que crea el vehículo si no existe.
   * Se mantiene para los scripts y pruebas que la usan.
   */
  plate?: string;
  vehicleType?: VehicleType;
}

export interface NuevoVehiculo {
  plate: string;
  internalNumber?: string;
  type: VehicleType;
  capacity?: number;
}

export interface CambiosVehiculo {
  /** Corregir la placa: se digitó mal, o el carro cambió de placa. */
  plate?: string;
  internalNumber?: string | null;
  type?: VehicleType;
  capacity?: number;
  active?: boolean;
  brand?: string | null;
  modelYear?: number | null;
  ownerName?: string | null;
  /** El celular del propietario y los números de los documentos: opcionales. */
  ownerPhone?: string | null;
  soatNumber?: string | null;
  rtoNumber?: string | null;
  /* La ficha completa del vehículo (29/11/2026). */
  fuel?: string | null;
  engineNumber?: string | null;
  chassisNumber?: string | null;
  weightKg?: number | null;
  registeredOn?: string | null;
  /** La cédula del propietario, solo dígitos; nula la borra. Va cifrada. */
  ownerCedula?: string | null;
  /** `AAAA-MM-DD`, o nulo para borrarla. */
  soatExpiresOn?: string | null;
  rtoExpiresOn?: string | null;
  /** Campos adicionales, por id del campo; vacío borra el valor. */
  extra?: Record<string, string>;
}

/** Los datos de la persona que se borran al eliminarla: nunca van con su valor a la bitácora. */
const DATOS_DE_LA_PERSONA = [
  'phone',
  'address',
  'birthDate',
  'emergencyName',
  'emergencyPhone',
  'licenseNumber',
  'licenseCategory',
  'licenseRestriction',
] as const;

/** Un dato de una persona, antes y después, sin decir cuál es. */
const marcas = (viejo: unknown, nuevo: unknown): [string | null, string | null] => [
  viejo ? 'registrado' : null,
  nuevo ? (viejo && viejo !== nuevo ? 'cambiado' : 'registrado') : null,
];

/**
 * Para la bitácora: los datos de la persona se dicen como «registrado»,
 * «cambiado» o vacío, nunca con su valor. La bitácora es de solo inserción, y
 * al eliminar a un conductor sus datos personales tienen que desaparecer de
 * verdad. Desde el 16/12/2026 también el celular, la licencia y los campos
 * que agregó la oficina. El vencimiento de la licencia sí queda: de él
 * depende que pueda trabajar, y hay que saber quién lo cambió.
 */
export function cambioParaLaBitacora<T extends Record<string, unknown>>(
  antes: T,
  despues: T,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const before: Record<string, unknown> = { ...antes };
  const after: Record<string, unknown> = { ...despues };
  for (const campo of DATOS_DE_LA_PERSONA) {
    if (campo in antes || campo in despues) [before[campo], after[campo]] = marcas(antes[campo], despues[campo]);
  }
  if ('extra' in antes || 'extra' in despues) {
    const viejos = (antes.extra ?? {}) as Record<string, unknown>;
    const nuevos = (despues.extra ?? {}) as Record<string, unknown>;
    const extraAntes: Record<string, unknown> = {};
    const extraDespues: Record<string, unknown> = {};
    for (const id of new Set([...Object.keys(viejos), ...Object.keys(nuevos)])) {
      [extraAntes[id], extraDespues[id]] = marcas(viejos[id], nuevos[id]);
    }
    before.extra = extraAntes;
    after.extra = extraDespues;
  }
  return { before, after };
}

export interface CambiosConductor {
  /** El código del conductor (04/12/2026): numérico y sin repetir. */
  code?: string;
  name?: string;
  phone?: string | null;
  active?: boolean;
  esPrueba?: boolean;
  aceptaPagoElectronico?: boolean;
  /** Los medios de pago que recibe y los servicios que presta: la lista entera. */
  capacidades?: Capacidad[];
  capacidadesAntes?: Capacidad[];
  /** La cédula, solo dígitos. No se puede dejar vacía una vez puesta. */
  cedula?: string;
  /** `AAAA-MM-DD`, o nulo para borrarla. */
  licenseExpiresOn?: string | null;
  licenseRestriction?: string | null;
  /* La ficha completa (29/11/2026): todo opcional; vacío o nulo lo borra. */
  licenseNumber?: string | null;
  licenseCategory?: string | null;
  address?: string | null;
  /** `AAAA-MM-DD`. */
  birthDate?: string | null;
  emergencyName?: string | null;
  emergencyPhone?: string | null;
  /** Campos adicionales, por id del campo; vacío borra el valor. */
  extra?: Record<string, string>;
}

const capacidadPorTipo = (tipo: VehicleType) => (tipo === 'van' ? 8 : tipo === 'camioneta' ? 5 : 4);

@Injectable()
export class FleetAdminService {
  private readonly logger = new Logger(FleetAdminService.name);

  /*
   * `AuditService` se inyecta por token explícito, no por tipo. Nest resuelve
   * los tipos leyendo los metadatos que emite el compilador, y `tsx` —con el
   * que se ejecutan los comandos de `cli/` en desarrollo— no los emite: el
   * servicio llegaba `undefined` y el alta fallaba al escribir en la
   * bitácora. Compilado funcionaba; en desarrollo no.
   */
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(FleetService) private readonly fleet: FleetService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  /* ------------------------------------------------------------- altas */

  /**
   * Da de alta un conductor y, si su placa no existía, también el vehículo.
   *
   * Devuelve el PIN una sola vez. Quien lo cree tiene que hacérselo llegar
   * por un canal distinto del que usa el conductor para su código: el código
   * circula entre compañeros y la placa es pública, así que el PIN es lo
   * único que de verdad autentica.
   */
  async createDriver(
    input: NuevoConductor,
    actor: AdminActor,
  ): Promise<{ id: string; code: string; pin: string }> {
    const code = input.code.trim();
    if (!input.vehicleIds?.length && !input.plate?.trim()) {
      throw new AppError('VALIDATION_FAILED', 'Elija al menos un vehículo que pueda manejar.');
    }

    // El código de acceso de seis caracteres (02/12/2026). El campo se sigue
    // llamando `pin` hacia el panel.
    const pin = generarCodigoDeAcceso();
    // Se calcula fuera de la transacción: no retiene el turno de los vínculos.
    const pinHash = await hashSecret(pin);
    const id = uuidv7();
    // La cédula va cifrada, con su huella para no repetirla entre conductores.
    const clave = loadEnv().ENCRYPTION_KEY;
    const cedula = input.cedula?.replace(/\D/g, '');
    // Igual que al cambiarlo (15/12/2026): la aplicación busca primero por
    // cédula, y con un código así entraría como el otro conductor.
    if (code.length >= 5) {
      const [otro] = await this.db.select({ id: drivers.id }).from(drivers).where(eq(drivers.documentHash, documentHash(clave, code))).limit(1);
      if (otro) throw new AppError('VALIDATION_FAILED', `El código ${code} no sirve: coincide con la cédula de otro conductor. Use otro.`);
    }
    const documento = cedula
      ? { documentEncrypted: encryptColumn(clave, cedula), documentHash: documentHash(clave, cedula) }
      : {};

    try {
      await this.db.transaction(async (tx) => {
        await esperarTurnoDeVinculos(tx as unknown as Database);
        let vehicleIds = [...new Set(input.vehicleIds ?? [])];
        if (!vehicleIds.length) {
          const plate = input.plate!.trim().toUpperCase();
          const tipo = input.vehicleType ?? 'sedan';
          const [vehiculo] = await tx.select({ id: vehicles.id }).from(vehicles).where(and(eq(vehicles.plate, plate), isNull(vehicles.eliminadoAt))).limit(1);
          const vehicleId = vehiculo?.id ?? uuidv7();
          if (!vehiculo) {
            await tx.insert(vehicles).values({ id: vehicleId, plate, type: tipo, capacity: capacidadPorTipo(tipo) });
          }
          vehicleIds = [vehicleId];
        }

        await tx.insert(drivers).values({
          id,
          code,
          name: input.name.trim(),
          phone: input.phone.trim(),
          pinHash,
          accessCodeAt: new Date(),
          accessCodeBy: actor.name,
          ...documento,
        });

        const placas = await this.vincular(tx as unknown as Database, id, vehicleIds);

        await this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role,
            action: 'Dio de alta un conductor',
            entity: 'drivers',
            entityId: code,
            // Nunca el PIN, ni siquiera su hash: la bitácora se lee.
            after: { code, name: input.name.trim(), vehiculosPermitidos: placas },
            ip: actor.ip,
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'drivers_code_key')) {
        // Los códigos de conductores eliminados siguen ocupados: nombran a
        // esa persona en sus carreras pasadas y no se reasignan.
        throw new AppError(
          'VALIDATION_FAILED',
          `El código ${code} ya está en uso o perteneció a un conductor eliminado. Use otro.`,
        );
      }
      // Uno que otro conductor tuvo antes de que se lo cambiaran (05/12/2026).
      if (isUniqueViolation(error, 'codigos_retirados_pkey')) {
        throw new AppError('VALIDATION_FAILED', `El código ${code} fue de otro conductor y no se vuelve a usar. Use otro.`);
      }
      if (isUniqueViolation(error, 'drivers_document_hash_key')) {
        throw new AppError('VALIDATION_FAILED', 'Esa cédula ya es de otro conductor.');
      }
      throw error;
    }

    this.logger.log({ code, actor: actor.name }, 'Conductor dado de alta');
    return { id, code, pin };
  }

  /* ------------------------------------------------------------ cambios */

  /**
   * Cambia los datos de un conductor: nombre, teléfono, cédula, licencia,
   * campos adicionales, si sigue trabajando o si es una cuenta de prueba.
   *
   * La cédula se guarda cifrada y en la bitácora no queda: solo que se cambió.
   */
  async updateDriver(driverId: string, cambios: CambiosConductor, actor: AdminActor): Promise<void> {
    await this.exigirVigente(driverId);
    const clave = loadEnv().ENCRYPTION_KEY;
    /*
     * Un código nuevo de 5 dígitos o más que es la cédula de otro conductor
     * no sirve (05/12/2026): al entrar a la app se busca primero por cédula,
     * y encontraría al otro.
     */
    const codigoPedido = cambios.code?.trim();
    if (codigoPedido && codigoPedido.length >= 5) {
      const [otro] = await this.db
        .select({ id: drivers.id })
        .from(drivers)
        .where(and(eq(drivers.documentHash, documentHash(clave, codigoPedido)), ne(drivers.id, driverId)))
        .limit(1);
      if (otro) throw new AppError('VALIDATION_FAILED', `El código ${codigoPedido} no sirve: coincide con la cédula de otro conductor. Use otro.`);
    }
    // La cédula va aparte: cifrada, con su huella para no repetirla.
    const cedula = cambios.cedula?.replace(/\D/g, '');
    const documento = cedula
      ? { documentEncrypted: encryptColumn(clave, cedula), documentHash: documentHash(clave, cedula) }
      : {};
    // Antes de tomar el conductor: dentro no se abre otra conexión.
    const definiciones = cambios.extra ? await this.listarCamposExtra() : [];

    try {
      await this.db.transaction(async (tx) => {
    /*
     * Lo de ahora se lee dentro de la transacción y con el conductor tomado
     * (05/12/2026): si dos personas guardan a la vez desde fichas distintas,
     * la segunda parte de lo que dejó la primera y solo cambia lo suyo.
     */
    const [fila] = await tx
      .select({
        code: drivers.code,
        name: drivers.name,
        phone: drivers.phone,
        active: drivers.active,
        esPrueba: drivers.esPrueba,
        aceptaPagoElectronico: drivers.aceptaPagoElectronico,
        capacidades: drivers.capacidades,
        licenseExpiresOn: drivers.licenseExpiresOn,
        licenseRestriction: drivers.licenseRestriction,
        licenseNumber: drivers.licenseNumber,
        licenseCategory: drivers.licenseCategory,
        address: drivers.address,
        birthDate: drivers.birthDate,
        emergencyName: drivers.emergencyName,
        emergencyPhone: drivers.emergencyPhone,
        extra: drivers.extra,
        eliminadoAt: drivers.eliminadoAt,
      })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .for('no key update');

    if (!fila) throw new AppError('NOT_FOUND', 'El conductor no existe');
    const { eliminadoAt, ...antes } = fila;
    // Pudo eliminarse entre la primera comprobación y este momento: sus datos
    // personales ya se borraron y no se vuelven a escribir (05/12/2026).
    if (eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este conductor fue eliminado');

    /*
     * Las capacidades mandan sobre la marca vieja de «pago electrónico»: si
     * llega la lista, la marca queda en lo que la lista diga. El interruptor
     * de antes (sin lista) sigue valiendo para un panel sin actualizar.
     *
     * Salvo en un caso: quien traía la marca vieja y todavía no tiene ningún
     * medio anotado (todos, el día de la actualización). Marcarle solo
     * «Mascotas» no puede quitarle el pago electrónico que ya recibía; la
     * marca se le va cuando se le anote y luego se le quite un medio.
     */
    /*
     * Con lo que la ficha tenía al abrirse, solo cuenta lo que se marcó o
     * desmarcó (05/12/2026): lo que otro cambió mientras tanto se conserva.
     */
    const capacidadesPedidas = cambios.capacidades
      ? cambios.capacidadesAntes
        ? [
            ...antes.capacidades.filter((c) => !(cambios.capacidadesAntes!.includes(c) && !cambios.capacidades!.includes(c))),
            ...cambios.capacidades.filter((c) => !cambios.capacidadesAntes!.includes(c)),
          ]
        : cambios.capacidades
      : null;
    const capacidades = capacidadesPedidas ? capacidadesValidas(capacidadesPedidas) : antes.capacidades;
    const soloMarcaVieja = antes.aceptaPagoElectronico && !antes.capacidades.some(esMedioElectronico);
    const aceptaElectronico = capacidadesPedidas
      ? capacidades.some(esMedioElectronico) || soloMarcaVieja
      : (cambios.aceptaPagoElectronico ?? antes.aceptaPagoElectronico);

    // Lo que no viene se queda como estaba; lo que viene vacío o nulo se borra.
    const opcional = (nuevo: string | null | undefined, actual: string | null) =>
      nuevo === undefined ? actual : nuevo?.trim() || null;
    const despues = {
      licenseNumber: opcional(cambios.licenseNumber, antes.licenseNumber),
      licenseCategory: opcional(cambios.licenseCategory, antes.licenseCategory)?.toUpperCase() ?? null,
      address: opcional(cambios.address, antes.address),
      birthDate: cambios.birthDate === undefined ? antes.birthDate : cambios.birthDate,
      emergencyName: opcional(cambios.emergencyName, antes.emergencyName),
      emergencyPhone: opcional(cambios.emergencyPhone, antes.emergencyPhone),
      code: cambios.code?.trim() || antes.code,
      name: cambios.name?.trim() ?? antes.name,
      phone: cambios.phone?.trim() ?? antes.phone,
      active: cambios.active ?? antes.active,
      esPrueba: cambios.esPrueba ?? antes.esPrueba,
      aceptaPagoElectronico: aceptaElectronico,
      capacidades,
      licenseExpiresOn: cambios.licenseExpiresOn === undefined ? antes.licenseExpiresOn : cambios.licenseExpiresOn,
      licenseRestriction:
        cambios.licenseRestriction === undefined ? antes.licenseRestriction : cambios.licenseRestriction?.trim() || null,
      extra: cambios.extra ? this.extraValidado(definiciones, 'conductor', antes.extra, cambios.extra) : antes.extra,
    };
    // El código, primero: es lo que se busca después en la bitácora.
    const accion =
      despues.code !== antes.code
        ? 'Cambió el código de un conductor'
        : despues.active === false && antes.active
        ? 'Desactivó un conductor'
        : despues.esPrueba !== antes.esPrueba
          ? despues.esPrueba
            ? 'Marcó un conductor como cuenta de prueba'
            : 'Quitó la marca de prueba a un conductor'
          : despues.capacidades.join() !== antes.capacidades.join()
            ? 'Cambió los medios de pago y servicios de un conductor'
            : despues.aceptaPagoElectronico !== antes.aceptaPagoElectronico
              ? despues.aceptaPagoElectronico
                ? 'Habilitó los pagos electrónicos a un conductor'
                : 'Quitó los pagos electrónicos a un conductor'
              : 'Editó un conductor';

        const cambiaCodigo = despues.code !== antes.code;
        // Volver a uno suyo de antes: deja de estar retirado.
        if (cambiaCodigo) {
          await tx.delete(codigosRetirados).where(and(eq(codigosRetirados.code, despues.code), eq(codigosRetirados.driverId, driverId)));
        }
        await tx
          .update(drivers)
          .set({ ...despues, ...documento, updatedAt: new Date() })
          .where(eq(drivers.id, driverId));
        // El de antes queda retirado: no se le da a nadie más (05/12/2026).
        if (cambiaCodigo) {
          await tx.insert(codigosRetirados).values({ code: antes.code, driverId }).onConflictDoNothing();
        }

        // Ni la cédula ni los datos de la persona quedan en la bitácora, que
        // no se borra: solo que se cambiaron.
        const anotado = cambioParaLaBitacora<Record<string, unknown>>(antes, despues);
        await this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role,
            action: accion,
            entity: 'drivers',
            entityId: antes.code,
            before: anotado.before,
            after: cedula ? { ...anotado.after, cedula: 'actualizada' } : anotado.after,
            ip: actor.ip,
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'drivers_document_hash_key')) {
        throw new AppError('VALIDATION_FAILED', 'Esa cédula ya es de otro conductor.');
      }
      if (isUniqueViolation(error, 'drivers_code_key')) {
        throw new AppError('VALIDATION_FAILED', `El código ${codigoPedido} ya es de otro conductor.`);
      }
      if (isUniqueViolation(error, 'codigos_retirados_pkey')) {
        throw new AppError('VALIDATION_FAILED', `El código ${codigoPedido} fue de otro conductor y no se vuelve a usar. Use otro.`);
      }
      throw error;
    }

    /*
     * Desactivar no interrumpe una carrera en curso, y es deliberado: dejar a
     * un pasajero a mitad de camino sería peor que el motivo por el que se
     * desactiva. Lo que sí hace, de inmediato, es dejarlo sin ofertas,
     * porque el despacho solo busca entre los activos (`libresParaDespacho`).
     */
  }

  /* --------------------------------------------------------- suspensión */

  /**
   * Suspende a un conductor por `dias` días contados desde ahora, por una
   * falla al reglamento interno.
   *
   * Es la desactivación con fecha de vuelta: sale de las oleadas al momento,
   * no entra a la PWA ni abre turno, y al cumplirse vuelve solo. Si estaba
   * en turno sin carrera, se le cierra y su teléfono se entera; si estaba
   * haciendo una, la termina y el turno se le cierra al finalizarla. Una
   * suspensión nueva reemplaza a la que hubiera: la oficina pone la fecha
   * que vale, no se suman.
   */
  async suspender(
    driverId: string,
    { dias, motivo }: { dias: number; motivo: string },
    actor: AdminActor,
  ): Promise<{ hasta: Date }> {
    await this.exigirVigente(driverId);
    const [antes] = await this.db
      .select({ code: drivers.code, hasta: drivers.suspendidoHasta })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    if (!antes) throw new AppError('NOT_FOUND', 'El conductor no existe');

    const hasta = new Date(Date.now() + dias * 24 * 60 * 60 * 1000);

    await this.db.transaction(async (tx) => {
      await tx
        .update(drivers)
        .set({ suspendidoHasta: hasta, motivoSuspension: motivo.trim(), updatedAt: new Date() })
        .where(eq(drivers.id, driverId));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: `Suspendió un conductor por ${dias} ${dias === 1 ? 'día' : 'días'}`,
          entity: 'drivers',
          entityId: antes.code,
          before: sigueSuspendido(antes.hasta) ? { hasta: antes.hasta!.toISOString() } : undefined,
          after: { hasta: hasta.toISOString(), motivo: motivo.trim() },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });

    // La suspensión ya quedó guardada: si el cierre del turno falla o no
    // aplica (tomó una carrera justo ahora), no es un error de la suspensión.
    // Al terminar esa carrera se le cierra el turno (`releaseDriver`).
    if (!(await this.fleet.tieneCarreraActiva(driverId)) && (await this.hasOpenShift(driverId))) {
      const cerro = await this.fleet.closeShift(driverId, undefined, 'suspension').catch((error: unknown) => {
        this.logger.warn({ err: error, driverId }, 'No se pudo cerrar el turno al suspender');
        return false;
      });
      if (cerro) {
        this.realtime.turnoCerrado(
          driverId,
          `La oficina te suspendió hasta el ${finDeSuspension(hasta)}: tu turno quedó cerrado.`,
        );
      }
    }

    this.logger.log({ code: antes.code, dias, actor: actor.name }, 'Conductor suspendido');
    return { hasta };
  }

  /** Levanta la suspensión antes de tiempo: vuelve a poder trabajar ya. */
  async levantarSuspension(driverId: string, actor: AdminActor): Promise<void> {
    const [antes] = await this.db
      .select({ code: drivers.code, hasta: drivers.suspendidoHasta, motivo: drivers.motivoSuspension })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    if (!antes) throw new AppError('NOT_FOUND', 'El conductor no existe');
    if (!sigueSuspendido(antes.hasta)) return;
    /*
     * La sanción automática deja el turno en pausa (03/12/2026). Levantarla
     * es darla por cumplida ya: se pone la hora de fin en este instante y la
     * misma reactivación del trabajo de cada minuto lo deja disponible, sin
     * que el conductor toque nada. La de la oficina cerró el turno: se borra.
     */
    const automatica = antes.motivo?.startsWith('Automática:') === true;

    await this.db.transaction(async (tx) => {
      await tx
        .update(drivers)
        .set(
          automatica
            ? { suspendidoHasta: new Date(), updatedAt: new Date() }
            : { suspendidoHasta: null, motivoSuspension: null, updatedAt: new Date() },
        )
        .where(eq(drivers.id, driverId));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Levantó la suspensión de un conductor',
          entity: 'drivers',
          entityId: antes.code,
          before: { hasta: antes.hasta!.toISOString() },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
    if (automatica) await this.fleet.reactivarSancionesCumplidas();
  }

  /**
   * Genera un código de acceso nuevo. No existe «ver el actual»: solo vive su
   * hash. El anterior deja de servir y la sesión que el conductor tuviera
   * abierta en su celular se cierra (02/12/2026): quien pidió otro código es
   * porque el suyo se perdió o lo conoce alguien más.
   */
  async resetPin(driverId: string, actor: AdminActor): Promise<{ code: string; pin: string }> {
    await this.exigirVigente(driverId);
    const [conductor] = await this.db
      .select({ code: drivers.code })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);

    if (!conductor) throw new AppError('NOT_FOUND', 'El conductor no existe');

    const pin = generarCodigoDeAcceso();
    let cerradas: { id: string }[] = [];

    await this.db.transaction(async (tx) => {
      await tx
        .update(drivers)
        .set({
          pinHash: await hashSecret(pin),
          accessCodeAt: new Date(),
          accessCodeBy: actor.name,
          // Un PIN nuevo levanta el bloqueo: si estaba bloqueado por intentos
          // fallidos, lo más probable es que lo hubiera olvidado.
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: new Date(),
        })
        .where(eq(drivers.id, driverId));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Generó un código de acceso nuevo para un conductor',
          entity: 'drivers',
          entityId: conductor.code,
          ip: actor.ip,
        },
        tx as unknown as Database,
      );

      cerradas = await tx
        .update(driverDevices)
        .set({ revokedAt: new Date(), pushSubscription: null })
        .where(and(eq(driverDevices.driverId, driverId), isNull(driverDevices.revokedAt)))
        .returning({ id: driverDevices.id });
    });

    for (const celular of cerradas) {
      await this.realtime.cerrarSesionDe(driverId, celular.id, 'La oficina te generó un código nuevo. Entra con tu cédula y ese código.');
    }

    return { code: conductor.code, pin };
  }

  /* -------------------------------------------------------- dispositivos */

  /** Celulares registrados de un conductor, el más reciente primero. */
  async listDevices(driverId: string) {
    return this.db
      .select({
        id: driverDevices.id,
        label: driverDevices.label,
        lastSeenAt: driverDevices.lastSeenAt,
        createdAt: driverDevices.createdAt,
        revokedAt: driverDevices.revokedAt,
        pushSubscription: driverDevices.pushSubscription,
      })
      .from(driverDevices)
      .where(eq(driverDevices.driverId, driverId))
      .orderBy(desc(driverDevices.createdAt));
  }

  /**
   * Revoca un celular perdido (§8.1).
   *
   * Es lo primero que la oficina necesita un domingo: el token deja de valer
   * en la siguiente petición y, como la suscripción de push vive en la misma
   * fila, el teléfono también deja de recibir ofertas.
   */
  async revokeDevice(deviceId: string, actor: AdminActor): Promise<void> {
    const [dispositivo] = await this.db
      .select({
        id: driverDevices.id,
        label: driverDevices.label,
        revokedAt: driverDevices.revokedAt,
        code: drivers.code,
        driverId: drivers.id,
      })
      .from(driverDevices)
      .innerJoin(drivers, eq(drivers.id, driverDevices.driverId))
      .where(eq(driverDevices.id, deviceId))
      .limit(1);

    if (!dispositivo) throw new AppError('NOT_FOUND', 'El dispositivo no existe');
    if (dispositivo.revokedAt) return;

    await this.db.transaction(async (tx) => {
      await tx
        .update(driverDevices)
        .set({ revokedAt: new Date(), pushSubscription: null })
        .where(eq(driverDevices.id, deviceId));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Revocó un dispositivo',
          entity: 'driver_devices',
          entityId: dispositivo.code,
          after: { label: dispositivo.label },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });

    // Sin esto el celular seguía recibiendo ofertas por el socket abierto.
    await this.realtime.cerrarSesionDe(
      dispositivo.driverId,
      deviceId,
      'La oficina cerró tu sesión en este celular. Si es un error, llama a la oficina.',
    );
    this.logger.log({ code: dispositivo.code, actor: actor.name }, 'Dispositivo revocado');
  }

  /* ---------------------------------------------------------- eliminar */

  /**
   * Elimina un conductor (18/11/2026).
   *
   * Si nunca trabajó —sin carreras, ofertas, turnos ni posiciones— se borra
   * la fila entera: no hay historial que proteger. Si trabajó, la fila se
   * queda porque sus carreras la nombran, pero se le quita todo lo que lo
   * identifica fuera de ese historial: cédula, teléfono, licencia y PIN. El
   * nombre y el código se conservan para que una carrera vieja se siga
   * leyendo, y el código no se reasigna.
   *
   * En los dos casos sale de Flota y de las oleadas, sus celulares quedan
   * revocados y su sesión se corta. Con una carrera en curso no se puede:
   * primero hay que terminarla o cancelarla, para no dejar a un pasajero a
   * mitad de camino sin conductor en el sistema.
   *
   * Queda en la bitácora quién lo hizo, cuándo, desde qué IP y por qué.
   */
  async eliminarDriver(
    driverId: string,
    { motivo, confirmacion }: { motivo: string; confirmacion: string },
    actor: AdminActor,
  ): Promise<{ code: string; modo: 'borrado' | 'baja' }> {
    const resultado = await this.db.transaction(async (tx) => {
      await esperarTurnoDeVinculos(tx as unknown as Database);
      const [conductor] = await tx
        .select({ code: drivers.code, name: drivers.name, eliminadoAt: drivers.eliminadoAt })
        .from(drivers)
        .where(eq(drivers.id, driverId))
        .for('update')
        .limit(1);
      if (!conductor) throw new AppError('NOT_FOUND', 'El conductor no existe');
      if (conductor.eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este conductor ya fue eliminado');
      // La confirmación también se comprueba aquí: un botón en la interfaz no
      // protege de una llamada directa a la API ni de un id equivocado.
      if (confirmacion.trim() !== conductor.code) {
        throw new AppError('VALIDATION_FAILED', `Para confirmar escriba el código del conductor (${conductor.code}).`);
      }

      const [activa] = await tx
        .select({ code: rides.code })
        .from(rides)
        .where(and(eq(rides.driverId, driverId), inArray(rides.status, ACTIVE_RIDE_STATUSES)))
        .limit(1);
      if (activa) {
        throw new AppError(
          'DRIVER_BUSY',
          `Tiene la carrera ${activa.code} en curso. Espera a que termine o cancélala antes de eliminarlo.`,
        );
      }

      const historial = await this.tieneHistorial(tx as unknown as Database, driverId);
      const dispositivos = await tx
        .select({ id: driverDevices.id })
        .from(driverDevices)
        .where(and(eq(driverDevices.driverId, driverId), isNull(driverDevices.revokedAt)));

      // Su turno abierto, si lo había, se cierra: sin conductor no hay turno.
      await tx
        .update(driverShifts)
        .set({ endedAt: new Date(), cierre: 'oficina' })
        .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)));
      const retiradas = await tx
        .update(rideOffers)
        .set({ response: 'revoked', revokedAt: new Date() })
        .where(and(eq(rideOffers.driverId, driverId), eq(rideOffers.response, 'pending')))
        .returning({ rideId: rideOffers.rideId });

      const modo: 'borrado' | 'baja' = historial ? 'baja' : 'borrado';

      if (modo === 'borrado') {
        // Los vínculos con los móviles se van solos (en cascada); los
        // celulares no, porque guardan el historial de accesos.
        await tx.delete(driverDevices).where(eq(driverDevices.driverId, driverId));
        // Sus papeles se van con él (03/12/2026). Un conductor recién dado de
        // alta ya puede tener documentos cargados o recordatorios vistos, y
        // la base no dejaba borrarlo: la oficina veía un error sin más.
        await tx.execute(sql`delete from document_reminders where driver_id = ${driverId}`);
        await tx.execute(sql`delete from document_exceptions where driver_id = ${driverId}`);
        await tx.execute(sql`delete from documents where driver_id = ${driverId}`);
        await tx.delete(drivers).where(eq(drivers.id, driverId));
      } else {
        await tx
          .update(driverDevices)
          .set({ revokedAt: new Date(), pushSubscription: null })
          .where(and(eq(driverDevices.driverId, driverId), isNull(driverDevices.revokedAt)));
        // Deja de figurar como conductor o relevador de cualquier móvil.
        await tx.delete(vehicleDrivers).where(eq(vehicleDrivers.driverId, driverId));
        await tx
          .update(drivers)
          .set({
            active: false,
            status: 'OFF_SHIFT',
            eliminadoAt: new Date(),
            documentEncrypted: null,
            documentHash: null,
            phone: null,
            licenseExpiresOn: null,
            licenseRestriction: null,
            licenseNumber: null,
            licenseCategory: null,
            address: null,
            birthDate: null,
            emergencyName: null,
            emergencyPhone: null,
            // Los campos que agregó la oficina también son datos de la persona.
            extra: {},
            // No es un hash válido: ningún PIN puede coincidir con él.
            pinHash: '!eliminado',
            suspendidoHasta: null,
            motivoSuspension: null,
            failedAttempts: 0,
            lockedUntil: null,
            updatedAt: new Date(),
          })
          .where(eq(drivers.id, driverId));
      }

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Eliminó un conductor',
          entity: 'drivers',
          entityId: conductor.code,
          // Ni cédula ni teléfono: la bitácora se lee, y se acaban de borrar.
          before: { code: conductor.code, name: conductor.name },
          after: {
            motivo: motivo.trim(),
            modo,
            conservaHistorial: modo === 'baja',
            celularesRevocados: dispositivos.length,
          },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );

      return { code: conductor.code, modo, dispositivos, retiradas };
    });

    // Fuera de la transacción: avisos a los sockets y limpieza de Redis.
    for (const { rideId } of resultado.retiradas) this.realtime.retirarOfertaDe(driverId, rideId);
    for (const { id } of resultado.dispositivos) {
      await this.realtime.cerrarSesionDe(driverId, id, 'La oficina dio de baja tu cuenta. Para cualquier duda, llama a la oficina.');
    }
    await this.fleet.olvidarPosicion(driverId);

    this.logger.log({ code: resultado.code, modo: resultado.modo, actor: actor.name }, 'Conductor eliminado');
    return { code: resultado.code, modo: resultado.modo };
  }

  /**
   * Eliminar un vehículo (06/12/2026), con las mismas reglas que un
   * conductor: el motivo, la placa escrita a mano para confirmar, y nada si
   * está trabajando. Si nunca tuvo turnos ni carreras, la fila se borra con
   * sus documentos; si los tuvo, se queda marcada para que el historial se
   * lea, deja de aparecer y su placa y su número interno quedan libres.
   */
  async eliminarVehiculo(
    vehicleId: string,
    { motivo, confirmacion }: { motivo: string; confirmacion: string },
    actor: AdminActor,
  ): Promise<{ plate: string; modo: 'borrado' | 'baja' }> {
    return this.db.transaction(async (tx) => {
      await esperarTurnoDeVinculos(tx as unknown as Database);
      const [vehiculo] = await tx
        .select({ plate: vehicles.plate, internalNumber: vehicles.internalNumber, eliminadoAt: vehicles.eliminadoAt })
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .for('update')
        .limit(1);
      if (!vehiculo) throw new AppError('NOT_FOUND', 'El vehículo no existe');
      if (vehiculo.eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este vehículo ya fue eliminado');
      const placa = (texto: string) => texto.toUpperCase().replace(/[\s-]/g, '');
      if (placa(confirmacion) !== placa(vehiculo.plate)) {
        throw new AppError('VALIDATION_FAILED', `Para confirmar escriba la placa del vehículo (${vehiculo.plate}).`);
      }

      const [enTurno] = await tx
        .select({ code: drivers.code })
        .from(driverShifts)
        .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
        .where(and(eq(driverShifts.vehicleId, vehicleId), isNull(driverShifts.endedAt)))
        .limit(1);
      if (enTurno) {
        throw new AppError(
          'DRIVER_BUSY',
          `El conductor ${enTurno.code} tiene turno abierto en este vehículo. Espere a que lo cierre antes de eliminarlo.`,
        );
      }
      const [activa] = await tx
        .select({ code: rides.code })
        .from(rides)
        .where(and(eq(rides.vehicleId, vehicleId), inArray(rides.status, ACTIVE_RIDE_STATUSES)))
        .limit(1);
      if (activa) {
        throw new AppError('DRIVER_BUSY', `Tiene la carrera ${activa.code} en curso. Espere a que termine antes de eliminarlo.`);
      }

      const { rows } = await tx.execute<{ hay: boolean }>(sql`
        select exists(select 1 from ${rides} where ${rides.vehicleId} = ${vehicleId})
            or exists(select 1 from ${driverShifts} where ${driverShifts.vehicleId} = ${vehicleId})
          as hay
      `);
      const modo: 'borrado' | 'baja' = rows[0]?.hay ? 'baja' : 'borrado';
      const conductores = await tx
        .delete(vehicleDrivers)
        .where(eq(vehicleDrivers.vehicleId, vehicleId))
        .returning({ driverId: vehicleDrivers.driverId });

      if (modo === 'borrado') {
        await tx.execute(sql`delete from document_reminders where vehicle_id = ${vehicleId}`);
        await tx.execute(sql`delete from document_exceptions where vehicle_id = ${vehicleId}`);
        await tx.execute(sql`delete from documents where vehicle_id = ${vehicleId}`);
        await tx.delete(vehicles).where(eq(vehicles.id, vehicleId));
      } else {
        await tx
          .update(vehicles)
          .set({ active: false, eliminadoAt: new Date(), updatedAt: new Date() })
          .where(eq(vehicles.id, vehicleId));
      }

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Eliminó un vehículo',
          entity: 'vehicles',
          entityId: vehiculo.plate,
          before: { plate: vehiculo.plate, internalNumber: vehiculo.internalNumber },
          after: { motivo: motivo.trim(), modo, conservaHistorial: modo === 'baja', conductoresDesvinculados: conductores.length },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
      this.logger.log({ plate: vehiculo.plate, modo, actor: actor.name }, 'Vehículo eliminado');
      return { plate: vehiculo.plate, modo };
    });
  }

  /** Si ya trabajó: con carreras, ofertas, turnos o posiciones que lo nombran. */
  private async tieneHistorial(db: Database, driverId: string): Promise<boolean> {
    const [fila] = await db.execute<{ hay: boolean }>(sql`
      select exists(select 1 from ${rides} where ${rides.driverId} = ${driverId})
          or exists(select 1 from ${rideOffers} where ${rideOffers.driverId} = ${driverId})
          or exists(select 1 from ${driverShifts} where ${driverShifts.driverId} = ${driverId})
          or exists(select 1 from ${driverPositions} where ${driverPositions.driverId} = ${driverId})
          or exists(select 1 from driver_tracks where driver_id = ${driverId})
          or exists(select 1 from driver_pauses where driver_id = ${driverId})
          or exists(select 1 from ride_driver_cancellations where driver_id = ${driverId})
        as hay
    `).then((r) => r.rows);
    return Boolean(fila?.hay);
  }

  /** Las operaciones de gestión no aplican a un conductor eliminado. */
  private async exigirVigente(driverId: string): Promise<void> {
    const [fila] = await this.db
      .select({ eliminadoAt: drivers.eliminadoAt })
      .from(drivers)
      .where(eq(drivers.id, driverId))
      .limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'El conductor no existe');
    if (fila.eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este conductor fue eliminado');
  }

  /* ---------------------------------------------- vehículos permitidos */

  /**
   * Fija los vehículos que un conductor puede manejar (18/11/2026): solo
   * podrá abrir turno o cambiar de carro dentro de estos.
   *
   * Lo que no está en la lista nueva se le quita, venga del listado maestro
   * o del panel; lo nuevo queda como asignado en el panel, que la siguiente
   * carga del listado no borra. Si se le quita el carro en el que está en
   * turno sin carrera, el turno se le cierra y su celular se entera.
   */
  async fijarVehiculos(
    driverId: string,
    vehicleIds: string[],
    actor: AdminActor,
    vistos?: string[],
  ): Promise<{ placas: string[] }> {
    await this.exigirVigente(driverId);
    const elegidos = [...new Set(vehicleIds)];

    const { code, antes, placas } = await this.db.transaction(async (tx) => {
      // El conductor queda tomado: dos personas cambiando su lista a la vez
      // se turnan, y la segunda parte de lo que dejó la primera.
      await esperarTurnoDeVinculos(tx as unknown as Database);
      const [conductor] = await tx
        .select({ code: drivers.code, eliminadoAt: drivers.eliminadoAt })
        .from(drivers)
        .where(eq(drivers.id, driverId))
        .for('no key update');
      // Pudo eliminarse entre la primera comprobación y este momento.
      if (!conductor) throw new AppError('NOT_FOUND', 'El conductor no existe');
      if (conductor.eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este conductor fue eliminado');
      const actuales = await tx
        .select({ id: vehicleDrivers.id, vehicleId: vehicleDrivers.vehicleId, plate: vehicles.plate })
        .from(vehicleDrivers)
        .innerJoin(vehicles, eq(vehicles.id, vehicleDrivers.vehicleId))
        .where(eq(vehicleDrivers.driverId, driverId));
      /*
       * Con lo que había al abrir el editor, solo cuenta lo que se cambió
       * (05/12/2026): quitado lo que se desmarcó, agregado lo que se marcó, y
       * lo que otro le asignó mientras tanto se conserva.
       */
      const deseados = vistos
        ? [
            ...new Set([
              ...actuales.map((v) => v.vehicleId).filter((v) => !(vistos.includes(v) && !elegidos.includes(v))),
              ...elegidos.filter((v) => !vistos.includes(v)),
            ]),
          ]
        : elegidos;

      const quitar = actuales.filter((v) => !deseados.includes(v.vehicleId));
      if (quitar.length) {
        await tx.delete(vehicleDrivers).where(inArray(vehicleDrivers.id, quitar.map((v) => v.id)));
      }
      const nuevos = deseados.filter((id) => !actuales.some((v) => v.vehicleId === id));
      await this.vincular(tx as unknown as Database, driverId, nuevos);

      const placas = deseados.length
        ? (await tx.select({ plate: vehicles.plate }).from(vehicles).where(inArray(vehicles.id, deseados))).map((v) => v.plate).sort()
        : [];
      const antes = actuales.map((v) => v.plate).sort();

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Cambió los vehículos permitidos de un conductor',
          entity: 'drivers',
          entityId: conductor!.code,
          before: { vehiculos: antes },
          after: { vehiculos: placas },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
      return { code: conductor!.code, antes, placas };
    });

    // En turno en un carro que ya no tiene permitido: se le cierra, salvo
    // que vaya en carrera (la termina y el siguiente turno ya no podrá).
    const placaDelTurno = await this.fleet.placaDelTurno(driverId);
    if (placaDelTurno && !placas.includes(placaDelTurno) && !(await this.fleet.tieneCarreraActiva(driverId))) {
      const cerro = await this.fleet.closeShift(driverId, undefined, 'oficina').catch((error: unknown) => {
        this.logger.warn({ err: error, driverId }, 'No se pudo cerrar el turno al cambiar los vehículos permitidos');
        return false;
      });
      if (cerro) {
        this.realtime.turnoCerrado(
          driverId,
          `La oficina ya no te permite el móvil ${placaDelTurno}: tu turno quedó cerrado. Abre turno en uno de tus vehículos.`,
        );
      }
    }

    this.logger.log({ code, antes, despues: placas, actor: actor.name }, 'Vehículos permitidos cambiados');
    return { placas };
  }

  /**
   * Cambia si es el conductor titular de un vehículo o un relevador
   * (04/12/2026). Un vehículo tiene un solo titular: al nombrar uno, el que
   * había pasa a relevador. El vehículo ya tiene que estar entre los que
   * puede manejar. Si el vínculo vino del listado maestro, la próxima carga
   * del Excel vuelve a poner el rol que diga el Excel.
   */
  async rolEnVehiculo(driverId: string, vehicleId: string, role: 'conductor' | 'relevador', actor: AdminActor): Promise<void> {
    await this.exigirVigente(driverId);
    await this.db.transaction(async (tx) => {
      await esperarTurnoDeVinculos(tx as unknown as Database);
      // El vehículo queda tomado hasta el final: dos nombramientos a la vez
      // no pueden dejarlo con dos titulares.
      await tx.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.id, vehicleId)).for('no key update');
      const [vinculo] = await tx
        .select({ id: vehicleDrivers.id, role: vehicleDrivers.role, plate: vehicles.plate, code: drivers.code })
        .from(vehicleDrivers)
        .innerJoin(vehicles, eq(vehicles.id, vehicleDrivers.vehicleId))
        .innerJoin(drivers, eq(drivers.id, vehicleDrivers.driverId))
        .where(and(eq(vehicleDrivers.driverId, driverId), eq(vehicleDrivers.vehicleId, vehicleId)))
        .limit(1);
      if (!vinculo) throw new AppError('NOT_FOUND', 'Ese vehículo no está entre los que puede manejar.');
      if (vinculo.role === role) return;

      let antesTitular: string | null = null;
      if (role === 'conductor') {
        const otros = await tx
          .update(vehicleDrivers)
          .set({ role: 'relevador' })
          .where(and(eq(vehicleDrivers.vehicleId, vehicleId), eq(vehicleDrivers.role, 'conductor')))
          .returning({ driverId: vehicleDrivers.driverId });
        if (otros[0]) {
          const [otro] = await tx.select({ code: drivers.code }).from(drivers).where(eq(drivers.id, otros[0].driverId)).limit(1);
          antesTitular = otro?.code ?? null;
        }
      }
      await tx.update(vehicleDrivers).set({ role }).where(eq(vehicleDrivers.id, vinculo.id));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: role === 'conductor' ? 'Nombró el conductor titular de un vehículo' : 'Pasó un conductor a relevador',
          entity: 'drivers',
          entityId: vinculo.code,
          before: { vehiculo: vinculo.plate, rol: vinculo.role, ...(antesTitular ? { titularAnterior: antesTitular } : {}) },
          after: { vehiculo: vinculo.plate, rol: role },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
  }

  /**
   * Quiénes manejan un vehículo, desde la ficha del vehículo (05/12/2026).
   *
   * Solo aplica lo que la oficina cambió —a quién quitó y a quién puso o le
   * cambió el rol—, no reemplaza la lista entera: si mientras tanto alguien
   * le asignó este carro a otro conductor desde la ficha de ese conductor, o
   * llegó el listado maestro, eso se conserva. Un solo titular: al nombrar
   * uno, el que hubiera pasa a relevador. A quien se le quita estando en
   * turno en él sin carrera, el turno se le cierra, igual que desde su ficha.
   */
  async fijarConductoresDelVehiculo(
    vehicleId: string,
    cambios: {
      quitar: string[];
      /** Los que se agregan al vehículo. */
      agregar: { driverId: string; role: 'conductor' | 'relevador' }[];
      /**
       * A los que ya estaban se les cambia el rol. Si mientras tanto otra
       * persona los quitó, no se vuelven a poner: se respeta lo que ella hizo.
       */
      roles: { driverId: string; role: 'conductor' | 'relevador' }[];
    },
    actor: AdminActor,
  ): Promise<void> {
    const { quitar: aQuitar, agregar, roles } = cambios;
    const poner = [...agregar, ...roles];
    const ids = [...aQuitar, ...poner.map((c) => c.driverId)];
    if (new Set(ids).size !== ids.length) {
      throw new AppError('VALIDATION_FAILED', 'Un conductor aparece dos veces en los cambios.');
    }
    if (poner.filter((c) => c.role === 'conductor').length > 1) {
      throw new AppError('VALIDATION_FAILED', 'Un vehículo tiene un solo conductor titular; los demás son relevadores.');
    }

    const resultado = await this.db.transaction(async (tx) => {
      await esperarTurnoDeVinculos(tx as unknown as Database);
      // El vehículo queda tomado: lo que se cambie desde la ficha de un
      // conductor (rol, vehículos permitidos) espera a que esto termine.
      const [vehiculo] = await tx
        .select({ id: vehicles.id, plate: vehicles.plate, eliminadoAt: vehicles.eliminadoAt })
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .for('no key update');
      if (!vehiculo) throw new AppError('NOT_FOUND', 'El vehículo no existe');
      if (vehiculo.eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este vehículo fue eliminado');

      const leer = () =>
        tx
          .select({ id: vehicleDrivers.id, driverId: vehicleDrivers.driverId, role: vehicleDrivers.role, code: drivers.code })
          .from(vehicleDrivers)
          .innerJoin(drivers, eq(drivers.id, vehicleDrivers.driverId))
          .where(eq(vehicleDrivers.vehicleId, vehicleId));
      const actuales = await leer();

      const nuevos = agregar.filter((c) => !actuales.some((a) => a.driverId === c.driverId));
      if (nuevos.length) {
        const encontrados = await tx
          .select({ id: drivers.id, code: drivers.code, eliminadoAt: drivers.eliminadoAt })
          .from(drivers)
          .where(inArray(drivers.id, nuevos.map((c) => c.driverId)));
        if (encontrados.length !== nuevos.length) throw new AppError('NOT_FOUND', 'Alguno de los conductores elegidos no existe.');
        const eliminado = encontrados.find((d) => d.eliminadoAt);
        if (eliminado) throw new AppError('VALIDATION_FAILED', `El conductor ${eliminado.code} fue eliminado.`);
      }

      // Quitar: solo los que de verdad están (otro pudo haberlo quitado ya).
      const quitar = actuales.filter((a) => aQuitar.includes(a.driverId));
      if (quitar.length) await tx.delete(vehicleDrivers).where(inArray(vehicleDrivers.id, quitar.map((a) => a.id)));

      // Primero los que bajan a relevador; el titular nuevo, al final, baja
      // al que hubiera: en ningún momento quedan dos titulares.
      // Un cambio de rol de alguien que ya no está se descarta.
      const vigentes = [...agregar, ...roles.filter((c) => actuales.some((a) => a.driverId === c.driverId))];
      const orden = vigentes.sort((a, b) => Number(a.role === 'conductor') - Number(b.role === 'conductor'));
      for (const c of orden) {
        if (c.role === 'conductor') {
          await tx
            .update(vehicleDrivers)
            .set({ role: 'relevador' })
            .where(and(eq(vehicleDrivers.vehicleId, vehicleId), eq(vehicleDrivers.role, 'conductor'), ne(vehicleDrivers.driverId, c.driverId)));
        }
        const actual = actuales.find((a) => a.driverId === c.driverId);
        if (actual) {
          if (actual.role !== c.role) await tx.update(vehicleDrivers).set({ role: c.role }).where(eq(vehicleDrivers.id, actual.id));
        } else {
          await tx
            .insert(vehicleDrivers)
            .values({ id: uuidv7(), vehicleId, driverId: c.driverId, role: c.role, origen: 'panel' })
            .onConflictDoUpdate({ target: [vehicleDrivers.vehicleId, vehicleDrivers.driverId], set: { role: c.role } });
        }
      }

      const despues = await leer();
      const resumen = (filas: { code: string; role: string }[]) => filas.map((f) => `${f.code} (${f.role})`).sort();
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Cambió quién maneja un vehículo',
          entity: 'vehicles',
          entityId: vehiculo.plate,
          before: { conductores: resumen(actuales) },
          after: { conductores: resumen(despues) },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
      return { plate: vehiculo.plate, quitados: quitar.map((a) => a.driverId) };
    });
    const { plate, quitados } = resultado;

    // Al que se le quitó el vehículo en el que está en turno sin carrera,
    // se le cierra el turno y su celular se entera.
    for (const driverId of quitados) {
      if ((await this.fleet.placaDelTurno(driverId)) !== plate) continue;
      if (await this.fleet.tieneCarreraActiva(driverId)) continue;
      const cerro = await this.fleet.closeShift(driverId, undefined, 'oficina').catch((error: unknown) => {
        this.logger.warn({ err: error, driverId }, 'No se pudo cerrar el turno al cambiar quién maneja un vehículo');
        return false;
      });
      if (cerro) {
        this.realtime.turnoCerrado(
          driverId,
          `La oficina ya no te permite el móvil ${plate}: tu turno quedó cerrado. Abre turno en uno de tus vehículos.`,
        );
      }
    }
  }

  /**
   * Crea los vínculos que faltan entre un conductor y unos vehículos, como
   * asignados en el panel. El primero que toma un carro sin titular queda de
   * conductor y los demás de relevadores, igual que en el listado maestro.
   * Devuelve las placas, para la bitácora.
   */
  private async vincular(db: Database, driverId: string, vehicleIds: string[]): Promise<string[]> {
    if (!vehicleIds.length) return [];
    const encontrados = await db
      .select({ id: vehicles.id, plate: vehicles.plate })
      .from(vehicles)
      .where(and(inArray(vehicles.id, vehicleIds), isNull(vehicles.eliminadoAt)));
    if (encontrados.length !== vehicleIds.length) {
      throw new AppError('VALIDATION_FAILED', 'Alguno de los vehículos elegidos no existe.');
    }
    // Siempre en el mismo orden: dos altas a la vez no se traban.
    for (const vehicleId of [...vehicleIds].sort()) {
      // Igual que al nombrar titular: el vehículo tomado mientras se decide.
      await db.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.id, vehicleId)).for('no key update');
      const [titular] = await db
        .select({ id: vehicleDrivers.id })
        .from(vehicleDrivers)
        .where(and(eq(vehicleDrivers.vehicleId, vehicleId), eq(vehicleDrivers.role, 'conductor')))
        .limit(1);
      await db
        .insert(vehicleDrivers)
        .values({ id: uuidv7(), vehicleId, driverId, role: titular ? 'relevador' : 'conductor', origen: 'panel' })
        .onConflictDoNothing();
    }
    return encontrados.map((v) => v.plate).sort();
  }

  /* --------------------------------------------------------- vehículos */

  /** Da de alta un vehículo. La placa y el número interno no se repiten. */
  async crearVehiculo(input: NuevoVehiculo, actor: AdminActor): Promise<{ id: string; plate: string }> {
    const id = uuidv7();
    const plate = input.plate.trim().toUpperCase().replace(/[\s-]/g, '');
    const internalNumber = input.internalNumber?.trim() || null;
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(vehicles).values({
          id,
          plate,
          internalNumber,
          type: input.type,
          capacity: input.capacity ?? capacidadPorTipo(input.type),
        });
        await this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role,
            action: 'Dio de alta un vehículo',
            entity: 'vehicles',
            entityId: plate,
            after: { plate, internalNumber, type: input.type },
            ip: actor.ip,
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'vehicles_plate_key')) {
        throw new AppError('VALIDATION_FAILED', `Ya existe un vehículo con la placa ${plate}.`);
      }
      if (isUniqueViolation(error, 'vehicles_internal_number_key')) {
        throw new AppError('VALIDATION_FAILED', `El número interno ${internalNumber} ya es de otro vehículo.`);
      }
      throw error;
    }
    return { id, plate };
  }

  /**
   * Cambia número interno, tipo, capacidad o si está activo. No se borra:
   * sus turnos y carreras lo siguen nombrando. Inactivo, nadie abre turno en
   * él aunque lo tenga permitido.
   */
  async editarVehiculo(vehicleId: string, cambios: CambiosVehiculo, actor: AdminActor): Promise<void> {
    // Antes de tomar el vehículo: dentro no se abre otra conexión.
    const definiciones = cambios.extra ? await this.listarCamposExtra() : [];
    try {
      await this.db.transaction(async (tx) => {
    /*
     * Lo de ahora se lee dentro de la transacción y con el vehículo tomado
     * (05/12/2026): el vehículo se edita desde su ficha y desde la de cada
     * conductor, y el SOAT y la técnico-mecánica también desde Documentos.
     * Si dos guardan a la vez, el segundo parte de lo que dejó el primero.
     */
    const [antes] = await tx
      .select({
        plate: vehicles.plate,
        internalNumber: vehicles.internalNumber,
        type: vehicles.type,
        capacity: vehicles.capacity,
        active: vehicles.active,
        brand: vehicles.brand,
        modelYear: vehicles.modelYear,
        ownerName: vehicles.ownerName,
        ownerPhone: vehicles.ownerPhone,
        soatNumber: vehicles.soatNumber,
        rtoNumber: vehicles.rtoNumber,
        fuel: vehicles.fuel,
        engineNumber: vehicles.engineNumber,
        chassisNumber: vehicles.chassisNumber,
        weightKg: vehicles.weightKg,
        registeredOn: vehicles.registeredOn,
        soatExpiresOn: vehicles.soatExpiresOn,
        rtoExpiresOn: vehicles.rtoExpiresOn,
        extra: vehicles.extra,
        eliminadoAt: vehicles.eliminadoAt,
      })
      .from(vehicles)
      .where(eq(vehicles.id, vehicleId))
      .for('no key update');
    if (!antes) throw new AppError('NOT_FOUND', 'El vehículo no existe');
    if (antes.eliminadoAt) throw new AppError('VALIDATION_FAILED', 'Este vehículo fue eliminado');

    // Lo que no viene se queda como estaba; lo que viene vacío o nulo se borra.
    const texto = (nuevo: string | null | undefined, actual: string | null) =>
      nuevo === undefined ? actual : nuevo?.trim() || null;
    const despues = {
      plate: cambios.plate?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || antes.plate,
      internalNumber: texto(cambios.internalNumber, antes.internalNumber),
      type: cambios.type ?? antes.type,
      capacity: cambios.capacity ?? antes.capacity,
      active: cambios.active ?? antes.active,
      brand: texto(cambios.brand, antes.brand),
      modelYear: cambios.modelYear === undefined ? antes.modelYear : cambios.modelYear,
      ownerName: texto(cambios.ownerName, antes.ownerName),
      ownerPhone: texto(cambios.ownerPhone, antes.ownerPhone),
      soatNumber: texto(cambios.soatNumber, antes.soatNumber),
      rtoNumber: texto(cambios.rtoNumber, antes.rtoNumber),
      fuel: texto(cambios.fuel, antes.fuel),
      engineNumber: texto(cambios.engineNumber, antes.engineNumber),
      chassisNumber: texto(cambios.chassisNumber, antes.chassisNumber),
      weightKg: cambios.weightKg === undefined ? antes.weightKg : cambios.weightKg,
      registeredOn: cambios.registeredOn === undefined ? antes.registeredOn : cambios.registeredOn,
      soatExpiresOn: cambios.soatExpiresOn === undefined ? antes.soatExpiresOn : cambios.soatExpiresOn,
      rtoExpiresOn: cambios.rtoExpiresOn === undefined ? antes.rtoExpiresOn : cambios.rtoExpiresOn,
      extra: cambios.extra ? this.extraValidado(definiciones, 'vehiculo', antes.extra, cambios.extra) : antes.extra,
    };
    const accion =
      despues.active !== antes.active
        ? despues.active
          ? 'Activó un vehículo'
          : 'Desactivó un vehículo'
        : despues.plate !== antes.plate
          ? 'Corrigió la placa de un vehículo'
          : 'Editó un vehículo';

        // La cédula del propietario va cifrada y no entra en la bitácora.
        const cedulaDelPropietario =
          cambios.ownerCedula === undefined
            ? {}
            : {
                ownerDocumentEncrypted: cambios.ownerCedula
                  ? encryptColumn(loadEnv().ENCRYPTION_KEY, cambios.ownerCedula.replace(/\D/g, ''))
                  : null,
              };
        await tx
          .update(vehicles)
          .set({ ...despues, ...cedulaDelPropietario, updatedAt: new Date() })
          .where(eq(vehicles.id, vehicleId));
        // El propietario es una persona: tampoco quedan su nombre ni su celular (16/12/2026).
        const [nombreAntes, nombreDespues] = marcas(antes.ownerName, despues.ownerName);
        const [celularAntes, celularDespues] = marcas(antes.ownerPhone, despues.ownerPhone);
        await this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role,
            action: accion,
            entity: 'vehicles',
            entityId: antes.plate,
            before: { ...antes, ownerName: nombreAntes, ownerPhone: celularAntes },
            after: { ...despues, ownerName: nombreDespues, ownerPhone: celularDespues },
            ip: actor.ip,
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'vehicles_internal_number_key')) {
        throw new AppError('VALIDATION_FAILED', `El número interno ${cambios.internalNumber?.trim()} ya es de otro vehículo.`);
      }
      if (isUniqueViolation(error, 'vehicles_plate_key')) {
        throw new AppError('VALIDATION_FAILED', `La placa ${cambios.plate?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')} ya es de otro vehículo.`);
      }
      throw error;
    }
  }

  /* --------------------------------------------------- campos adicionales */

  /** Los campos adicionales que definió la oficina, activos y desactivados. */
  async listarCamposExtra(): Promise<CampoExtra[]> {
    return this.db
      .select({
        id: camposExtra.id,
        entidad: camposExtra.entidad,
        nombre: camposExtra.nombre,
        tipo: camposExtra.tipo,
        activo: camposExtra.activo,
      })
      .from(camposExtra)
      .orderBy(camposExtra.entidad, camposExtra.createdAt);
  }

  async crearCampoExtra(
    input: { entidad: CampoExtra['entidad']; nombre: string; tipo: CampoExtra['tipo'] },
    actor: AdminActor,
  ): Promise<CampoExtra> {
    const delaEntidad = (await this.listarCamposExtra()).filter((c) => c.entidad === input.entidad && c.activo);
    if (delaEntidad.length >= MAX_CAMPOS_EXTRA) {
      throw new AppError('VALIDATION_FAILED', `Ya hay ${MAX_CAMPOS_EXTRA} campos adicionales: desactive uno antes de crear otro.`);
    }
    const campo: CampoExtra = { id: uuidv7(), entidad: input.entidad, nombre: input.nombre.trim(), tipo: input.tipo, activo: true };
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(camposExtra).values(campo);
        await this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role,
            action: 'Creó un campo adicional',
            entity: 'campos_extra',
            entityId: `${campo.entidad}: ${campo.nombre}`,
            after: { tipo: campo.tipo },
            ip: actor.ip,
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'campos_extra_nombre_key')) {
        throw new AppError('VALIDATION_FAILED', `Ya existe un campo «${campo.nombre}». Si está desactivado, actívelo de nuevo.`);
      }
      throw error;
    }
    return campo;
  }

  /** Cambia el nombre de un campo o lo desactiva. El tipo no se cambia: lo escrito dejaría de servir. */
  async cambiarCampoExtra(id: string, cambios: { nombre?: string; activo?: boolean }, actor: AdminActor): Promise<void> {
    const [antes] = await this.db.select().from(camposExtra).where(eq(camposExtra.id, id)).limit(1);
    if (!antes) throw new AppError('NOT_FOUND', 'Ese campo no existe');
    const despues = { nombre: cambios.nombre?.trim() || antes.nombre, activo: cambios.activo ?? antes.activo };
    try {
      await this.db.transaction(async (tx) => {
        await tx.update(camposExtra).set(despues).where(eq(camposExtra.id, id));
        await this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role,
            action: despues.activo !== antes.activo ? (despues.activo ? 'Activó un campo adicional' : 'Desactivó un campo adicional') : 'Cambió el nombre de un campo adicional',
            entity: 'campos_extra',
            entityId: `${antes.entidad}: ${antes.nombre}`,
            before: { nombre: antes.nombre, activo: antes.activo },
            after: despues,
            ip: actor.ip,
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'campos_extra_nombre_key')) {
        throw new AppError('VALIDATION_FAILED', `Ya existe un campo «${despues.nombre}».`);
      }
      throw error;
    }
  }

  /**
   * Los valores adicionales de una ficha tras aplicar los cambios: solo de
   * campos activos de esa entidad, con el formato de su tipo. Vacío borra.
   */
  private extraValidado(
    definiciones: CampoExtra[],
    entidad: CampoExtra['entidad'],
    actual: Record<string, string>,
    cambios: Record<string, string>,
  ): Record<string, string> {
    const campos = new Map(definiciones.filter((c) => c.entidad === entidad && c.activo).map((c) => [c.id, c]));
    const resultado = { ...actual };
    for (const [id, valor] of Object.entries(cambios)) {
      const campo = campos.get(id);
      if (!campo) {
        // De un campo desactivado solo se rechaza escribir algo nuevo: lo que
        // la ficha ya traía viaja de vuelta tal cual y no es un cambio.
        if ((actual[id] ?? '') === valor.trim()) continue;
        throw new AppError('VALIDATION_FAILED', 'Uno de los campos adicionales ya no está en uso: recargue la página.');
      }
      if (!valorDeCampoExtraValido(campo.tipo, valor)) {
        throw new AppError('VALIDATION_FAILED', `«${campo.nombre}» no tiene un valor válido.`);
      }
      const limpio = valor.trim();
      if (limpio === '') delete resultado[id];
      else resultado[id] = limpio;
    }
    return resultado;
  }

  /* ----------------------------------------------------------- consultas */

  /**
   * Los vehículos dados de alta, cada uno con quiénes lo pueden manejar.
   *
   * `quienes` son los nombres (26/11/2026): antes solo iba la cuenta, y para
   * saber quién maneja un carro había que abrir conductor por conductor.
   */
  async listVehicles() {
    const filas = await this.db
      .select({
        id: vehicles.id,
        plate: vehicles.plate,
        internalNumber: vehicles.internalNumber,
        type: vehicles.type,
        capacity: vehicles.capacity,
        active: vehicles.active,
        brand: vehicles.brand,
        modelYear: vehicles.modelYear,
        ownerName: vehicles.ownerName,
        soatExpiresOn: vehicles.soatExpiresOn,
        rtoExpiresOn: vehicles.rtoExpiresOn,
        extra: vehicles.extra,
        /** Lo primero que se le vence, contando lo que agregó la oficina. */
        papelesVence: sql<string | null>`(
          select least("vehicles"."soat_expires_on", "vehicles"."rto_expires_on", min(doc.vence_el))::text
          from (select 1) uno
          left join documents doc on doc.vehicle_id = "vehicles"."id"
            and exists (select 1 from document_types t where t.id = doc.type_id and t.activo)
        )`,
        /*
         * Cuántos conductores vigentes lo tienen permitido.
         *
         * Escrito a mano y con alias, no con las columnas de Drizzle: en una
         * consulta de una sola tabla Drizzle las escribe sin el nombre de la
         * tabla, y la subconsulta quedaba con `"id" = "driver_id"`, que
         * Postgres rechaza por ambiguo. Toda la lista de vehículos fallaba.
         */
        conductores: sql<number>`(
          select count(*)::int from vehicle_drivers vd
          join drivers d on d.id = vd.driver_id
          where vd.vehicle_id = "vehicles"."id" and d.eliminado_at is null
        )`,
      })
      .from(vehicles)
      .where(isNull(vehicles.eliminadoAt))
      .orderBy(vehicles.internalNumber, vehicles.plate);

    const vinculos = await this.db
      .select({
        vehicleId: vehicleDrivers.vehicleId,
        id: drivers.id,
        code: drivers.code,
        name: drivers.name,
        activo: drivers.active,
        rol: vehicleDrivers.role,
      })
      .from(vehicleDrivers)
      .innerJoin(drivers, eq(drivers.id, vehicleDrivers.driverId))
      .where(isNull(drivers.eliminadoAt))
      .orderBy(drivers.name);
    const porVehiculo = new Map<string, { id: string; code: string; name: string; activo: boolean; rol: string }[]>();
    for (const { vehicleId, ...quien } of vinculos) {
      porVehiculo.set(vehicleId, [...(porVehiculo.get(vehicleId) ?? []), quien]);
    }
    return filas.map((fila) => ({ ...fila, quienes: porVehiculo.get(fila.id) ?? [] }));
  }

  /**
   * Buscar por cédula en Conductores (07/12/2026). La cédula no viaja al panel,
   * así que se busca aquí por su huella: solo con la cédula completa, y solo
   * devuelve qué conductores la tienen, sin descifrar la de nadie. Si salen
   * dos, es una persona cargada dos veces.
   */
  async idsPorCedula(texto: string): Promise<string[]> {
    const cedula = texto.replace(/\D/g, '');
    if (cedula.length < 6 || cedula.length > 10) return [];
    const filas = await this.db
      .select({ id: drivers.id })
      .from(drivers)
      .where(and(eq(drivers.documentHash, documentHash(loadEnv().ENCRYPTION_KEY, cedula)), isNull(drivers.eliminadoAt)));
    return filas.map((f) => f.id);
  }

  /** Si tiene turno abierto; la oficina lo necesita antes de desactivarlo. */
  async hasOpenShift(driverId: string): Promise<boolean> {
    const [fila] = await this.db
      .select({ id: driverShifts.id })
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .limit(1);
    return Boolean(fila);
  }
}
