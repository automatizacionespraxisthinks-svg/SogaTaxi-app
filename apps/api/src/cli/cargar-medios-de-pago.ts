import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { eq, inArray } from 'drizzle-orm';
import { MEDIOS_ELECTRONICOS, SERVICIOS, capacidadesValidas, type Capacidad } from '@tax/shared';
import { DB, DbModule, type Database } from '../db/db.module';
import { codigosRetirados, drivers } from '../db/schema';
import { AuditService } from '../modules/audit/audit.service';

/**
 * Carga qué conductores reciben Nequi, Daviplata o Llave, y qué servicios
 * prestan: mascotas, licorera, cables (09/12/2026).
 *
 * En producción solo un conductor tenía algún medio marcado y ninguno tenía
 * servicios: la carga desde Autocab los traía, pero no llegaron. Sin ellos,
 * una carrera que el cliente paga por Nequi, o con una mascota, solo se le
 * ofrece a quien lo tenga marcado, y se queda buscando.
 *
 * El dato sale de `datos/medios-de-pago-autocab.json`: el código del
 * conductor, sus medios y sus servicios, tomados de la columna «Capacidades»
 * de Autocab (exportación del 26/11/2026). No lleva nombres ni ningún dato
 * personal. No crea conductores ni borra nada: solo actualiza la ficha.
 *
 * Con cuidado:
 *  - los medios se cargan solo a quien hoy NO tiene ninguno, y los servicios
 *    solo a quien no tiene ninguno: lo que la oficina ya marcó en el panel
 *    no se pisa;
 *  - un código que cambió se sigue por `codigos_retirados`;
 *  - los conductores eliminados no se tocan.
 *
 * Por defecto SIMULA: dice lo que haría y no guarda nada. Con `--aplicar`
 * lo guarda, en una transacción, con una línea en la auditoría.
 *
 *   node dist/cli/cargar-medios-de-pago.js             # simula
 *   node dist/cli/cargar-medios-de-pago.js --aplicar   # carga
 */

@Module({ imports: [DbModule], providers: [AuditService] })
class CliModule {}

class Simulacion extends Error {}

interface Entrada {
  codigo: string;
  medios?: string[];
  servicios?: string[];
}

export interface InformeDeCapacidades {
  enElArchivo: number;
  noEncontrados: number;
  eliminados: number;
  /** Conductores a los que se les cambia algo. */
  actualizados: number;
  medios: { cargados: number; yaTenian: number };
  servicios: { cargados: number; yaTenian: number };
  /** Cuántos conductores reciben cada medio o servicio nuevo. */
  porCapacidad: Record<string, number>;
}

const esMedio = (c: string) => (MEDIOS_ELECTRONICOS as readonly string[]).includes(c);
const esServicio = (c: string) => (SERVICIOS as readonly string[]).includes(c);

/** Lo que cambia en cada conductor. Pura, para probarla sin base de datos. */
export function decidirCapacidades(
  entradas: Entrada[],
  conductores: Map<string, { id: string; capacidades: string[]; eliminado: boolean }>,
): { informe: InformeDeCapacidades; cambios: Array<{ id: string; capacidades: Capacidad[]; aceptaPagoElectronico: boolean }> } {
  const informe: InformeDeCapacidades = {
    enElArchivo: entradas.length,
    noEncontrados: 0,
    eliminados: 0,
    actualizados: 0,
    medios: { cargados: 0, yaTenian: 0 },
    servicios: { cargados: 0, yaTenian: 0 },
    porCapacidad: {},
  };
  const cambios: Array<{ id: string; capacidades: Capacidad[]; aceptaPagoElectronico: boolean }> = [];
  const vistos = new Set<string>();
  for (const e of entradas) {
    const c = conductores.get(e.codigo);
    if (!c) {
      informe.noEncontrados += 1;
      continue;
    }
    if (vistos.has(c.id)) continue;
    vistos.add(c.id);
    if (c.eliminado) {
      informe.eliminados += 1;
      continue;
    }
    const medios = capacidadesValidas(e.medios ?? []).filter(esMedio);
    const servicios = capacidadesValidas(e.servicios ?? []).filter(esServicio);
    const nuevas: string[] = [];
    if (medios.length) {
      if (c.capacidades.some(esMedio)) informe.medios.yaTenian += 1;
      else {
        nuevas.push(...medios);
        informe.medios.cargados += 1;
      }
    }
    if (servicios.length) {
      if (c.capacidades.some(esServicio)) informe.servicios.yaTenian += 1;
      else {
        nuevas.push(...servicios);
        informe.servicios.cargados += 1;
      }
    }
    if (!nuevas.length) continue;
    const capacidades = capacidadesValidas([...c.capacidades, ...nuevas]);
    cambios.push({ id: c.id, capacidades, aceptaPagoElectronico: capacidades.some(esMedio) });
    informe.actualizados += 1;
    for (const n of nuevas) informe.porCapacidad[n] = (informe.porCapacidad[n] ?? 0) + 1;
  }
  return { informe, cambios };
}

