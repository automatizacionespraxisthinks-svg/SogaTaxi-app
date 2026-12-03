import 'dotenv/config';
import ExcelJS from 'exceljs';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { documentHash, encryptColumn } from '../common/crypto';
import { DbModule, PG_POOL } from '../db/db.module';
import { AuditService } from '../modules/audit/audit.service';

/** Solo la base y la bitácora, como `crear-conductor`: no hace falta la aplicación entera. */
@Module({ imports: [DbModule], providers: [AuditService] })
class CliModule {}

/**
 * Cruza un Excel de conductores (nombre, cédula, teléfono) con los conductores
 * que NO tienen cédula cargada y dice a cuáles se les puede completar.
 *
 * Sin más, solo mira: no cambia nada e imprime números, no nombres ni cédulas.
 *
 *   node dist/cli/completar-cedulas.js "ruta/al/archivo.xlsx"
 *   node dist/cli/completar-cedulas.js "ruta/al/archivo.xlsx" --detalle   (código y nombre de cada uno; nunca la cédula)
 *   node dist/cli/completar-cedulas.js "ruta/al/archivo.xlsx" --aplicar   (guarda las seguras y lo anota en Auditoría)
 *
 * Solo se completa a quien NO tiene cédula: una cédula ya cargada no se cambia.
 *
 * Un conductor casa con una fila del Excel si el nombre es el mismo sin
 * importar el orden de las palabras («PÉREZ SÁNCHEZ JAIRO» = «Jairo Pérez
 * Sánchez»), o si el celular es el mismo y comparten al menos dos palabras
 * del nombre. Si casa con más de una fila, o la fila con más de un conductor,
 * no se toca: queda para revisar a mano.
 *
 * Tocayos y parientes (03/12/2026): solo se guarda sola una coincidencia
 * firme —el celular, o el nombre completo con tres palabras o más—. Un nombre
 * de dos palabras («JUAN PÉREZ») o uno contenido en otro («JAIRO PÉREZ
 * SÁNCHEZ» dentro de «JAIRO ANDRÉS PÉREZ SÁNCHEZ», que puede ser el hijo)
 * quedan para revisar a mano. Y los conductores eliminados no cuentan.
 */

const palabras = (nombre: string): string[] =>
  nombre
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-ZÑ ]/g, ' ')
    .split(/\s+/)
    .filter((p) => p.length > 1 && !['DE', 'DEL', 'LA', 'LOS', 'LAS'].includes(p));
const clave = (nombre: string) => palabras(nombre).sort().join(' ');
const celular = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);
const texto = (v: ExcelJS.CellValue): string =>
  v == null ? '' : typeof v === 'object' && 'text' in v ? String(v.text) : typeof v === 'object' && 'result' in v ? String(v.result ?? '') : String(v);

