import { Body, Controller, Get, HttpCode, Inject, Injectable, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import ExcelJS from 'exceljs';
import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { ZONA_HORARIA_LOCAL, diasParaVencer } from '@tax/shared';
import { AppError } from '../../common/problem';
import { xlsxCabe } from '../../common/tamano-de-xlsx';
import { zodBody } from '../../common/zod.pipe';
import { DB, type Database } from '../../db/db.module';
import {
  cargasDeDocumentos,
  documentos,
  driverDevices,
  driverShifts,
  drivers,
  excepcionesDeDocumentos,
  recordatoriosDeDocumentos,
  tiposDeDocumento,
  vehicleDrivers,
  vehicles,
  type CambioDeCarga,
} from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { FleetService } from './fleet.service';

/**
 * Lo que la sección «Documentos» del panel necesita ver de toda la flota a la
 * vez (29/11/2026): el resumen, la agenda de lo que vence, la rejilla para
 * llenar fechas y la carga desde Excel.
 *
 * Todo sale de una sola lectura —`universo()`—: los conductores y vehículos
 * activos con sus fechas, de dónde vengan (las tres de siempre, de su
 * columna; las demás, de `documents`).
 */

type Entidad = 'conductor' | 'vehiculo';

const entidadSchema = z.object({ entidad: z.enum(['conductor', 'vehiculo']) });
const previaSchema = z.object({
  entidad: z.enum(['conductor', 'vehiculo']),
  /** El .xlsx en base64. */
  archivo: z.string().min(100, 'El archivo está vacío').max(900_000, 'El archivo es demasiado grande'),
});
const aplicarSchema = z.object({
  entidad: z.enum(['conductor', 'vehiculo']),
  cambios: z
    .array(
      z.object({
        de: z.string().uuid(),
        clave: z.string().min(1).max(60),
        venceEl: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          // Que exista: «2027-02-30» llegaba a Postgres y respondía un error 500.
          .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Esa fecha no existe'),
        /** La que se vio al revisar: si entre tanto alguien puso otra, se respeta la suya (24/12/2026). */
        antes: z.string().max(10).nullable().optional(),
      }),
    )
    .min(1, 'No hay nada que guardar')
    .max(8000),
});

/** Cuánto tiempo se puede deshacer una carga. */
const HORAS_PARA_DESHACER = 24;

const hoyEnSogamoso = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONA_HORARIA_LOCAL }).format(new Date());

