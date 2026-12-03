import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Database } from '../../db/db.module';
import { desempacar, empacar, type PuntoGuardado } from '../fleet/empaque';

/** Trabajo de la cola de mantenimiento que empaca los recorridos. */
export const EMPACAR_RECORRIDOS_JOB = 'empacar-recorridos';

/** Cuánto se espera tras cerrar el turno: por si llega alguna lectura rezagada. */
const ESPERA_MIN = 10;
/** Turnos por pasada: cada uno es una transacción corta. */
const TURNOS_POR_PASADA = 200;

export interface ResultadoDelEmpaque {
  turnos: number;
  puntos: number;
  bytes: number;
}

/**
 * Empaca el recorrido de los turnos cerrados (03/12/2026).
 *
 * Pasa cada diez minutos. Toma los turnos que se cerraron hace más de diez
 * minutos y todavía tienen lecturas sueltas, las empaca en `driver_tracks` y
 * las borra de `driver_positions`, todo en la misma transacción: o queda
 * empacado y borrado, o queda como estaba. La primera vez se lleva también
 * lo que ya estaba guardado, por tandas.
 */
@Injectable()
export class EmpaqueService {
  private readonly logger = new Logger(EmpaqueService.name);

  constructor(@Inject(DB) private readonly db: Database) {}

  async empacarTurnosCerrados(): Promise<ResultadoDelEmpaque> {
    const { rows: turnos } = await this.db.execute<{ id: string; driver_id: string }>(sql`
      select s.id, s.driver_id
        from driver_shifts s
       where s.id in (select distinct shift_id from driver_positions where shift_id is not null)
         and s.ended_at is not null
         and s.ended_at < now() - make_interval(mins => ${ESPERA_MIN})
       order by s.ended_at
       limit ${TURNOS_POR_PASADA}
    `);

    const total: ResultadoDelEmpaque = { turnos: 0, puntos: 0, bytes: 0 };
    for (const turno of turnos) {
      try {
        const r = await this.empacarTurno(turno.id, turno.driver_id);
        total.turnos += 1;
        total.puntos += r.puntos;
        total.bytes += r.bytes;
      } catch (error) {
        // Ese turno queda suelto y se intenta en la siguiente pasada.
        this.logger.warn({ err: error, shiftId: turno.id }, 'No se pudo empacar el recorrido de un turno');
      }
    }
    if (total.turnos > 0) {
      this.logger.log(
        { ...total, bytesPorPunto: total.puntos ? Math.round((total.bytes / total.puntos) * 10) / 10 : 0 },
        'Recorridos empacados',
      );
    }
    return total;
  }

  /** Empaca un turno. Si ya tenía algo empacado, lo junta con lo nuevo. */
  async empacarTurno(shiftId: string, driverId: string): Promise<{ puntos: number; bytes: number }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '2s'`);
      const { rows: filas } = await tx.execute<{ id: string; at: number; lat: number; lng: number; precision: number | null; ride_id: string | null }>(sql`
        select id, round(extract(epoch from recorded_at) * 1000)::float8 as at, lat, lng, accuracy_meters as precision, ride_id
          from driver_positions
         where shift_id = ${shiftId}::uuid
         order by recorded_at, id
           for update
      `);
      if (filas.length === 0) return { puntos: 0, bytes: 0 };

      const {
        rows: [antes],
      } = await tx.execute<{ datos: Buffer }>(sql`select datos from driver_tracks where shift_id = ${shiftId}::uuid for update`);

      const puntos: PuntoGuardado[] = [
        ...(antes ? desempacar(antes.datos) : []),
        ...filas.map((f) => ({ t: Number(f.at), lat: f.lat, lng: f.lng, precision: f.precision, rideId: f.ride_id })),
      ].sort((a, b) => a.t - b.t);

      const datos = empacar(puntos);
      const ultima = puntos[puntos.length - 1]!;
      await tx.execute(sql`
        insert into driver_tracks (shift_id, driver_id, desde, hasta, puntos, ultima_lat, ultima_lng, datos)
        values (
          ${shiftId}::uuid, ${driverId}::uuid,
          to_timestamp(${puntos[0]!.t / 1000}), to_timestamp(${ultima.t / 1000}),
          ${puntos.length}, ${ultima.lat}, ${ultima.lng}, ${datos}
        )
        on conflict (shift_id) do update set
          desde = excluded.desde, hasta = excluded.hasta, puntos = excluded.puntos,
          ultima_lat = excluded.ultima_lat, ultima_lng = excluded.ultima_lng,
          datos = excluded.datos, empacado_at = now()
      `);
      // Las ids van como un solo texto de arreglo: drizzle convierte una lista en (…, …, …).
      const ids = `{${filas.map((f) => f.id).join(',')}}`;
      await tx.execute(sql`delete from driver_positions where id = any(${ids}::uuid[])`);
      return { puntos: puntos.length, bytes: datos.length };
    });
  }
}