async function main(): Promise<void> {
  const ruta = process.argv.slice(2).find((a) => !a.startsWith('--'));
  const aplicar = process.argv.includes('--aplicar');
  const detalle = process.argv.includes('--detalle');
  if (!ruta) throw new Error('Falta la ruta del Excel.');
  const KEY = process.env.ENCRYPTION_KEY!;

  const libro = new ExcelJS.Workbook();
  await libro.xlsx.readFile(ruta);
  const hoja = libro.worksheets[0]!;
  const filas: { nombre: string; cedula: string; celular: string }[] = [];
  let sinCedula = 0;
  hoja.eachRow((fila, n) => {
    if (n === 1) return;
    const nombre = texto(fila.getCell(1).value).trim();
    const cedula = texto(fila.getCell(2).value).replace(/\D/g, '');
    if (!nombre) return;
    if (cedula.length < 5 || cedula.length > 10) return void (sinCedula += 1);
    filas.push({ nombre, cedula, celular: celular(texto(fila.getCell(10).value)) });
  });

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const { rows: todos } = await pool.query<{ id: string; code: string; name: string; phone: string | null; document_hash: string | null; active: boolean }>(
    'select id, code, name, phone, document_hash, active from drivers where eliminado_at is null',
  );
  await pool.end();

  const huellas = new Set(todos.map((d) => d.document_hash).filter(Boolean));
  const repetidasEnExcel = filas.length - new Set(filas.map((f) => f.cedula)).size;
  const yaEstan = filas.filter((f) => huellas.has(documentHash(KEY, f.cedula)));
  const nuevas = filas.filter((f) => !huellas.has(documentHash(KEY, f.cedula)));
  const faltan = todos.filter((d) => !d.document_hash);

  // conductor sin cédula -> filas candidatas
  const porNombre = new Map<string, typeof nuevas>();
  for (const f of nuevas) porNombre.set(clave(f.nombre), [...(porNombre.get(clave(f.nombre)) ?? []), f]);
  const candidatas = new Map<string, Set<(typeof nuevas)[number]>>();
  const via = new Map<string, 'nombre' | 'celular' | 'parecido'>();
  for (const d of faltan) {
    const c = new Set(porNombre.get(clave(d.name)) ?? []);
    if (c.size) via.set(d.id, 'nombre');
    if (!c.size && d.phone) {
      const mias = new Set(palabras(d.name));
      for (const f of nuevas) {
        if (f.celular.length === 10 && f.celular === celular(d.phone) && palabras(f.nombre).filter((p) => mias.has(p)).length >= 2) c.add(f);
      }
      if (c.size) via.set(d.id, 'celular');
    }
    // Un nombre contenido en el otro («JAIRO PEREZ» en «JAIRO ANDRES PEREZ SANCHEZ»), con tres palabras o más.
    if (!c.size) {
      const mias = palabras(d.name);
      for (const f of nuevas) {
        const suyas = palabras(f.nombre);
        const [corto, largo] = mias.length <= suyas.length ? [mias, new Set(suyas)] : [suyas, new Set(mias)];
        if (corto.length >= 3 && corto.every((p) => largo.has(p))) c.add(f);
      }
      if (c.size) via.set(d.id, 'parecido');
    }
    candidatas.set(d.id, c);
  }
  // Firme: por celular, o por el nombre completo de tres palabras o más.
  const firme = (id: string, nombre: string) =>
    via.get(id) === 'celular' || (via.get(id) === 'nombre' && palabras(nombre).length >= 3);
  const usos = new Map<string, number>();
  for (const c of candidatas.values()) for (const f of c) usos.set(f.cedula, (usos.get(f.cedula) ?? 0) + 1);

  const paraGuardar: { id: string; code: string; name: string; cedula: string }[] = [];
  const paraRevisar: { code: string; name: string }[] = [];
  let seguras = 0, segurasActivos = 0, porCel = 0, dudosas = 0, sinFila = 0, sinFilaActivos = 0;
  for (const d of faltan) {
    const c = [...candidatas.get(d.id)!];
    if (c.length === 0) { sinFila += 1; if (d.active) sinFilaActivos += 1; }
    else if (c.length === 1 && usos.get(c[0]!.cedula) === 1 && firme(d.id, d.name)) { seguras += 1; if (d.active) segurasActivos += 1; if (via.get(d.id) === 'celular') porCel += 1; paraGuardar.push({ id: d.id, code: d.code, name: d.name, cedula: c[0]!.cedula }); }
    else { dudosas += 1; paraRevisar.push({ code: d.code, name: d.name }); }
  }
  const usadas = new Set([...candidatas.values()].flatMap((c) => [...c].map((f) => f.cedula)));
  // Filas del Excel que no son de nadie: ni su cédula está, ni casan con un conductor sin cédula.
  const nombresConCedula = new Set(todos.filter((d) => d.document_hash).map((d) => clave(d.name)));
  const sueltas = nuevas.filter((f) => !usadas.has(f.cedula));
  const sueltasConHomonimo = sueltas.filter((f) => nombresConCedula.has(clave(f.nombre))).length;

  console.log(`Excel: ${filas.length} filas con cédula (${sinCedula} sin cédula legible, ${repetidasEnExcel} cédulas repetidas).`);
  console.log(`Base: ${todos.length} conductores, ${faltan.length} sin cédula (${faltan.filter((d) => d.active).length} activos).`);
  console.log(`Cédulas del Excel que ya están en la base: ${yaEstan.length}. Que no están: ${nuevas.length}.`);
  console.log(`Conductores sin cédula que se pueden completar con seguridad: ${seguras} (${segurasActivos} activos; ${porCel} casaron por celular).`);
  console.log(`Dudosos (más de una coincidencia, nombre corto o solo parecido), para revisar a mano: ${dudosas}.`);
  console.log(`Sin cédula y sin fila en el Excel: ${sinFila} (${sinFilaActivos} activos).`);
  if (detalle) {
    console.log('Se les completaría la cédula:');
    for (const d of paraGuardar) console.log(`  ${d.code.padEnd(6)} ${d.name}`);
    console.log('Para revisar a mano (más de una coincidencia, nombre corto o solo parecido):');
    for (const d of paraRevisar) console.log(`  ${d.code.padEnd(6)} ${d.name}`);
  }
  if (aplicar) {
    const app = await NestFactory.createApplicationContext(CliModule, { logger: ['error'] });
    try {
      const base = app.get<Pool>(PG_POOL);
      const audit = app.get(AuditService);
      let guardadas = 0;
      for (const d of paraGuardar) {
        // Solo si sigue sin cédula y nadie más la tiene: correrlo dos veces no cambia nada.
        const { rowCount } = await base.query(
          `update drivers set document_encrypted = $2, document_hash = $3
            where id = $1 and document_hash is null
              and not exists (select 1 from drivers o where o.document_hash = $3)`,
          [d.id, encryptColumn(KEY, d.cedula), documentHash(KEY, d.cedula)],
        );
        if (!rowCount) continue;
        guardadas += 1;
        // Ni la cédula ni su huella van a la bitácora, que no se borra.
        await audit.record({
          actorName: 'Terminal del servidor',
          role: 'system',
          action: 'Completó la cédula de un conductor desde el listado de la empresa',
          entity: 'drivers',
          entityId: d.code,
        });
      }
      console.log(`GUARDADAS: ${guardadas} cédulas.`);
    } finally {
      await app.close();
    }
  } else {
    console.log('No se cambió nada. Con --aplicar se guardan las seguras; con --detalle se ve a quién.');
  }
  console.log(`Filas del Excel con cédula nueva que no casan con ningún conductor sin cédula: ${sueltas.length} (${sueltasConHomonimo} tienen un tocayo que ya tiene OTRA cédula).`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