async function main(): Promise<void> {
  const aplicar = process.argv.includes('--aplicar');
  const ruta = join(__dirname, '..', '..', 'datos', 'medios-de-pago-autocab.json');
  const entradas = (JSON.parse(readFileSync(ruta, 'utf8')) as { conductores: Entrada[] }).conductores;

  const app = await NestFactory.createApplicationContext(CliModule, { logger: ['error'] });
  try {
    const db = app.get<Database>(DB);
    let resultado: ReturnType<typeof decidirCapacidades> | undefined;
    try {
      await db.transaction(async (tx) => {
        const codigos = entradas.map((e) => e.codigo);
        const actuales = await tx
          .select({ id: drivers.id, code: drivers.code, capacidades: drivers.capacidades, eliminadoAt: drivers.eliminadoAt })
          .from(drivers);
        const retirados = await tx
          .select({ code: codigosRetirados.code, driverId: codigosRetirados.driverId })
          .from(codigosRetirados)
          .where(inArray(codigosRetirados.code, codigos));
        const porId = new Map(actuales.map((d) => [d.id, d]));
        const conductores = new Map<string, { id: string; capacidades: string[]; eliminado: boolean }>();
        const poner = (codigo: string, d: (typeof actuales)[number] | undefined) => {
          if (d) conductores.set(codigo, { id: d.id, capacidades: d.capacidades ?? [], eliminado: d.eliminadoAt !== null });
        };
        for (const d of actuales) poner(d.code, d);
        // El código viejo lleva al conductor que hoy tiene otro.
        for (const r of retirados) if (!conductores.has(r.code)) poner(r.code, porId.get(r.driverId));

        resultado = decidirCapacidades(entradas, conductores);
        for (const c of resultado.cambios) {
          await tx
            .update(drivers)
            .set({ capacidades: c.capacidades, aceptaPagoElectronico: c.aceptaPagoElectronico, updatedAt: new Date() })
            .where(eq(drivers.id, c.id));
        }
        if (!aplicar) throw new Simulacion();
        await app.get(AuditService).record(
          {
            actorName: 'Carga de medios de pago y servicios (Autocab)',
            role: 'sistema',
            action: 'Cargó los medios de pago y servicios de los conductores',
            entity: 'drivers',
            entityId: 'medios-de-pago-autocab.json',
            after: { actualizados: resultado.informe.actualizados, porCapacidad: resultado.informe.porCapacidad },
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (!(error instanceof Simulacion)) throw error;
    }
    const i = resultado!.informe;
    console.log(aplicar ? '\nCARGA APLICADA' : '\nSIMULACIÓN (no se guardó nada; para guardar, agregue --aplicar)');
    const n = (k: string) => i.porCapacidad[k] ?? 0;
    console.table({
      'En el archivo de Autocab': i.enElArchivo,
      'Conductores que se actualizan': i.actualizados,
      'Medios de pago cargados a': i.medios.cargados,
      '  · Nequi': n('nequi'),
      '  · Daviplata': n('daviplata'),
      '  · Llave': n('llave'),
      'Ya tenían algún medio (no se tocan)': i.medios.yaTenian,
      'Servicios cargados a': i.servicios.cargados,
      '  · Mascotas': n('mascotas'),
      '  · Licorera': n('licorera'),
      '  · Cables': n('cables'),
      'Ya tenían algún servicio (no se tocan)': i.servicios.yaTenian,
      'Eliminados (no se tocan)': i.eliminados,
      'Código que no existe en el sistema': i.noEncontrados,
    });
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error('Falló la carga:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
