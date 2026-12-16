import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { fechaIsoValida } from '@tax/shared';
import { AppError } from '../../common/problem';
import { isUniqueViolation } from '../../common/pg-errors';
import { zodBody } from '../../common/zod.pipe';
import { DB, type Database } from '../../db/db.module';
import {
  documentos,
  drivers,
  excepcionesDeDocumentos,
  reglasDeFlota,
  tiposDeDocumento,
  vehicleDrivers,
  vehicles,
} from '../../db/schema';
import { decryptColumn } from '../../common/crypto';
import { loadEnv } from '../../config/env';
import { AuditService } from '../audit/audit.service';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { FleetService } from './fleet.service';

/**
 * Documentos de la flota (29/11/2026): qué se exige, la fecha de cada uno,
 * las reglas de los recordatorios y las excepciones.
 *
 * Los tres de siempre —licencia, SOAT y técnico-mecánica— guardan la fecha
 * en su columna; los demás, en `documents`. Aquí se escriben todos por la
 * misma puerta para que el panel no tenga que saber dónde vive cada uno.
 */

const fecha = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha va como AAAA-MM-DD')
  .refine(fechaIsoValida, 'Esa fecha no existe');

const nuevoTipoSchema = z.object({
  nombre: z.string().trim().min(3, 'Escriba el nombre del documento').max(60),
  entidad: z.enum(['conductor', 'vehiculo']),
  avisa: z.boolean().default(true),
  bloquea: z.boolean().default(false),
});

