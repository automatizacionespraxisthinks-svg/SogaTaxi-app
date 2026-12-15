import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { haversineKm } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { AppError } from '../../common/problem';
import { AuditService } from '../audit/audit.service';
import type { AdminActor } from './fleet-admin.service';
import { desempacar } from './empaque';
import {
  huecosDe,
  kilometros,
  lecturaCercana,
  limpiar,
  lineaDeTiempo,
  paradasLargas,
  simplificar,
  tiempos,
  type Intervalo,
  type Lectura,
  type Tramo,
} from './recorrido';

/**
 * Rastreo (02/12/2026): por dónde pasó un servicio, qué hizo un conductor en
 * su turno y dónde está un móvil.
 *
 * Las lecturas ya se guardaban en `driver_positions`; aquí solo se leen y se
 * cuentan (las cuentas están en `recorrido.ts`). El recorrido es el dato más
 * sensible del sistema: los dos recorridos piden el permiso
 * `recorridos.ver` y cada consulta deja en la auditoría quién miró el
 * recorrido de quién y de qué fecha. Nada de esto sale hacia n8n ni hacia
 * las aplicaciones.
 */

interface FilaDeLectura extends Record<string, unknown> {
  lat: number;
  lng: number;
  at: number;
  precision: number | null;
  ride_id: string | null;
}

interface FilaDeServicio extends Record<string, unknown> {
  id: string;
  code: string;
  status: string;
  assigned_at: number | null;
  arrived_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  pickup_text: string;
  dropoff_text: string | null;
  distance_km: number | null;
  cancelled_by: string | null;
}

interface FilaDeTurno extends Record<string, unknown> {
  id: string;
  driver_id: string;
  started_at: number;
  ended_at: number | null;
  cierre: string | null;
  code: string;
  name: string;
  placa: string;
  movil: string | null;
}

const aLectura = (f: FilaDeLectura): Lectura => ({
  lat: f.lat,
  lng: f.lng,
  t: f.at,
  precision: f.precision,
  rideId: f.ride_id,
});

const iso = (t: number | Date | null | undefined) => (t === null || t === undefined ? null : new Date(t).toISOString());
const redondo = (km: number) => Math.round(km * 10) / 10;
const minutos = (ms: number) => Math.round(ms / 60_000);
const DIA = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' });

const servicioDe = (s: FilaDeServicio) => ({
  id: s.id,
  code: s.code,
  status: s.status,
  assignedAt: iso(s.assigned_at),
  arrivedAt: iso(s.arrived_at),
  startedAt: iso(s.started_at),
  finishedAt: iso(s.finished_at),
  pickupText: s.pickup_text,
  dropoffText: s.dropoff_text,
  distanceKm: s.distance_km,
  cancelledBy: s.cancelled_by,
});