const fechaReal = (a: number, m: number, d: number): string | null => {
  const f = new Date(Date.UTC(a, m - 1, d));
  if (f.getUTCFullYear() !== a || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d) return null;
  return `${String(a).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

/**
 * La fecha de una casilla de Excel, como venga: una fecha de verdad,
 * `15/03/2027`, `15-3-27`, `2027-03-15` o `150327`. `null` si está vacía;
 * `'invalida'` si hay algo escrito que no es una fecha que exista.
 */
export function leerFechaDeCasilla(valor: unknown): string | null | 'invalida' {
  if (valor === null || valor === undefined) return null;
  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) return 'invalida';
    // Excel guarda la fecha sin zona: sus partes en UTC son las que se digitaron.
    return fechaReal(valor.getUTCFullYear(), valor.getUTCMonth() + 1, valor.getUTCDate()) ?? 'invalida';
  }
  if (typeof valor === 'object') {
    // Una fórmula o un texto con formato: se mira su resultado.
    const o = valor as { result?: unknown; text?: unknown; richText?: { text: string }[] };
    if (o.result !== undefined) return leerFechaDeCasilla(o.result);
    if (typeof o.text === 'string') return leerFechaDeCasilla(o.text);
    if (Array.isArray(o.richText)) return leerFechaDeCasilla(o.richText.map((t) => t.text).join(''));
    return 'invalida';
  }
  // Una fecha de verdad en una casilla con formato de texto llega como el
  // número de serie de Excel (días desde 1900): 46203 es el 30/06/2026.
  if (typeof valor === 'number' && Number.isFinite(valor) && valor >= 30_000 && valor < 80_000) {
    const f = new Date(Date.UTC(1899, 11, 30) + Math.floor(valor) * 86_400_000);
    return fechaReal(f.getUTCFullYear(), f.getUTCMonth() + 1, f.getUTCDate()) ?? 'invalida';
  }
  const texto = String(valor).trim();
  if (!texto || /^(falta|sin fecha|-|—|n\/?a)$/i.test(texto)) return null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(texto);
  if (m) return fechaReal(Number(m[1]), Number(m[2]), Number(m[3])) ?? 'invalida';
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(texto);
  if (m) return fechaReal(m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[2]), Number(m[1])) ?? 'invalida';
  m = /^(\d{2})(\d{2})(\d{2}|\d{4})$/.exec(texto);
  if (m) return fechaReal(m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[2]), Number(m[1])) ?? 'invalida';
  return 'invalida';
}

const comoSeLee = (fecha: string | null) => (fecha ? `${fecha.slice(8, 10)}/${fecha.slice(5, 7)}/${fecha.slice(0, 4)}` : '');

interface Quien {
  id: string;
  name: string;
  role: string;
  ip: string;
}

interface Tipo {
  id: string;
  clave: string;
  nombre: string;
  entidad: Entidad;
  avisa: boolean;
  bloquea: boolean;
  fijo: boolean;
}

interface FilaDeRejilla {
  id: string;
  /** El número del móvil; para un conductor, el de su primer carro. */
  movil: string | null;
  /** La placa del vehículo; para un conductor, la de su primer carro. */
  placa: string | null;
  /** El nombre del conductor, o la marca del vehículo. */
  nombre: string;
  /** El código del conductor, o quién maneja el vehículo. */
  detalle: string;
  celular: string | null;
  enTurno: boolean;
  /** Si alguien que deba enterarse tiene la aplicación: sin eso, el aviso no le llega a nadie. */
  conAplicacion: boolean;
  excepcionHasta: string | null;
  docs: Record<string, { venceEl: string | null; numero: string | null }>;
}

@Injectable()
export class PanelDeDocumentosService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly fleet: FleetService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Toda la flota activa con sus fechas, en una lectura. */
  private async universo() {
    const [tipos, cond, veh, vinculos, extras, conApp, turnos, excepciones, reglas] = await Promise.all([
      this.db.select().from(tiposDeDocumento).where(eq(tiposDeDocumento.activo, true)).orderBy(asc(tiposDeDocumento.orden)),
      this.db
        .select({
          id: drivers.id,
          code: drivers.code,
          name: drivers.name,
          phone: drivers.phone,
          licencia: drivers.licenseExpiresOn,
          licenciaNumero: drivers.licenseNumber,
        })
        .from(drivers)
        .where(and(eq(drivers.active, true), isNull(drivers.eliminadoAt)))
        .orderBy(drivers.name),
      this.db
        .select({
          id: vehicles.id,
          plate: vehicles.plate,
          internalNumber: vehicles.internalNumber,
          brand: vehicles.brand,
          soat: vehicles.soatExpiresOn,
          soatNumero: vehicles.soatNumber,
          rto: vehicles.rtoExpiresOn,
          rtoNumero: vehicles.rtoNumber,
        })
        .from(vehicles)
        .where(eq(vehicles.active, true))
        .orderBy(vehicles.internalNumber, vehicles.plate),
      this.db.select({ driverId: vehicleDrivers.driverId, vehicleId: vehicleDrivers.vehicleId, role: vehicleDrivers.role }).from(vehicleDrivers),
      this.db
        .select({ tipoId: documentos.tipoId, driverId: documentos.driverId, vehicleId: documentos.vehicleId, venceEl: documentos.venceEl, numero: documentos.numero })
        .from(documentos),
      this.db.selectDistinct({ driverId: driverDevices.driverId }).from(driverDevices).where(isNull(driverDevices.revokedAt)),
      this.db.select({ driverId: driverShifts.driverId, vehicleId: driverShifts.vehicleId }).from(driverShifts).where(isNull(driverShifts.endedAt)),
      this.db
        .select({ driverId: excepcionesDeDocumentos.driverId, vehicleId: excepcionesDeDocumentos.vehicleId, hasta: excepcionesDeDocumentos.hasta })
        .from(excepcionesDeDocumentos)
        .where(and(isNull(excepcionesDeDocumentos.revokedAt), gt(excepcionesDeDocumentos.hasta, new Date()))),
      this.fleet.reglasDeDocumentos(),
    ]);

    const tipoPorId = new Map(tipos.map((t) => [t.id, t as Tipo]));
    const conAplicacion = new Set(conApp.map((d) => d.driverId));
    const enTurnoConductor = new Set(turnos.map((t) => t.driverId));
    const enTurnoVehiculo = new Set(turnos.map((t) => t.vehicleId));
    const excepcionDe = new Map<string, string>();
    for (const e of excepciones) excepcionDe.set((e.driverId ?? e.vehicleId)!, e.hasta.toISOString());

    const conductorPorId = new Map(cond.map((c) => [c.id, c]));
    const vehiculoPorId = new Map(veh.map((v) => [v.id, v]));
    const carrosDe = new Map<string, string[]>();
    const conductoresDe = new Map<string, string[]>();
    for (const v of vinculos) {
      if (!conductorPorId.has(v.driverId) || !vehiculoPorId.has(v.vehicleId)) continue;
      carrosDe.set(v.driverId, [...(carrosDe.get(v.driverId) ?? []), v.vehicleId]);
      // El titular primero: es a quien se llama por el carro.
      const lista = conductoresDe.get(v.vehicleId) ?? [];
      conductoresDe.set(v.vehicleId, v.role === 'conductor' ? [v.driverId, ...lista] : [...lista, v.driverId]);
    }

    const docsDe = new Map<string, Record<string, { venceEl: string | null; numero: string | null }>>();
    for (const d of extras) {
      const tipo = tipoPorId.get(d.tipoId);
      const dueno = d.driverId ?? d.vehicleId;
      if (!tipo || tipo.fijo || !dueno) continue;
      docsDe.set(dueno, { ...(docsDe.get(dueno) ?? {}), [tipo.clave]: { venceEl: d.venceEl, numero: d.numero } });
    }

    const filasDeConductores: FilaDeRejilla[] = cond.map((c) => {
      const primerCarro = (carrosDe.get(c.id) ?? []).map((id) => vehiculoPorId.get(id)!).find(Boolean);
      return {
        id: c.id,
        movil: primerCarro?.internalNumber ?? null,
        placa: primerCarro?.plate ?? null,
        nombre: c.name,
        detalle: `código ${c.code}`,
        celular: c.phone,
        enTurno: enTurnoConductor.has(c.id),
        conAplicacion: conAplicacion.has(c.id),
        excepcionHasta: excepcionDe.get(c.id) ?? null,
        docs: { licencia: { venceEl: c.licencia, numero: c.licenciaNumero }, ...(docsDe.get(c.id) ?? {}) },
      };
    });
    const filasDeVehiculos: FilaDeRejilla[] = veh.map((v) => {
      const quienes = (conductoresDe.get(v.id) ?? []).map((id) => conductorPorId.get(id)!);
      return {
        id: v.id,
        movil: v.internalNumber,
        placa: v.plate,
        nombre: v.brand ?? '',
        detalle: quienes.length ? `Maneja ${quienes[0]!.name}${quienes.length > 1 ? ` y ${quienes.length - 1} más` : ''}` : 'Nadie lo maneja',
        celular: quienes[0]?.phone ?? null,
        enTurno: enTurnoVehiculo.has(v.id),
        conAplicacion: quienes.some((q) => conAplicacion.has(q.id)),
        excepcionHasta: excepcionDe.get(v.id) ?? null,
        docs: {
          soat: { venceEl: v.soat, numero: v.soatNumero },
          tecnomecanica: { venceEl: v.rto, numero: v.rtoNumero },
          ...(docsDe.get(v.id) ?? {}),
        },
      };
    });

    return {
      tipos: tipos as Tipo[],
      reglas,
      conductores: filasDeConductores,
      vehiculos: filasDeVehiculos,
      carrosDe,
    };
  }

  /** La rejilla para llenar fechas: una fila por conductor o por vehículo, una columna por documento. */
  async rejilla(entidad: Entidad) {
    const u = await this.universo();
    return {
      tipos: u.tipos.filter((t) => t.entidad === entidad).map(({ clave, nombre, avisa, bloquea, fijo }) => ({ clave, nombre, avisa, bloquea, fijo })),
      ventana: Math.max(...u.reglas.diasDeAviso),
      filas: entidad === 'conductor' ? u.conductores : u.vehiculos,
    };
  }

  /**
   * Lo que vence pronto y lo ya vencido, lo más cercano primero, con lo que
   * se sabe del recordatorio: cuántas veces se le mostró al conductor y si lo
   * cerró. Y arriba, el resumen de la flota.
   */
  async agenda() {
    const u = await this.universo();
    const hoy = hoyEnSogamoso();
    const ventana = Math.max(...u.reglas.diasDeAviso);
    const tiposDe = (entidad: Entidad) => u.tipos.filter((t) => t.entidad === entidad);

    const anotados = await this.db
      .select({
        clave: recordatoriosDeDocumentos.clave,
        driverId: recordatoriosDeDocumentos.driverId,
        vehicleId: recordatoriosDeDocumentos.vehicleId,
        venceEl: recordatoriosDeDocumentos.venceEl,
        veces: sql<number>`count(*)::int`,
        visto: sql<string | null>`to_char(max(${recordatoriosDeDocumentos.seenAt}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
        ultimo: sql<string | null>`to_char(max(${recordatoriosDeDocumentos.shownAt}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .from(recordatoriosDeDocumentos)
      .groupBy(recordatoriosDeDocumentos.clave, recordatoriosDeDocumentos.driverId, recordatoriosDeDocumentos.vehicleId, recordatoriosDeDocumentos.venceEl);
    // Un documento del carro lo ven todos los que lo manejan: se suman.
    const recordatorio = new Map<string, { veces: number; visto: string | null; ultimo: string | null }>();
    for (const r of anotados) {
      const llave = `${r.clave}|${r.vehicleId ?? r.driverId}|${r.venceEl}`;
      const ya = recordatorio.get(llave);
      recordatorio.set(llave, {
        veces: (ya?.veces ?? 0) + r.veces,
        visto: [ya?.visto, r.visto].filter(Boolean).sort().at(-1) ?? null,
        ultimo: [ya?.ultimo, r.ultimo].filter(Boolean).sort().at(-1) ?? null,
      });
    }

    const items: {
      entidad: Entidad;
      id: string;
      movil: string | null;
      placa: string | null;
      nombre: string;
      detalle: string;
      celular: string | null;
      enTurno: boolean;
      conAplicacion: boolean;
      excepcionHasta: string | null;
      clave: string;
      documento: string;
      bloquea: boolean;
      venceEl: string;
      numero: string | null;
      dias: number;
      avisos: number;
      visto: string | null;
      ultimoAviso: string | null;
    }[] = [];
    const bloqueados = { conductores: new Set<string>(), vehiculos: new Set<string>() };
    const agregar = (entidad: Entidad, filas: FilaDeRejilla[]) => {
      for (const fila of filas) {
        for (const tipo of tiposDe(entidad)) {
          const doc = fila.docs[tipo.clave];
          if (!doc?.venceEl) continue;
          const dias = diasParaVencer(hoy, doc.venceEl);
          if (dias < 0 && tipo.bloquea && !fila.excepcionHasta) bloqueados[entidad === 'conductor' ? 'conductores' : 'vehiculos'].add(fila.id);
          if (dias > ventana) continue;
          if (dias >= 0 && !tipo.avisa) continue;
          const r = recordatorio.get(`${tipo.clave}|${fila.id}|${doc.venceEl}`);
          const { docs: _docs, id, ...resto } = fila;
          items.push({
            entidad,
            id,
            ...resto,
            clave: tipo.clave,
            documento: tipo.nombre,
            bloquea: tipo.bloquea,
            venceEl: doc.venceEl,
            numero: doc.numero,
            dias,
            avisos: r?.veces ?? 0,
            visto: r?.visto ?? null,
            ultimoAviso: r?.ultimo ?? null,
          });
        }
      }
    };
    agregar('conductor', u.conductores);
    agregar('vehiculo', u.vehiculos);
    items.sort((a, b) => a.dias - b.dias || (a.movil ?? '').localeCompare(b.movil ?? ''));

    // No puede trabajar: algo suyo que bloquea está vencido, o lo está en todos sus carros.
    let noPueden = 0;
    for (const c of u.conductores) {
      const carros = u.carrosDe.get(c.id) ?? [];
      const sinCarroLibre = carros.length > 0 && carros.every((v) => bloqueados.vehiculos.has(v));
      if (bloqueados.conductores.has(c.id) || sinCarroLibre) noPueden += 1;
    }

    return {
      hoy,
      ventana,
      reglas: u.reglas,
      resumen: {
        conductores: u.conductores.length,
        vehiculos: u.vehiculos.length,
        alDia: u.conductores.length - noPueden,
        noPuedenTrabajar: noPueden,
        vehiculosBloqueados: bloqueados.vehiculos.size,
        vencenPronto: items.filter((i) => i.dias >= 0).length,
        vencidos: items.filter((i) => i.dias < 0).length,
        excepciones: [...u.conductores, ...u.vehiculos].filter((f) => f.excepcionHasta).length,
      },
      items,
    };
  }

  /* ------------------------------------------------------- carga desde Excel --- */

  private columnasDe(entidad: Entidad) {
    return entidad === 'vehiculo'
      ? [
          { titulo: 'Móvil', ancho: 10 },
          { titulo: 'Placa', ancho: 12 },
          { titulo: 'Vehículo', ancho: 26 },
        ]
      : [
          { titulo: 'Código', ancho: 10 },
          { titulo: 'Nombre', ancho: 34 },
          { titulo: 'Móvil', ancho: 10 },
        ];
  }

  /**
   * La plantilla para llenar: todos los conductores o vehículos activos, con
   * las fechas que ya hay. La llave para volver a leerla es la placa (o el
   * código del conductor), así que esas columnas no se tocan.
   */
  async plantilla(entidad: Entidad): Promise<Buffer> {
    const { tipos, filas } = await this.rejilla(entidad);
    const libro = new ExcelJS.Workbook();
    const hoja = libro.addWorksheet(entidad === 'vehiculo' ? 'Vehículos' : 'Conductores', { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] });
    const fijas = this.columnasDe(entidad);
    hoja.columns = [
      ...fijas.map((c) => ({ header: c.titulo, width: c.ancho })),
      ...tipos.map((t) => ({ header: `${t.nombre} (vence)`, width: 24 })),
    ];
    const cabecera = hoja.getRow(1);
    cabecera.font = { bold: true };
    cabecera.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFBD31A' } };
    cabecera.height = 22;
    for (const f of filas) {
      hoja.addRow([
        ...(entidad === 'vehiculo' ? [f.movil ?? '', f.placa ?? '', f.nombre] : [f.detalle.replace(/^código /, ''), f.nombre, f.movil ?? '']),
        // Como texto dd/mm/aaaa: así se ve igual en cualquier Excel y se puede escribir encima.
        ...tipos.map((t) => comoSeLee(f.docs[t.clave]?.venceEl ?? null)),
      ]);
    }
    // Toda la hoja como texto: que Excel no convierta 150327 en un número ni cambie el formato.
    hoja.columns.forEach((c) => {
      c.numFmt = '@';
    });
    const nota = libro.addWorksheet('Cómo llenarla');
    nota.getColumn(1).width = 100;
    [
      'Escriba la fecha de vencimiento en la columna de cada documento: 15/03/2027, 15-3-27 o 150327.',
      'No cambie los encabezados ni las primeras columnas: con ellas se reconoce cada fila.',
      'Una casilla vacía no borra nada: solo se cambian las casillas que traen una fecha.',
      'Al subirla, el panel muestra qué va a cambiar antes de guardar.',
    ].forEach((linea) => nota.addRow([linea]));
    return Buffer.from(await libro.xlsx.writeBuffer());
  }

  /**
   * Lee el archivo y dice qué cambiaría, sin guardar nada: las fechas nuevas,
   * las que cambian (con lo que hay hoy), las que traen error y las dudosas
   * —una fecha que ya estaría vencida al cargarla suele ser un año mal puesto—.
   */
  async previa(entidad: Entidad, archivoEnBase64: string) {
    const { tipos, filas } = await this.rejilla(entidad);
    const libro = new ExcelJS.Workbook();
    try {
      const archivo = Buffer.from(archivoEnBase64, 'base64');
      if (!xlsxCabe(archivo)) throw new Error('no cabe');
      await libro.xlsx.load(archivo as unknown as ArrayBuffer);
    } catch {
      throw new AppError('VALIDATION_FAILED', 'No se pudo leer el archivo. Tiene que ser el Excel (.xlsx) de la plantilla.');
    }
    const hoja = libro.worksheets[0];
    if (!hoja) throw new AppError('VALIDATION_FAILED', 'El archivo no tiene ninguna hoja.');

    const normal = (t: unknown) =>
      String(t ?? '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/\(vence\)/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    const encabezados = new Map<string, number>();
    hoja.getRow(1).eachCell((celda, columna) => encabezados.set(normal(celda.text), columna));

    const llave = entidad === 'vehiculo' ? 'placa' : 'codigo';
    const columnaLlave = encabezados.get(llave);
    if (!columnaLlave) {
      throw new AppError(
        'VALIDATION_FAILED',
        `No se encontró la columna «${entidad === 'vehiculo' ? 'Placa' : 'Código'}». Use la plantilla que se descarga aquí, sin cambiar los encabezados.`,
      );
    }
    const columnas = tipos.map((t) => ({ tipo: t, columna: encabezados.get(normal(t.nombre)) })).filter((c) => c.columna);
    if (columnas.length === 0) {
      throw new AppError('VALIDATION_FAILED', 'El archivo no trae ninguna columna de documentos. Use la plantilla que se descarga aquí.');
    }

    const limpio = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const porLlave = new Map(
      filas.map((f) => [limpio(entidad === 'vehiculo' ? (f.placa ?? '') : f.detalle.replace(/^código /, '')), f]),
    );
    const hoy = hoyEnSogamoso();
    const cambios: {
      de: string;
      quien: string;
      movil: string | null;
      clave: string;
      documento: string;
      antes: string | null;
      despues: string;
      dudosa: boolean;
    }[] = [];
    const errores: { fila: number; quien: string; documento: string; motivo: string }[] = [];
    let sinCambios = 0;
    const vistas = new Set<string>();

    hoja.eachRow((fila, numero) => {
      if (numero === 1) return;
      const textoLlave = limpio(fila.getCell(columnaLlave).text);
      if (!textoLlave) return;
      const dueno = porLlave.get(textoLlave);
      const quien = fila.getCell(columnaLlave).text.trim();
      const conAlgo = columnas.some((c) => leerFechaDeCasilla(fila.getCell(c.columna!).value) !== null);
      if (!dueno) {
        if (conAlgo) {
          errores.push({
            fila: numero,
            quien,
            documento: '',
            motivo: entidad === 'vehiculo' ? 'Esa placa no existe o el vehículo está inactivo' : 'Ese código no existe o el conductor está desactivado',
          });
        }
        return;
      }
      if (vistas.has(dueno.id)) {
        if (conAlgo) errores.push({ fila: numero, quien, documento: '', motivo: 'Está repetido en el archivo: se toma la primera vez' });
        return;
      }
      vistas.add(dueno.id);
      for (const { tipo, columna } of columnas) {
        const leida = leerFechaDeCasilla(fila.getCell(columna!).value);
        if (leida === null) continue;
        if (leida === 'invalida') {
          errores.push({ fila: numero, quien, documento: tipo.nombre, motivo: `«${fila.getCell(columna!).text}» no es una fecha que exista` });
          continue;
        }
        const antes = dueno.docs[tipo.clave]?.venceEl ?? null;
        if (antes === leida) {
          sinCambios += 1;
          continue;
        }
        cambios.push({
          de: dueno.id,
          quien: entidad === 'vehiculo' ? (dueno.placa ?? quien) : dueno.nombre,
          movil: dueno.movil,
          clave: tipo.clave,
          documento: tipo.nombre,
          antes,
          despues: leida,
          // Ya vencida, o a más de 5 años: casi siempre es el año mal leído
          // (un 050327 que Excel guardó como el número 50327 sale en 2037).
          dudosa: diasParaVencer(hoy, leida) < 0 || diasParaVencer(hoy, leida) > 5 * 366,
        });
      }
    });

    return {
      nuevas: cambios.filter((c) => !c.antes).length,
      cambian: cambios.filter((c) => c.antes).length,
      dudosas: cambios.filter((c) => c.dudosa).length,
      sinCambios,
      errores,
      // Primero lo dudoso y lo que cambia: es lo que hay que mirar.
      cambios: cambios.sort((a, b) => Number(b.dudosa) - Number(a.dudosa) || Number(Boolean(b.antes)) - Number(Boolean(a.antes))),
    };
  }

  /** Escribe una fecha donde vive: en su columna (los tres fijos) o en `documents`. */
  private async escribir(tx: Database, entidad: Entidad, tipo: Tipo, de: string, venceEl: string | null, quienId: string | null) {
    if (tipo.fijo) {
      if (tipo.clave === 'licencia') await tx.update(drivers).set({ licenseExpiresOn: venceEl, updatedAt: new Date() }).where(eq(drivers.id, de));
      else if (tipo.clave === 'soat') await tx.update(vehicles).set({ soatExpiresOn: venceEl, updatedAt: new Date() }).where(eq(vehicles.id, de));
      else await tx.update(vehicles).set({ rtoExpiresOn: venceEl, updatedAt: new Date() }).where(eq(vehicles.id, de));
      return;
    }
    const dueno = entidad === 'conductor' ? eq(documentos.driverId, de) : eq(documentos.vehicleId, de);
    const [ya] = await tx.select({ id: documentos.id }).from(documentos).where(and(eq(documentos.tipoId, tipo.id), dueno)).limit(1);
    if (ya) await tx.update(documentos).set({ venceEl, updatedBy: quienId, updatedAt: new Date() }).where(eq(documentos.id, ya.id));
    else if (venceEl) {
      await tx.insert(documentos).values({
        id: uuidv7(),
        tipoId: tipo.id,
        ...(entidad === 'conductor' ? { driverId: de } : { vehicleId: de }),
        venceEl,
        updatedBy: quienId,
      });
    }
  }

  /** Guarda los cambios que la oficina revisó. Queda como una carga que se puede deshacer. */
  async aplicar(entrada: z.infer<typeof aplicarSchema>, quien: Quien) {
    const { tipos, filas } = await this.rejilla(entrada.entidad);
    const todos = await this.db.select().from(tiposDeDocumento).where(eq(tiposDeDocumento.activo, true));
    const tipoDe = new Map(todos.filter((t) => t.entidad === entrada.entidad).map((t) => [t.clave, t as Tipo]));
    const filaDe = new Map(filas.map((f) => [f.id, f]));
    void tipos;

    const hechos: CambioDeCarga[] = [];
    await this.db.transaction(async (tx) => {
      // Siempre en el mismo orden: dos cargas a la vez no se traban una con otra.
      for (const c of [...entrada.cambios].sort((a, b) => a.de.localeCompare(b.de))) {
        const tipo = tipoDe.get(c.clave);
        const fila = filaDe.get(c.de);
        if (!tipo || !fila) continue;
        const antes = fila.docs[c.clave]?.venceEl ?? null;
        if (antes === c.venceEl) continue;
        if (c.antes !== undefined && c.antes !== antes) continue;
        await this.escribir(tx as unknown as Database, entrada.entidad, tipo, c.de, c.venceEl, quien.id);
        hechos.push({ de: c.de, quien: entrada.entidad === 'vehiculo' ? (fila.placa ?? '') : fila.detalle.replace(/^código /, ''), clave: c.clave, antes, despues: c.venceEl });
      }
      if (hechos.length === 0) return;
      const id = uuidv7();
      await tx.insert(cargasDeDocumentos).values({ id, entidad: entrada.entidad, cambios: hechos, createdBy: quien.id, createdByName: quien.name });
      await this.audit.record(
        {
          actorId: quien.id,
          actorName: quien.name,
          role: quien.role,
          action: 'Cargó fechas de documentos desde Excel',
          entity: 'document_import_batches',
          entityId: id,
          after: { de: entrada.entidad === 'vehiculo' ? 'vehículos' : 'conductores', fechas: hechos.length },
          ip: quien.ip,
        },
        tx as unknown as Database,
      );
    });
    return { guardadas: hechos.length };
  }

  /** Las últimas cargas, para poder deshacer la reciente. */
  async cargas() {
    const filas = await this.db
      .select({
        id: cargasDeDocumentos.id,
        entidad: cargasDeDocumentos.entidad,
        fechas: sql<number>`jsonb_array_length(${cargasDeDocumentos.cambios})`,
        por: cargasDeDocumentos.createdByName,
        creada: cargasDeDocumentos.createdAt,
        deshecha: cargasDeDocumentos.undoneAt,
      })
      .from(cargasDeDocumentos)
      .orderBy(desc(cargasDeDocumentos.createdAt))
      .limit(10);
    const limite = Date.now() - HORAS_PARA_DESHACER * 3_600_000;
    return filas.map((f) => ({ ...f, seDeshace: !f.deshecha && f.creada.getTime() > limite }));
  }

  /**
   * Deshace una carga: cada fecha vuelve a lo que tenía. Las que alguien
   * cambió después de la carga no se tocan: ese cambio es más nuevo.
   */
  async deshacer(id: string, quien: Quien) {
    const [carga] = await this.db.select().from(cargasDeDocumentos).where(eq(cargasDeDocumentos.id, id)).limit(1);
    if (!carga) throw new AppError('NOT_FOUND', 'Esa carga no existe.');
    if (carga.undoneAt) throw new AppError('VALIDATION_FAILED', 'Esa carga ya se deshizo.');
    if (carga.createdAt.getTime() < Date.now() - HORAS_PARA_DESHACER * 3_600_000) {
      throw new AppError('VALIDATION_FAILED', `Una carga solo se puede deshacer durante ${HORAS_PARA_DESHACER} horas.`);
    }
    // Lo que hay ahora: lo cambiado después de la carga se respeta.
    const { filas } = await this.rejilla(carga.entidad);
    const todos = await this.db.select().from(tiposDeDocumento);
    const tipoDe = new Map(todos.filter((t) => t.entidad === carga.entidad).map((t) => [t.clave, t as Tipo]));
    const filaDe = new Map(filas.map((f) => [f.id, f]));
    let devueltas = 0;
    let respetadas = 0;
    await this.db.transaction(async (tx) => {
      /*
       * Se toma la carga en un solo paso, y dentro de la transacción
       * (03/12/2026): dos clics a la vez ya no la deshacen dos veces —el
       * segundo espera la fila y la encuentra deshecha—, y si devolver las
       * fechas falla, la carga no queda marcada como deshecha sin haberlo sido.
       */
      const [tomada] = await tx
        .update(cargasDeDocumentos)
        .set({ undoneAt: new Date(), undoneByName: quien.name })
        .where(and(eq(cargasDeDocumentos.id, id), isNull(cargasDeDocumentos.undoneAt)))
        .returning({ id: cargasDeDocumentos.id });
      if (!tomada) throw new AppError('VALIDATION_FAILED', 'Esa carga ya se deshizo.');
      for (const c of carga.cambios) {
        const tipo = tipoDe.get(c.clave);
        const actual = filaDe.get(c.de)?.docs[c.clave]?.venceEl ?? null;
        if (!tipo || actual !== c.despues) {
          respetadas += 1;
          continue;
        }
        await this.escribir(tx as unknown as Database, carga.entidad, tipo, c.de, c.antes, quien.id);
        devueltas += 1;
      }
      await this.audit.record(
        {
          actorId: quien.id,
          actorName: quien.name,
          role: quien.role,
          action: 'Deshizo una carga de fechas desde Excel',
          entity: 'document_import_batches',
          entityId: id,
          after: { devueltas, respetadas },
          ip: quien.ip,
        },
        tx as unknown as Database,
      );
    });
    return { devueltas, respetadas };
  }
}

function quienDe(request: FastifyRequest): Quien {
  const user = request.user!;
  return { id: user.id, name: user.name, role: user.role, ip: request.ip };
}

@Controller('v1/admin/documentos')
@UseGuards(SessionGuard)
export class PanelDeDocumentosController {
  constructor(private readonly panel: PanelDeDocumentosService) {}

  /** El resumen y la agenda de vencimientos: los ve cualquiera de la oficina. */
  @Get('agenda')
  @RequierePermiso('documentos.ver')
  agenda() {
    return this.panel.agenda();
  }

  @Get('rejilla')
  @RequierePermiso('documentos.ver')
  rejilla(@Query(zodBody(entidadSchema)) query: z.infer<typeof entidadSchema>) {
    return this.panel.rejilla(query.entidad);
  }

  @Get('plantilla')
  @RequierePermiso('conductores.gestionar')
  async plantilla(@Query(zodBody(entidadSchema)) query: z.infer<typeof entidadSchema>, @Res({ passthrough: true }) reply: FastifyReply) {
    const contenido = await this.panel.plantilla(query.entidad);
    void reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="fechas-${query.entidad === 'vehiculo' ? 'vehiculos' : 'conductores'}.xlsx"`)
      .header('cache-control', 'private, no-store');
    return contenido;
  }

  @Post('carga/previa')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(200)
  previa(@Body(zodBody(previaSchema)) body: z.infer<typeof previaSchema>) {
    return this.panel.previa(body.entidad, body.archivo);
  }

  @Post('carga')
  @RequierePermiso('conductores.gestionar')
  aplicar(@Req() request: FastifyRequest, @Body(zodBody(aplicarSchema)) body: z.infer<typeof aplicarSchema>) {
    return this.panel.aplicar(body, quienDe(request));
  }

  @Get('cargas')
  @RequierePermiso('documentos.ver')
  cargas() {
    return this.panel.cargas();
  }

  @Post('cargas/:id/deshacer')
  @RequierePermiso('conductores.gestionar')
  @HttpCode(200)
  deshacer(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.panel.deshacer(id, quienDe(request));
  }
}