const cambiosDeTipoSchema = z
  .object({
    nombre: z.string().trim().min(3).max(60).optional(),
    avisa: z.boolean().optional(),
    bloquea: z.boolean().optional(),
    activo: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'No hay nada que cambiar');

const reglasSchema = z
  .object({
    bloqueo: z.boolean().optional(),
    /** Días de anticipación: de 1 a 6 plazos, entre 1 y 180 días, sin repetir. */
    diasDeAviso: z
      .array(z.number().int().min(1).max(180))
      .min(1, 'Deje al menos un plazo')
      .max(6)
      .refine((v) => new Set(v).size === v.length, 'Hay un plazo repetido')
      .optional(),
    avisarAlConductor: z.boolean().optional(),
    avisarALaOficina: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'No hay nada que cambiar');

const valorSchema = z
  .object({
    entidad: z.enum(['conductor', 'vehiculo']),
    /** El id del conductor o del vehículo. */
    de: z.string().uuid(),
    /** La clave del documento: `licencia`, `soat`, `tarjeta_operacion`… */
    clave: z.string().trim().min(1).max(60),
    /** `AAAA-MM-DD`, o nulo para borrarla. Si no viene, no se toca. */
    venceEl: fecha.nullable().optional(),
    /** El número del documento; nulo o vacío para borrarlo. */
    numero: z.string().trim().max(60).nullable().optional(),
  })
  .refine((v) => v.venceEl !== undefined || v.numero !== undefined, 'No hay nada que cambiar');

const excepcionSchema = z
  .object({
    driverId: z.string().uuid().optional(),
    vehicleId: z.string().uuid().optional(),
    motivo: z.string().trim().min(5, 'Escriba el motivo (al menos 5 letras)').max(300),
    /** Hasta cuándo vale, en ISO. Máximo 30 días: es una excepción, no un permiso. */
    hasta: z.string().datetime({ offset: true }),
  })
  .refine((v) => Boolean(v.driverId) !== Boolean(v.vehicleId), 'La excepción es de un conductor o de un vehículo');

const MAXIMO_DE_EXCEPCION_MS = 30 * 86_400_000;

/** `Tarjeta de operación` → `tarjeta_de_operacion`. */
function claveDe(nombre: string): string {
  return nombre
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
}

interface Quien {
  id: string;
  name: string;
  role: string;
  ip: string;
}

@Injectable()
export class DocumentosService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly fleet: FleetService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /* ------------------------------------------------------- qué se exige --- */

  tipos() {
    return this.db.select().from(tiposDeDocumento).orderBy(asc(tiposDeDocumento.orden), asc(tiposDeDocumento.nombre));
  }

  async crearTipo(entrada: z.infer<typeof nuevoTipoSchema>, quien: Quien) {
    const clave = claveDe(entrada.nombre);
    if (!clave) throw new AppError('VALIDATION_FAILED', 'Ese nombre no sirve: use letras o números.');
    const [ya] = await this.db.select().from(tiposDeDocumento).where(eq(tiposDeDocumento.clave, clave)).limit(1);
    /*
     * Uno que se dejó de exigir vuelve con sus fechas (15/12/2026): antes
     * decía «ya existe», no se veía en ninguna parte y no había cómo
     * recuperarlo desde el panel.
     */
    if (ya && !ya.activo && ya.entidad === entrada.entidad) {
      await this.cambiarTipo(ya.id, { activo: true, avisa: entrada.avisa, bloquea: entrada.bloquea }, quien);
      return { id: ya.id, clave };
    }
    if (ya) {
      const dueno = ya.entidad === 'conductor' ? 'del conductor' : 'del vehículo';
      throw new AppError('VALIDATION_FAILED', `Ya existe un documento ${dueno} llamado «${ya.nombre}». Use otro nombre.`);
    }
    const [{ maximo } = { maximo: 0 }] = await this.db.select({ maximo: sql<number>`coalesce(max(${tiposDeDocumento.orden}), 0)::int` }).from(tiposDeDocumento);
    const id = uuidv7();
    await this.db.insert(tiposDeDocumento).values({ id, clave, ...entrada, orden: maximo + 10 });
    await this.audit.record({
      actorId: quien.id,
      actorName: quien.name,
      role: quien.role,
      action: 'Agregó un documento exigido',
      entity: 'document_types',
      entityId: clave,
      after: entrada,
      ip: quien.ip,
    });
    return { id, clave };
  }

  async cambiarTipo(id: string, cambios: z.infer<typeof cambiosDeTipoSchema>, quien: Quien): Promise<void> {
    const [antes] = await this.db.select().from(tiposDeDocumento).where(eq(tiposDeDocumento.id, id)).limit(1);
    if (!antes) throw new AppError('NOT_FOUND', 'Ese documento no existe.');
    if (antes.fijo && (cambios.avisa === false || cambios.bloquea === false || cambios.activo === false)) {
      throw new AppError(
        'VALIDATION_FAILED',
        `${antes.nombre} es obligatorio: siempre avisa y siempre bloquea. Lo que se puede apagar es el bloqueo general.`,
      );
    }
    await this.db.update(tiposDeDocumento).set(cambios).where(eq(tiposDeDocumento.id, id));
    await this.audit.record({
      actorId: quien.id,
      actorName: quien.name,
      role: quien.role,
      action: 'Cambió un documento exigido',
      entity: 'document_types',
      entityId: antes.clave,
      before: { nombre: antes.nombre, avisa: antes.avisa, bloquea: antes.bloquea, activo: antes.activo },
      after: cambios,
      ip: quien.ip,
    });
  }

  /* --------------------------------------------------------------- reglas --- */

  reglas() {
    return this.fleet.reglasDeDocumentos();
  }

  async cambiarReglas(cambios: z.infer<typeof reglasSchema>, quien: Quien) {
    const antes = await this.fleet.reglasDeDocumentos();
    const despues = {
      bloquearPorDocumentos: cambios.bloqueo ?? antes.bloqueo,
      // De mayor a menor: así se leen en pantalla y en la bitácora.
      diasDeAviso: [...(cambios.diasDeAviso ?? antes.diasDeAviso)].sort((a, b) => b - a),
      avisarAlConductor: cambios.avisarAlConductor ?? antes.avisarAlConductor,
      avisarALaOficina: cambios.avisarALaOficina ?? antes.avisarALaOficina,
    };
    await this.db
      .insert(reglasDeFlota)
      .values({ id: 1, ...despues })
      .onConflictDoUpdate({ target: reglasDeFlota.id, set: { ...despues, updatedAt: new Date() } });
    await this.audit.record({
      actorId: quien.id,
      actorName: quien.name,
      role: quien.role,
      action:
        cambios.bloqueo !== undefined && cambios.bloqueo !== antes.bloqueo
          ? cambios.bloqueo
            ? 'Activó el bloqueo por documentos vencidos'
            : 'Desactivó el bloqueo por documentos vencidos'
          : 'Cambió las reglas de los recordatorios de documentos',
      entity: 'fleet_rules',
      entityId: 'documentos',
      before: { ...antes },
      after: { ...antes, ...cambios, diasDeAviso: despues.diasDeAviso },
      ip: quien.ip,
    });
    return this.fleet.reglasDeDocumentos();
  }

  /* ------------------------------------------------- la fecha y el número --- */

  /**
   * Guarda la fecha o el número de un documento de un conductor o de un
   * vehículo. Lo que no viene no se toca; `null` lo borra.
   */
  async guardarValor(entrada: z.infer<typeof valorSchema>, quien: Quien): Promise<void> {
    const [tipo] = await this.db.select().from(tiposDeDocumento).where(eq(tiposDeDocumento.clave, entrada.clave)).limit(1);
    if (!tipo || !tipo.activo) throw new AppError('NOT_FOUND', 'Ese documento no está entre los que se exigen.');
    if (tipo.entidad !== entrada.entidad) {
      throw new AppError(
        'VALIDATION_FAILED',
        `${tipo.nombre} es un documento del ${tipo.entidad === 'conductor' ? 'conductor' : 'vehículo'}.`,
      );
    }
    const numero = entrada.numero === undefined ? undefined : entrada.numero?.trim() || null;
    const quienEs = await this.nombreDe(entrada.entidad, entrada.de);

    if (tipo.fijo) {
      if (tipo.clave === 'licencia') {
        await this.db
          .update(drivers)
          .set({
            ...(entrada.venceEl !== undefined ? { licenseExpiresOn: entrada.venceEl } : {}),
            ...(numero !== undefined ? { licenseNumber: numero } : {}),
            updatedAt: new Date(),
          })
          .where(eq(drivers.id, entrada.de));
      } else {
        const esSoat = tipo.clave === 'soat';
        await this.db
          .update(vehicles)
          .set({
            ...(entrada.venceEl !== undefined ? (esSoat ? { soatExpiresOn: entrada.venceEl } : { rtoExpiresOn: entrada.venceEl }) : {}),
            ...(numero !== undefined ? (esSoat ? { soatNumber: numero } : { rtoNumber: numero }) : {}),
            updatedAt: new Date(),
          })
          .where(eq(vehicles.id, entrada.de));
      }
    } else {
      const dueno = entrada.entidad === 'conductor' ? { driverId: entrada.de } : { vehicleId: entrada.de };
      const [ya] = await this.db
        .select({ id: documentos.id })
        .from(documentos)
        .where(
          and(
            eq(documentos.tipoId, tipo.id),
            entrada.entidad === 'conductor' ? eq(documentos.driverId, entrada.de) : eq(documentos.vehicleId, entrada.de),
          ),
        )
        .limit(1);
      const valores = {
        ...(entrada.venceEl !== undefined ? { venceEl: entrada.venceEl } : {}),
        ...(numero !== undefined ? { numero } : {}),
        updatedBy: quien.id,
        updatedAt: new Date(),
      };
      const delDueno = and(
        eq(documentos.tipoId, tipo.id),
        entrada.entidad === 'conductor' ? eq(documentos.driverId, entrada.de) : eq(documentos.vehicleId, entrada.de),
      );
      if (ya) await this.db.update(documentos).set(valores).where(eq(documentos.id, ya.id));
      else {
        try {
          await this.db.insert(documentos).values({ id: uuidv7(), tipoId: tipo.id, ...dueno, ...valores });
        } catch (error) {
          // Un doble clic: el otro guardado lo creó primero. Se actualiza ese.
          if (!isUniqueViolation(error)) throw error;
          await this.db.update(documentos).set(valores).where(delDueno);
        }
      }
    }

    await this.audit.record({
      actorId: quien.id,
      actorName: quien.name,
      role: quien.role,
      action: `Actualizó ${tipo.nombre}`,
      entity: entrada.entidad === 'conductor' ? 'drivers' : 'vehicles',
      entityId: quienEs,
      after: {
        ...(entrada.venceEl !== undefined ? { vence: entrada.venceEl } : {}),
        // El número de un papel de la persona es un dato suyo y la bitácora no
        // se borra (16/12/2026): solo se dice si lo pusieron o lo quitaron.
        ...(numero !== undefined ? { numero: entrada.entidad === 'conductor' ? (numero ? 'registrado' : null) : numero } : {}),
      },
      ip: quien.ip,
    });
  }

  /** El código del conductor o la placa del vehículo; falla si no existe. */
  private async nombreDe(entidad: 'conductor' | 'vehiculo', id: string): Promise<string> {
    if (entidad === 'conductor') {
      const [d] = await this.db.select({ code: drivers.code, eliminadoAt: drivers.eliminadoAt }).from(drivers).where(eq(drivers.id, id)).limit(1);
      if (!d || d.eliminadoAt) throw new AppError('NOT_FOUND', 'Ese conductor no existe.');
      return d.code;
    }
    const [v] = await this.db.select({ plate: vehicles.plate, eliminadoAt: vehicles.eliminadoAt }).from(vehicles).where(eq(vehicles.id, id)).limit(1);
    if (!v || v.eliminadoAt) throw new AppError('NOT_FOUND', 'Ese vehículo no existe.');
    return v.plate;
  }

  /* --------------------------------------------------------------- fichas --- */

  /** Lo que se exige a un conductor o a un vehículo, con lo que tiene registrado. */
  private async documentosDe(
    entidad: 'conductor' | 'vehiculo',
    id: string,
    fijos: Record<string, { venceEl: string | null; numero: string | null }>,
  ) {
    const tipos = await this.db
      .select()
      .from(tiposDeDocumento)
      .where(and(eq(tiposDeDocumento.entidad, entidad), eq(tiposDeDocumento.activo, true)))
      .orderBy(asc(tiposDeDocumento.orden), asc(tiposDeDocumento.nombre));
    const guardados = await this.db
      .select({ tipoId: documentos.tipoId, numero: documentos.numero, venceEl: documentos.venceEl })
      .from(documentos)
      .where(entidad === 'conductor' ? eq(documentos.driverId, id) : eq(documentos.vehicleId, id));
    const porTipo = new Map(guardados.map((d) => [d.tipoId, d]));
    return tipos.map((t) => {
      const valor = t.fijo ? fijos[t.clave] : porTipo.get(t.id);
      return {
        clave: t.clave,
        nombre: t.nombre,
        fijo: t.fijo,
        avisa: t.avisa,
        bloquea: t.bloquea,
        numero: valor?.numero ?? null,
        venceEl: valor?.venceEl ?? null,
      };
    });
  }

  /** La excepción en pie de un conductor o de un vehículo, si tiene. */
  private async excepcionDe(entidad: 'conductor' | 'vehiculo', id: string) {
    const [fila] = await this.db
      .select({
        id: excepcionesDeDocumentos.id,
        motivo: excepcionesDeDocumentos.motivo,
        hasta: excepcionesDeDocumentos.hasta,
        autorizo: excepcionesDeDocumentos.createdByName,
      })
      .from(excepcionesDeDocumentos)
      .where(
        and(
          isNull(excepcionesDeDocumentos.revokedAt),
          gt(excepcionesDeDocumentos.hasta, new Date()),
          entidad === 'conductor' ? eq(excepcionesDeDocumentos.driverId, id) : eq(excepcionesDeDocumentos.vehicleId, id),
        ),
      )
      .orderBy(desc(excepcionesDeDocumentos.hasta))
      .limit(1);
    return fila ? { ...fila, hasta: fila.hasta.toISOString() } : null;
  }

  /** Una cédula cifrada, legible; nula si no hay o no se puede descifrar. */
  private cedulaLegible(cifrada: string | null): string | null {
    if (!cifrada) return null;
    try {
      return decryptColumn(loadEnv().ENCRYPTION_KEY, cifrada);
    } catch {
      return null;
    }
  }

  /**
   * Todo lo de un conductor para su ficha (29/11/2026). `verPersonal` es de
   * quien puede gestionar conductores: sin él, la cédula, la dirección, la
   * fecha de nacimiento y el contacto de emergencia no salen de la API.
   */
  async fichaDeConductor(id: string, verPersonal: boolean) {
    const [d] = await this.db.select().from(drivers).where(and(eq(drivers.id, id), isNull(drivers.eliminadoAt))).limit(1);
    if (!d) throw new AppError('NOT_FOUND', 'Ese conductor no existe.');

    const carros = await this.db
      .select({
        id: vehicles.id,
        plate: vehicles.plate,
        internalNumber: vehicles.internalNumber,
        brand: vehicles.brand,
        modelYear: vehicles.modelYear,
        capacity: vehicles.capacity,
        active: vehicles.active,
        role: vehicleDrivers.role,
        /** Si lo puso el listado maestro o la oficina: la próxima carga del Excel manda sobre el rol. */
        origen: vehicleDrivers.origen,
        soatExpiresOn: vehicles.soatExpiresOn,
        soatNumber: vehicles.soatNumber,
        rtoExpiresOn: vehicles.rtoExpiresOn,
        rtoNumber: vehicles.rtoNumber,
        /** Lo primero que se le vence a ese carro. */
        vence: sql<string | null>`(
          select least(${vehicles.soatExpiresOn}, ${vehicles.rtoExpiresOn}, min(doc.vence_el))::text
          from (select 1) uno
          left join documents doc on doc.vehicle_id = ${vehicles.id}
            and exists (select 1 from document_types t where t.id = doc.type_id and t.activo)
        )`,
      })
      .from(vehicleDrivers)
      .innerJoin(vehicles, eq(vehicles.id, vehicleDrivers.vehicleId))
      .where(eq(vehicleDrivers.driverId, id))
      .orderBy(vehicles.internalNumber, vehicles.plate);

    return {
      id: d.id,
      code: d.code,
      name: d.name,
      phone: d.phone,
      active: d.active,
      licenseCategory: d.licenseCategory,
      licenseRestriction: d.licenseRestriction,
      personales: verPersonal
        ? {
            cedula: this.cedulaLegible(d.documentEncrypted),
            /** Tiene huella pero no se puede leer: hay que volver a escribirla. */
            cedulaIlegible: Boolean(d.documentHash) && !this.cedulaLegible(d.documentEncrypted),
            address: d.address,
            birthDate: d.birthDate,
            emergencyName: d.emergencyName,
            emergencyPhone: d.emergencyPhone,
          }
        : null,
      documentos: await this.documentosDe('conductor', id, {
        licencia: { venceEl: d.licenseExpiresOn, numero: d.licenseNumber },
      }),
      /*
       * Cada carro con sus documentos uno por uno (04/12/2026): la ficha los
       * muestra en un cuadro vehículo × documento. Son pocos carros por
       * conductor, así que se piden uno a uno.
       */
      vehiculos: await Promise.all(
        carros.map(async ({ soatExpiresOn, soatNumber, rtoExpiresOn, rtoNumber, ...c }) => ({
          ...c,
          documentos: (
            await this.documentosDe('vehiculo', c.id, {
              soat: { venceEl: soatExpiresOn, numero: soatNumber },
              tecnomecanica: { venceEl: rtoExpiresOn, numero: rtoNumber },
            })
          ).map((doc) => ({ clave: doc.clave, nombre: doc.nombre, venceEl: doc.venceEl, numero: doc.numero })),
        })),
      ),
      excepcion: await this.excepcionDe('conductor', id),
      reglas: await this.fleet.reglasDeDocumentos(),
    };
  }

  /** Todo lo de un vehículo para su ficha; la cédula del propietario, solo con `verPersonal`. */
  async fichaDeVehiculo(id: string, verPersonal: boolean) {
    const [v] = await this.db.select().from(vehicles).where(eq(vehicles.id, id)).limit(1);
    // Uno eliminado ya no tiene ficha: su historial se lee en las carreras.
    if (!v || v.eliminadoAt) throw new AppError('NOT_FOUND', 'Ese vehículo no existe.');

    const quienes = await this.db
      .select({
        id: drivers.id,
        code: drivers.code,
        name: drivers.name,
        active: drivers.active,
        role: vehicleDrivers.role,
        licenciaVence: drivers.licenseExpiresOn,
      })
      .from(vehicleDrivers)
      .innerJoin(drivers, eq(drivers.id, vehicleDrivers.driverId))
      .where(and(eq(vehicleDrivers.vehicleId, id), isNull(drivers.eliminadoAt)))
      .orderBy(vehicleDrivers.role, drivers.name);

    const { ownerDocumentEncrypted, ...resto } = v;
    return {
      ...resto,
      ownerCedula: verPersonal ? this.cedulaLegible(ownerDocumentEncrypted) : null,
      tieneCedulaDelPropietario: Boolean(ownerDocumentEncrypted),
      documentos: await this.documentosDe('vehiculo', id, {
        soat: { venceEl: v.soatExpiresOn, numero: v.soatNumber },
        tecnomecanica: { venceEl: v.rtoExpiresOn, numero: v.rtoNumber },
      }),
      conductores: quienes,
      excepcion: await this.excepcionDe('vehiculo', id),
      reglas: await this.fleet.reglasDeDocumentos(),
    };
  }

  /* ----------------------------------------------------------- excepciones --- */

  /** Las que están en pie, y las últimas que ya no: para ver quién autorizó qué. */
  async excepciones() {
    const filas = await this.db
      .select({
        id: excepcionesDeDocumentos.id,
        driverId: excepcionesDeDocumentos.driverId,
        vehicleId: excepcionesDeDocumentos.vehicleId,
        conductor: drivers.name,
        codigo: drivers.code,
        placa: vehicles.plate,
        movil: vehicles.internalNumber,
        motivo: excepcionesDeDocumentos.motivo,
        hasta: excepcionesDeDocumentos.hasta,
        autorizo: excepcionesDeDocumentos.createdByName,
        creada: excepcionesDeDocumentos.createdAt,
        retirada: excepcionesDeDocumentos.revokedAt,
        retiro: excepcionesDeDocumentos.revokedByName,
        conductorEliminado: drivers.eliminadoAt,
        conductorActivo: drivers.active,
        vehiculoActivo: vehicles.active,
      })
      .from(excepcionesDeDocumentos)
      .leftJoin(drivers, eq(drivers.id, excepcionesDeDocumentos.driverId))
      .leftJoin(vehicles, eq(vehicles.id, excepcionesDeDocumentos.vehicleId))
      .orderBy(desc(excepcionesDeDocumentos.createdAt))
      .limit(200);
    const ahora = Date.now();
    return filas.map(({ conductorEliminado, conductorActivo, vehiculoActivo, ...f }) => ({
      ...f,
      // La de un conductor eliminado o desactivado, o la de un carro dado de
      // baja, ya no deja trabajar a nadie: no se muestra como vigente
      // (29/11/2026). Antes la lista decía 5 vigentes y el resumen, 1.
      vigente:
        !f.retirada &&
        f.hasta.getTime() > ahora &&
        (f.driverId ? !conductorEliminado && conductorActivo !== false : vehiculoActivo !== false),
    }));
  }

  async crearExcepcion(entrada: z.infer<typeof excepcionSchema>, quien: Quien) {
    const hasta = new Date(entrada.hasta);
    const falta = hasta.getTime() - Date.now();
    if (falta <= 0) throw new AppError('VALIDATION_FAILED', 'Esa fecha ya pasó.');
    if (falta > MAXIMO_DE_EXCEPCION_MS) {
      throw new AppError('VALIDATION_FAILED', 'Una excepción dura máximo 30 días. Si necesita más, actualice la fecha del documento.');
    }
    const entidad = entrada.driverId ? 'conductor' : 'vehiculo';
    const de = (entrada.driverId ?? entrada.vehicleId)!;
    const quienEs = await this.nombreDe(entidad, de);

    // Una sola en pie por conductor o por carro: la nueva reemplaza a la anterior.
    await this.db
      .update(excepcionesDeDocumentos)
      .set({ revokedAt: new Date(), revokedByName: `${quien.name} (reemplazada)` })
      .where(
        and(
          isNull(excepcionesDeDocumentos.revokedAt),
          gt(excepcionesDeDocumentos.hasta, new Date()),
          or(
            entrada.driverId ? eq(excepcionesDeDocumentos.driverId, entrada.driverId) : undefined,
            entrada.vehicleId ? eq(excepcionesDeDocumentos.vehicleId, entrada.vehicleId) : undefined,
          ),
        ),
      );
    const id = uuidv7();
    await this.db.insert(excepcionesDeDocumentos).values({
      id,
      driverId: entrada.driverId ?? null,
      vehicleId: entrada.vehicleId ?? null,
      motivo: entrada.motivo,
      hasta,
      createdBy: quien.id,
      createdByName: quien.name,
    });
    await this.audit.record({
      actorId: quien.id,
      actorName: quien.name,
      role: quien.role,
      action: entidad === 'conductor' ? 'Habilitó a un conductor por excepción' : 'Habilitó un vehículo por excepción',
      entity: entidad === 'conductor' ? 'drivers' : 'vehicles',
      entityId: quienEs,
      after: { motivo: entrada.motivo, hasta: hasta.toISOString() },
      ip: quien.ip,
    });
    return { id, hasta: hasta.toISOString() };
  }

  async retirarExcepcion(id: string, quien: Quien): Promise<void> {
    const [fila] = await this.db.select().from(excepcionesDeDocumentos).where(eq(excepcionesDeDocumentos.id, id)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Esa excepción no existe.');
    if (fila.revokedAt || fila.hasta.getTime() <= Date.now()) return;
    await this.db
      .update(excepcionesDeDocumentos)
      .set({ revokedAt: new Date(), revokedByName: quien.name })
      .where(eq(excepcionesDeDocumentos.id, id));
    await this.audit.record({
      actorId: quien.id,
      actorName: quien.name,
      role: quien.role,
      action: 'Retiró una excepción de documentos',
      entity: 'document_exceptions',
      entityId: id,
      before: { motivo: fila.motivo, hasta: fila.hasta.toISOString() },
      ip: quien.ip,
    });
  }
}

function quienDe(request: FastifyRequest): Quien {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}

/**
 * Leer lo puede cualquiera de la oficina: saber qué se exige y quién está
 * habilitado es parte de despachar. Cambiar pide su permiso.
 */
@Controller('v1/admin/documentos')
@UseGuards(SessionGuard)
export class DocumentosController {
  constructor(private readonly servicio: DocumentosService) {}

  @Get('tipos')
  @RequierePermiso('documentos.ver')
  tipos() {
    return this.servicio.tipos();
  }

  @Post('tipos')
  @RequierePermiso('documentos.configurar')
  crearTipo(@Req() request: FastifyRequest, @Body(zodBody(nuevoTipoSchema)) body: z.infer<typeof nuevoTipoSchema>) {
    return this.servicio.crearTipo(body, quienDe(request));
  }

  @Patch('tipos/:id')
  @RequierePermiso('documentos.configurar')
  @HttpCode(204)
  async cambiarTipo(
    @Req() request: FastifyRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zodBody(cambiosDeTipoSchema)) body: z.infer<typeof cambiosDeTipoSchema>,
  ) {
    await this.servicio.cambiarTipo(id, body, quienDe(request));
  }

  @Put('reglas')
  @RequierePermiso('documentos.configurar')
  cambiarReglas(@Req() request: FastifyRequest, @Body(zodBody(reglasSchema)) body: z.infer<typeof reglasSchema>) {
    return this.servicio.cambiarReglas(body, quienDe(request));
  }

  /** La fecha o el número de un documento: desde la ficha o desde la rejilla. */
  @Put('valor')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(204)
  async guardarValor(@Req() request: FastifyRequest, @Body(zodBody(valorSchema)) body: z.infer<typeof valorSchema>) {
    await this.servicio.guardarValor(body, quienDe(request));
  }

  /**
   * La ficha completa de un conductor. La ve cualquiera de la oficina; la
   * cédula, la dirección y el contacto de emergencia, solo quien puede
   * gestionar conductores.
   */
  @Get('ficha/conductor/:id')
  // La ficha se abre desde Flota; los documentos también se ven en Documentos.
  @RequierePermiso('flota.ver', 'documentos.ver')
  fichaDeConductor(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.servicio.fichaDeConductor(id, request.user!.permissions.includes('conductores.gestionar'));
  }

  @Get('ficha/vehiculo/:id')
  @RequierePermiso('flota.ver', 'documentos.ver')
  fichaDeVehiculo(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.servicio.fichaDeVehiculo(id, request.user!.permissions.includes('conductores.gestionar'));
  }

  @Get('excepciones')
  @RequierePermiso('documentos.ver')
  excepciones() {
    return this.servicio.excepciones();
  }

  @Post('excepciones')
  @RequierePermiso('documentos.excepcion')
  crearExcepcion(@Req() request: FastifyRequest, @Body(zodBody(excepcionSchema)) body: z.infer<typeof excepcionSchema>) {
    return this.servicio.crearExcepcion(body, quienDe(request));
  }

  @Delete('excepciones/:id')
  @RequierePermiso('documentos.excepcion')
  @HttpCode(204)
  async retirarExcepcion(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    await this.servicio.retirarExcepcion(id, quienDe(request));
  }
}