@Injectable()
export class RecorridosService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
  ) {}

  /** Los servicios que el conductor tomó entre dos instantes, en orden. */
  private async serviciosEntre(driverId: string, desde: number, hasta: number): Promise<FilaDeServicio[]> {
    const { rows } = await this.db.execute<FilaDeServicio>(sql`
      select r.id, r.code, r.status::text as status, round(extract(epoch from r.assigned_at) * 1000)::float8 as assigned_at, round(extract(epoch from r.arrived_at) * 1000)::float8 as arrived_at, round(extract(epoch from r.started_at) * 1000)::float8 as started_at, round(extract(epoch from r.finished_at) * 1000)::float8 as finished_at,
             r.pickup_text, r.dropoff_text, r.distance_km, r.cancelled_by::text as cancelled_by
        from rides r
       where r.driver_id = ${driverId}::uuid
         and r.assigned_at >= ${iso(desde)}::timestamptz
         and r.assigned_at <= ${iso(hasta)}::timestamptz
       order by r.assigned_at
    `);
    return rows;
  }

  /**
   * Los turnos de un conductor en un día de Sogamoso (`AAAA-MM-DD`), con sus
   * servicios: el historial del móvil. Un turno que cruza la medianoche sale
   * en los dos días. No lleva recorrido: eso va aparte y con permiso.
   */
  async turnosDelDia(driverId: string, fecha: string) {
    const { rows: turnos } = await this.db.execute<{
      id: string;
      started_at: number;
      ended_at: number | null;
      cierre: string | null;
      placa: string;
      movil: string | null;
    }>(sql`
      select s.id, round(extract(epoch from s.started_at) * 1000)::float8 as started_at, round(extract(epoch from s.ended_at) * 1000)::float8 as ended_at, s.cierre, v.plate as placa, v.internal_number as movil
        from driver_shifts s
        join vehicles v on v.id = s.vehicle_id
       where s.driver_id = ${driverId}::uuid
         and s.started_at < (${fecha}::date + 1)::timestamp at time zone 'America/Bogota'
         and coalesce(s.ended_at, now()) >= (${fecha}::date)::timestamp at time zone 'America/Bogota'
       order by s.started_at
    `);

    const salida = [];
    for (const turno of turnos) {
      const servicios = await this.serviciosEntre(driverId, turno.started_at, turno.ended_at ?? Date.now());
      salida.push({
        id: turno.id,
        startedAt: iso(turno.started_at)!,
        endedAt: iso(turno.ended_at),
        cierre: turno.cierre,
        placa: turno.placa,
        movil: turno.movil,
        servicios: servicios.map(servicioDe),
      });
    }
    return { fecha, turnos: salida };
  }

  private static readonly COLUMNAS_DEL_TURNO = sql`
    s.id, s.driver_id, round(extract(epoch from s.started_at) * 1000)::float8 as started_at, round(extract(epoch from s.ended_at) * 1000)::float8 as ended_at, s.cierre, d.code, d.name,
    v.plate as placa, v.internal_number as movil
      from driver_shifts s
      join drivers d on d.id = s.driver_id
      join vehicles v on v.id = s.vehicle_id`;

  /**
   * Las lecturas de un conductor entre dos horas, ordenadas: las sueltas del
   * turno abierto y las de los turnos ya empacados (03/12/2026). Con
   * `rideId`, solo las de esa carrera.
   */
  private async lecturas(driverId: string, desde: number, hasta: number, rideId?: string): Promise<Lectura[]> {
    const [{ rows: sueltas }, { rows: paquetes }] = await Promise.all([
      this.db.execute<FilaDeLectura>(sql`
        select lat, lng, round(extract(epoch from recorded_at) * 1000)::float8 as at, accuracy_meters as precision, ride_id
          from driver_positions
         where driver_id = ${driverId}::uuid
           and recorded_at >= ${iso(desde)}::timestamptz
           and recorded_at <= ${iso(hasta)}::timestamptz
           ${rideId ? sql`and ride_id = ${rideId}::uuid` : sql``}
         order by recorded_at
      `),
      this.db.execute<{ datos: Buffer }>(sql`
        select datos from driver_tracks
         where driver_id = ${driverId}::uuid
           and hasta >= ${iso(desde)}::timestamptz
           and desde <= ${iso(hasta)}::timestamptz
         order by desde
      `),
    ]);
    const lecturas: Lectura[] = sueltas.map(aLectura);
    for (const { datos } of paquetes) {
      for (const p of desempacar(datos)) {
        if (p.t < desde || p.t > hasta) continue;
        if (rideId && p.rideId !== rideId) continue;
        lecturas.push({ lat: p.lat, lng: p.lng, t: p.t, precision: p.precision, rideId: p.rideId });
      }
    }
    return lecturas.sort((a, b) => a.t - b.t);
  }

  /** Las cuentas de un turno: lo que se devuelve y, aparte, las cifras sin redondear para poder sumar varios. */
  private async cuentasDelTurno(turno: FilaDeTurno) {
    const abierto = turno.ended_at === null;
    const desde = turno.started_at;
    const hasta = turno.ended_at ?? Date.now();

    const [filas, servicios, { rows: pausas }, { rows: primera }] = await Promise.all([
      this.lecturas(turno.driver_id, turno.started_at, hasta),
      this.serviciosEntre(turno.driver_id, turno.started_at, hasta),
      this.db.execute<{ started_at: number; ended_at: number | null; ocupado: boolean }>(sql`
        select round(extract(epoch from started_at) * 1000)::float8 as started_at, round(extract(epoch from ended_at) * 1000)::float8 as ended_at, ocupado from driver_pauses where shift_id = ${turno.id}::uuid order by 1
      `),
      // Desde cuándo se guardan pausas: un turno anterior no tiene, y se dice.
      this.db.execute<{ desde: number | null }>(sql`select round(extract(epoch from min(started_at)) * 1000)::float8 as desde from driver_pauses`),
    ]);

    const { buenas, descartadas } = limpiar(filas);
    const huecos = huecosDe(buenas, desde, hasta);

    const tramosDados: Tramo[] = [];
    const conPasajero: Intervalo[] = [];
    const ocupado: Intervalo[] = [];
    for (const s of servicios) {
      if (!s.assigned_at) continue;
      const fin = s.finished_at ?? hasta;
      const aceptada = s.assigned_at;
      const llego = s.arrived_at ?? undefined;
      const recogio = s.started_at ?? undefined;
      tramosDados.push({ tipo: 'en_camino', desde: aceptada, hasta: llego ?? recogio ?? fin, rideId: s.id });
      if (llego) tramosDados.push({ tipo: 'en_lugar', desde: llego, hasta: recogio ?? fin, rideId: s.id });
      if (recogio) {
        tramosDados.push({ tipo: 'en_curso', desde: recogio, hasta: fin, rideId: s.id });
        conPasajero.push({ desde: recogio, hasta: fin });
      }
      ocupado.push({ desde: aceptada, hasta: fin });
    }
    for (const p of pausas) {
      const intervalo = { desde: p.started_at, hasta: p.ended_at ?? hasta };
      tramosDados.push({ tipo: p.ocupado ? 'ocupado' : 'pausa', ...intervalo });
      // Con pasajero por su cuenta: esos kilómetros no los anduvo vacío.
      if (p.ocupado) conPasajero.push(intervalo);
      ocupado.push(intervalo);
    }
    for (const h of huecos) tramosDados.push({ tipo: 'hueco', ...h });
    const paradas = paradasLargas(buenas, huecos, ocupado);
    for (const p of paradas) tramosDados.push({ tipo: 'parada', desde: p.desde, hasta: p.hasta });

    const tramos = lineaDeTiempo(desde, hasta, tramosDados);
    const suma = tiempos(tramos);
    const km = kilometros(buenas, huecos, conPasajero);
    const puntos = simplificar(buenas, huecos);
    const pausasDesde = primera[0]?.desde ?? null;

    const pausasGuardadas = pausas.length > 0 || (pausasDesde !== null && pausasDesde <= desde);
    return {
      crudo: { desde, hasta, km, suma, lecturas: filas.length, descartadas, pausasGuardadas, servicios },
      salida: {
        turno: {
          id: turno.id,
          driverId: turno.driver_id,
          conductor: turno.name,
          codigo: turno.code,
          placa: turno.placa,
          movil: turno.movil,
          startedAt: iso(desde)!,
          endedAt: iso(turno.ended_at),
          abierto,
          cierre: turno.cierre,
        },
        resumen: {
          servicios: {
            total: servicios.length,
            terminados: servicios.filter((s) => s.status === 'COMPLETED').length,
            cancelados: servicios.filter((s) => s.status === 'CANCELLED').length,
          },
          km: { total: redondo(km.total), conPasajero: redondo(km.conPasajero), vacio: redondo(km.total - km.conPasajero) },
          minutos: {
            total: minutos(hasta - desde),
            enServicio: minutos(suma.en_camino + suma.en_lugar + suma.en_curso),
            conPasajero: minutos(suma.en_curso),
            libre: minutos(suma.libre + suma.parada),
            ocupado: minutos(suma.ocupado),
            pausa: minutos(suma.pausa),
            sinSenal: minutos(suma.hueco),
          },
          lecturas: { total: filas.length, descartadas },
          /** Falso en un turno de antes de que se guardaran las pausas. */
          pausasGuardadas,
        },
        tramos: tramos.map((t) => ({ tipo: t.tipo, desde: iso(t.desde)!, hasta: iso(t.hasta)!, rideId: t.rideId ?? null })),
        paradas: paradas.map((p) => ({ desde: iso(p.desde)!, hasta: iso(p.hasta)!, lat: p.lat, lng: p.lng, minutos: minutos(p.hasta - p.desde) })),
        huecos: huecos.map((h) => ({ desde: iso(h.desde)!, hasta: iso(h.hasta)!, minutos: minutos(h.hasta - h.desde) })),
        /** `[lat, lng, segundos desde 1970]`, ya simplificados para dibujar. */
        puntos: puntos.map((p) => [p.lat, p.lng, Math.round(p.t / 1000)] as [number, number, number]),
        servicios: servicios.map(servicioDe),
      },
    };
  }

  /** El recorrido de un turno: resumen, línea de tiempo y los puntos para el mapa. */
  async recorridoDelTurno(shiftId: string, actor: AdminActor) {
    const {
      rows: [turno],
    } = await this.db.execute<FilaDeTurno>(sql`select ${RecorridosService.COLUMNAS_DEL_TURNO} where s.id = ${shiftId}::uuid`);
    if (!turno) throw new AppError('NOT_FOUND', 'Ese turno no existe');

    const { salida } = await this.cuentasDelTurno(turno);
    await this.audit.record({
      actorId: actor.id,
      actorName: actor.name,
      role: actor.role,
      action: 'Consultó el recorrido de un turno',
      entity: 'driver_shifts',
      entityId: turno.id,
      after: { conductor: turno.code, movil: turno.movil ?? turno.placa, fecha: DIA.format(turno.started_at) },
      ip: actor.ip,
    });
    return salida;
  }

  /**
   * El recorrido de todo un día (02/12/2026): los turnos que tocan ese día de
   * Sogamoso, uno tras otro en un solo mapa, con el rato entre uno y otro
   * marcado «fuera de turno». Son los mismos turnos que lista `turnosDelDia`,
   * enteros: el que cruza la medianoche sale completo.
   */
  async recorridoDelDia(driverId: string, fecha: string, actor: AdminActor) {
    const { rows: turnos } = await this.db.execute<FilaDeTurno>(sql`
      select ${RecorridosService.COLUMNAS_DEL_TURNO}
       where s.driver_id = ${driverId}::uuid
         and s.started_at < (${fecha}::date + 1)::timestamp at time zone 'America/Bogota'
         and coalesce(s.ended_at, now()) >= (${fecha}::date)::timestamp at time zone 'America/Bogota'
       order by s.started_at
    `);
    if (turnos.length === 0) throw new AppError('NOT_FOUND', 'Ese día no abrió turno');

    const partes: Awaited<ReturnType<RecorridosService['cuentasDelTurno']>>[] = [];
    for (const turno of turnos) partes.push(await this.cuentasDelTurno(turno));

    await this.audit.record({
      actorId: actor.id,
      actorName: actor.name,
      role: actor.role,
      action: 'Consultó el recorrido de un día',
      entity: 'drivers',
      entityId: turnos[0]!.code,
      after: { conductor: turnos[0]!.code, fecha, turnos: turnos.length },
      ip: actor.ip,
    });

    const sumar = (de: (p: (typeof partes)[number]['crudo']) => number) => partes.reduce((n, p) => n + de(p.crudo), 0);
    const tramos: { tipo: string; desde: string; hasta: string; rideId: string | null }[] = [];
    partes.forEach((p, i) => {
      const anterior = partes[i - 1];
      if (anterior && p.crudo.desde > anterior.crudo.hasta) {
        tramos.push({ tipo: 'fuera', desde: iso(anterior.crudo.hasta)!, hasta: iso(p.crudo.desde)!, rideId: null });
      }
      tramos.push(...p.salida.tramos);
    });
    const servicios = partes.flatMap((p) => p.crudo.servicios);
    const km = { total: sumar((c) => c.km.total), conPasajero: sumar((c) => c.km.conPasajero) };

    return {
      fecha,
      turnos: partes.map((p) => p.salida.turno),
      abierto: partes.some((p) => p.salida.turno.abierto),
      resumen: {
        servicios: {
          total: servicios.length,
          terminados: servicios.filter((s) => s.status === 'COMPLETED').length,
          cancelados: servicios.filter((s) => s.status === 'CANCELLED').length,
        },
        km: { total: redondo(km.total), conPasajero: redondo(km.conPasajero), vacio: redondo(km.total - km.conPasajero) },
        minutos: {
          /** En turno: lo de fuera de turno no cuenta. */
          total: minutos(sumar((c) => c.hasta - c.desde)),
          enServicio: minutos(sumar((c) => c.suma.en_camino + c.suma.en_lugar + c.suma.en_curso)),
          conPasajero: minutos(sumar((c) => c.suma.en_curso)),
          libre: minutos(sumar((c) => c.suma.libre + c.suma.parada)),
          ocupado: minutos(sumar((c) => c.suma.ocupado)),
          pausa: minutos(sumar((c) => c.suma.pausa)),
          sinSenal: minutos(sumar((c) => c.suma.hueco)),
        },
        lecturas: { total: sumar((c) => c.lecturas), descartadas: sumar((c) => c.descartadas) },
        pausasGuardadas: partes.every((p) => p.crudo.pausasGuardadas),
      },
      tramos,
      paradas: partes.flatMap((p) => p.salida.paradas),
      huecos: partes.flatMap((p) => p.salida.huecos),
      puntos: partes.flatMap((p) => p.salida.puntos),
      servicios: servicios.map(servicioDe),
    };
  }

  /** El recorrido de una carrera: desde que su conductor la aceptó hasta que terminó. */
  async recorridoDeLaCarrera(rideId: string, actor: AdminActor) {
    const {
      rows: [ride],
    } = await this.db.execute<{
      id: string;
      code: string;
      status: string;
      driver_id: string | null;
      pickup_lat: number | null;
      pickup_lng: number | null;
      pickup_source: string | null;
      assigned_at: number | null;
      arrived_at: number | null;
      started_at: number | null;
      finished_at: number | null;
      conductor: string | null;
    }>(sql`
      select r.id, r.code, r.status::text as status, r.driver_id, r.pickup_lat, r.pickup_lng, r.pickup_source,
             round(extract(epoch from r.assigned_at) * 1000)::float8 as assigned_at, round(extract(epoch from r.arrived_at) * 1000)::float8 as arrived_at, round(extract(epoch from r.started_at) * 1000)::float8 as started_at, round(extract(epoch from r.finished_at) * 1000)::float8 as finished_at, d.code as conductor
        from rides r
        left join drivers d on d.id = r.driver_id
       where r.id = ${rideId}::uuid
    `);
    if (!ride) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);

    await this.audit.record({
      actorId: actor.id,
      actorName: actor.name,
      role: actor.role,
      action: 'Consultó el recorrido de una carrera',
      entity: 'rides',
      entityId: ride.code,
      after: { conductor: ride.conductor },
      ip: actor.ip,
    });

    if (!ride.driver_id || !ride.assigned_at) {
      return { code: ride.code, status: ride.status, sinConductor: true, marcas: [], tramos: [], puntos: [], huecos: [], lecturas: { total: 0, descartadas: 0 }, recogida: null, kmTotal: 0 };
    }

    // Solo las de quien la llevó: si antes la tuvo otro conductor, ese tramo no es de este recorrido.
    const filas = await this.lecturas(ride.driver_id, ride.assigned_at, ride.finished_at ?? Date.now(), rideId);
    const { buenas, descartadas } = limpiar(filas);
    const aceptada = ride.assigned_at;
    const abierta = ride.finished_at === null;
    const fin = ride.finished_at ?? Date.now();
    const huecos = huecosDe(buenas, aceptada, fin);
    const llego = ride.arrived_at ?? undefined;
    const recogio = ride.started_at ?? undefined;

    const puntoEn = (t: number) => {
      const l = lecturaCercana(buenas, t, 90_000);
      return l ? { lat: l.lat, lng: l.lng } : null;
    };
    const kmEntre = (a: number, b: number) =>
      redondo(kilometros(buenas.filter((l) => l.t >= a && l.t <= b), huecos).total);

    const recogida =
      ride.pickup_lat !== null && ride.pickup_lng !== null && ride.pickup_source !== 'sin_ubicar'
        ? { lat: ride.pickup_lat, lng: ride.pickup_lng }
        : null;
    const alAceptar = puntoEn(aceptada);

    const marcas = [
      {
        tipo: 'acepto',
        at: iso(aceptada)!,
        punto: alAceptar,
        // A qué distancia estaba de la recogida cuando la tomó.
        kmALaRecogida: alAceptar && recogida ? redondo(haversineKm(alAceptar, recogida)) : null,
      },
      ...(llego ? [{ tipo: 'llego', at: iso(llego)!, punto: puntoEn(llego) }] : []),
      ...(recogio ? [{ tipo: 'recogio', at: iso(recogio)!, punto: puntoEn(recogio) }] : []),
      ...(ride.finished_at
        ? [{ tipo: ride.status === 'CANCELLED' ? 'cancelada' : 'termino', at: iso(fin)!, punto: puntoEn(fin) }]
        : []),
    ];

    const hastaLlegar = llego ?? recogio ?? fin;
    const tramos = [
      { tipo: 'en_camino', desde: iso(aceptada)!, hasta: iso(hastaLlegar)!, minutos: minutos(hastaLlegar - aceptada), km: kmEntre(aceptada, hastaLlegar) },
      ...(llego ? [{ tipo: 'en_lugar', desde: iso(llego)!, hasta: iso(recogio ?? fin)!, minutos: minutos((recogio ?? fin) - llego), km: null }] : []),
      ...(recogio ? [{ tipo: 'en_curso', desde: iso(recogio)!, hasta: iso(fin)!, minutos: minutos(fin - recogio), km: kmEntre(recogio, fin) }] : []),
    ];

    return {
      code: ride.code,
      status: ride.status,
      sinConductor: false,
      abierta,
      recogida,
      marcas,
      tramos,
      kmTotal: redondo(kilometros(buenas, huecos).total),
      huecos: huecos.map((h) => ({ desde: iso(h.desde)!, hasta: iso(h.hasta)!, minutos: minutos(h.hasta - h.desde) })),
      puntos: simplificar(buenas, huecos, 5).map((p) => [p.lat, p.lng, Math.round(p.t / 1000)] as [number, number, number]),
      lecturas: { total: filas.length, descartadas },
    };
  }

  /**
   * Ubicar un móvil por su número interno, su placa o el código del
   * conductor. En turno, la ubicación es la última que mandó (en vivo, con
   * su antigüedad). Fuera de turno es la última del histórico, con su hora:
   * `enVivo` va en falso y el panel lo dice con todas las letras.
   */
  async ubicar(texto: string, actor: AdminActor) {
    const q = texto.trim();
    const placa = q.toUpperCase().replace(/[\s-]/g, '');
    const sinCeros = q.replace(/^0+(?=\d)/, '');

    // El turno más reciente de ese carro o de ese conductor: dice quién lo lleva (o lo llevó).
    const {
      rows: [turno],
    } = await this.db.execute<{
      shift_id: string;
      driver_id: string;
      started_at: number;
      ended_at: number | null;
      code: string;
      name: string;
      estado: string;
      placa: string;
      movil: string | null;
    }>(sql`
      select s.id as shift_id, s.driver_id, round(extract(epoch from s.started_at) * 1000)::float8 as started_at, round(extract(epoch from s.ended_at) * 1000)::float8 as ended_at, d.code, d.name, d.status::text as estado,
             v.plate as placa, v.internal_number as movil
        from driver_shifts s
        join drivers d on d.id = s.driver_id
        join vehicles v on v.id = s.vehicle_id
       where v.internal_number = ${q}
          or ltrim(v.internal_number, '0') = ${sinCeros}
          or upper(replace(replace(v.plate, ' ', ''), '-', '')) = ${placa}
          or d.code = ${q}
       order by (s.ended_at is null) desc, s.started_at desc
       limit 1
    `);
    if (!turno) return { hallado: false as const };

    // Toda consulta que encuentra un móvil queda anotada: dice dónde está una
    // persona, en turno o no (03/12/2026).
    await this.audit.record({
      actorId: actor.id,
      actorName: actor.name,
      role: actor.role,
      action: turno.ended_at === null ? 'Ubicó un móvil en turno' : 'Ubicó un móvil fuera de turno',
      entity: 'drivers',
      entityId: turno.code,
      after: { movil: turno.movil ?? turno.placa },
      ip: actor.ip,
    });

    const base = {
      hallado: true as const,
      driverId: turno.driver_id,
      conductor: turno.name,
      codigo: turno.code,
      placa: turno.placa,
      movil: turno.movil,
    };

    if (turno.ended_at === null) {
      const meta = await this.redis.hgetall(redisKeys.driverMeta(turno.driver_id));
      const {
        rows: [carrera],
      } = await this.db.execute<{ id: string; code: string; status: string; pickup_text: string; dropoff_text: string | null }>(sql`
        select id, code, status::text as status, pickup_text, dropoff_text from rides
         where driver_id = ${turno.driver_id}::uuid and status in ('ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS')
         limit 1
      `);
      const tienePunto = Boolean(meta.lat && meta.lng && meta.at);
      return {
        ...base,
        enTurno: true,
        enVivo: tienePunto,
        estado: turno.estado,
        turnoDesde: iso(turno.started_at),
        ubicacion: tienePunto ? { lat: Number(meta.lat), lng: Number(meta.lng), at: iso(Number(meta.at))! } : null,
        carrera: carrera
          ? { id: carrera.id, code: carrera.code, status: carrera.status, pickupText: carrera.pickup_text, dropoffText: carrera.dropoff_text }
          : null,
      };
    }

    const [{ rows: sueltas }, { rows: empacadas }] = await Promise.all([
      this.db.execute<{ lat: number; lng: number; at: number }>(sql`
        select lat, lng, round(extract(epoch from recorded_at) * 1000)::float8 as at from driver_positions
         where driver_id = ${turno.driver_id}::uuid
           and recorded_at <= ${iso(turno.ended_at)}::timestamptz
         order by recorded_at desc
         limit 1
      `),
      // La de un turno ya empacado sale de su fila, sin desempacar nada.
      this.db.execute<{ lat: number; lng: number; at: number }>(sql`
        select ultima_lat as lat, ultima_lng as lng, round(extract(epoch from hasta) * 1000)::float8 as at from driver_tracks
         where driver_id = ${turno.driver_id}::uuid
           and hasta <= ${iso(turno.ended_at)}::timestamptz
         order by hasta desc
         limit 1
      `),
    ]);
    const ultima = [sueltas[0], empacadas[0]]
      .filter((u): u is { lat: number; lng: number; at: number } => Boolean(u))
      .sort((a, b) => Number(b.at) - Number(a.at))[0];
    return {
      ...base,
      enTurno: false,
      enVivo: false,
      estado: 'OFF_SHIFT',
      turnoCerrado: iso(turno.ended_at),
      ubicacion: ultima ? { lat: ultima.lat, lng: ultima.lng, at: iso(ultima.at)! } : null,
      carrera: null,
    };
  }
}
