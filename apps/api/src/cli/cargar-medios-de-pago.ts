import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { eq, inArray } from 'drizzle-orm';
import { MEDIOS_ELECTRONICOS, capacidadesValidas, type Capacidad } from '@tax/shared';
import { DB, DbModule, type Database } from '../db/db.module';
import { codigosRetirados, drivers } from '../db/schema';
import { AuditService } from '../modules/audit/audit.service';

/**
 * Carga qué conductores reciben Nequi, Daviplata o Llave (09/12/2026).
 *
 * En producción solo un conductor tenía algún medio marcado: la carga desde
 * Autocab los traía, pero no llegaron. Sin ellos, una carrera que el cliente
 * paga por Nequi solo se le ofrece a ese conductor y se queda buscando.
 *
 * El dato sale de `datos/medios-de-pago-autocab.json`: el código del
 * conductor y sus medios, tomados de la columna «Capacidades» de Autocab
 * (exportación del 26/11/2026). No lleva nombres ni ningún dato personal.
 *
 * Con cuidado:
 *  - solo se toca a quien hoy NO tiene ningún medio electrónico: lo que la
 *    oficina ya marcó en el panel no se pisa;
 *  - los servicios que ya tenga (mascotas, licorera, cables) se conservan;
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
  medios: string[];
}

export interface InformeDeMedios {
  enElArchivo: number;
  noEncontrados: number;
  eliminados: number;
  yaTenian: number;
  cargados: number;
  porMedio: Record<string, number>;
}

const esMedio = (c: string) => (MEDIOS_ELECTRONICOS as readonly string[]).includes(c);

/** Lo que cambia en cada conductor. Pura, para probarla sin base de datos. */
export function decidirMedios(
  entradas: Entrada[],
  conductores: Map<string, { id: string; capacidades: string[]; eliminado: boolean }>,
): { informe: InformeDeMedios; cambios: Array<{ id: string; capacidades: Capacidad[] }> } {
  const informe: InformeDeMedios = { enElArchivo: entradas.length, noEncontrados: 0, eliminados: 0, yaTenian: 0, cargados: 0, porMedio: {} };
  const cambios: Array<{ id: string; capacidades: Capacidad[] }> = [];
  const vistos = new Set<string>();
  for (const e of entradas) {
    const medios = capacidadesValidas(e.medios).filter(esMedio);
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
    if (c.capacidades.some(esMedio) || medios.length === 0) {
      informe.yaTenian += 1;
      continue;
    }
    cambios.push({ id: c.id, capacidades: capacidadesValidas([...c.capacidades, ...medios]) });
    informe.cargados += 1;
    for (const m of medios) informe.porMedio[m] = (informe.porMedio[m] ?? 0) + 1;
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
    let resultado: ReturnType<typeof decidirMedios> | undefined;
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

        resultado = decidirMedios(entradas, conductores);
        for (const c of resultado.cambios) {
          await tx
            .update(drivers)
            .set({ capacidades: c.capacidades, aceptaPagoElectronico: true, updatedAt: new Date() })
            .where(eq(drivers.id, c.id));
        }
        if (!aplicar) throw new Simulacion();
        await app.get(AuditService).record(
          {
            actorName: 'Carga de medios de pago (Autocab)',
            role: 'sistema',
            action: 'Cargó los medios de pago de los conductores',
            entity: 'drivers',
            entityId: 'medios-de-pago-autocab.json',
            after: { cargados: resultado.informe.cargados, porMedio: resultado.informe.porMedio },
          },
          tx as unknown as Database,
        );
      });
    } catch (error) {
      if (!(error instanceof Simulacion)) throw error;
    }
    const i = resultado!.informe;
    console.log(aplicar ? '\nCARGA APLICADA' : '\nSIMULACIÓN (no se guardó nada; para guardar, agregue --aplicar)');
    console.table({
      'En el archivo de Autocab': i.enElArchivo,
      'Encontrados y se les cargan medios': i.cargados,
      '  · Nequi': i.porMedio.nequi ?? 0,
      '  · Daviplata': i.porMedio.daviplata ?? 0,
      '  · Llave': i.porMedio.llave ?? 0,
      'Ya tenían algún medio (no se tocan)': i.yaTenian,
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
