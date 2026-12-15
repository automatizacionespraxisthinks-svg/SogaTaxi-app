import { Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import {
  MENSAJES_POR_MINUTO,
  RESPUESTAS_RAPIDAS,
  type DestinoDeDifusion,
  type Difusion,
  type Mensaje,
  type NovedadDeTurno,
  type RespuestaRapida,
  type ResumenDeDifusiones,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { driverMessages, driverShifts, drivers } from '../../db/schema';
import { REDIS } from '../../redis/redis.module';
import { AppError } from '../../common/problem';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { AuditService } from '../audit/audit.service';
import { PushService } from '../push/push.service';
import type { AdminActor } from './fleet-admin.service';

/**
 * Mensajes entre la oficina y el conductor, y las novedades de turno
 * (02/12/2026).
 *
 * Tres reglas que no se negocian:
 *  - «Entregado» lo pone la aplicación del conductor cuando confirma que
 *    recibió el mensaje, y «leído» cuando lo mostró. Aquí nunca se marcan al
 *    enviar: un socket que emite no prueba que nadie haya recibido nada.
 *  - Todo lo del conductor se filtra por SU id, que sale de su credencial y
 *    nunca del cuerpo de la petición: no puede leer lo de otro.
 *  - Los mensajes no salen por WhatsApp ni hacia n8n.
 */

type Fila = typeof driverMessages.$inferSelect;

/** Cuántos mensajes se devuelven de una conversación: los más recientes. */
const TOPE_DE_CONVERSACION = 200;
/** Mensajes por minuto de una persona de la oficina (el «a todos» cuenta uno). */
const TOPE_DE_LA_OFICINA = 30;
/** Si la aplicación no confirma el mensaje en este tiempo, sale también el aviso al teléfono. */
const ESPERA_ACUSE_MS = 10_000;

const aMensaje = (m: Fila, paraElConductor: boolean): Mensaje => ({
  id: m.id,
  de: m.de as Mensaje['de'],
  texto: m.texto,
  rapida: (m.rapida as RespuestaRapida | null) ?? null,
  // Al conductor no se le dice quién de la oficina escribió: para él es «la oficina».
  ...(paraElConductor
    ? m.de === 'conductor'
      ? { clientId: m.clientId }
      : {}
    : { autor: m.userName, aTodos: m.difusionId !== null }),
  enviadoEn: m.createdAt.toISOString(),
  entregadoEn: m.deliveredAt?.toISOString() ?? null,
  leidoEn: m.readAt?.toISOString() ?? null,
});

@Injectable()
export class MensajesService {
  private readonly logger = new Logger(MensajesService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly realtime: RealtimeGateway,
    private readonly push: PushService,
    private readonly audit: AuditService,
  ) {}

  /** Un cubo por minuto: al pasarse, 429. */
  private async limitar(quien: string, tope: number): Promise<void> {
    const clave = `msg:rl:${quien}:${Math.floor(Date.now() / 60_000)}`;
    const van = await this.redis.incr(clave);
    if (van === 1) await this.redis.expire(clave, 90);
    // De tú al conductor y de usted a la oficina (03/12/2026).
    const esConductor = quien.startsWith('d:');
    if (van > tope) {
      throw new AppError(
        'RATE_LIMITED',
        esConductor ? 'Demasiados mensajes seguidos. Espera un momento.' : 'Demasiados mensajes seguidos. Espere un momento.',
      );
    }
  }

  /**
   * Guarda el mensaje una sola vez. Si la red reintentó y ya estaba (mismo
   * `clientId` del mismo autor en la misma conversación), devuelve el que
   * había y dice que no es nuevo.
   */
  private async guardar(valores: typeof driverMessages.$inferInsert): Promise<{ fila: Fila; nuevo: boolean }> {
    const [creada] = await this.db
      .insert(driverMessages)
      .values(valores)
      .onConflictDoNothing({ target: [driverMessages.driverId, driverMessages.de, driverMessages.clientId] })
      .returning();
    if (creada) return { fila: creada, nuevo: true };
    const [habia] = await this.db
      .select()
      .from(driverMessages)
      .where(
        and(
          eq(driverMessages.driverId, valores.driverId),
          eq(driverMessages.de, valores.de),
          eq(driverMessages.clientId, valores.clientId),
        ),
      );
    return { fila: habia!, nuevo: false };
  }

  private async yaEstaba(driverId: string, de: string, clientId: string): Promise<Fila | undefined> {
    const [fila] = await this.db
      .select()
      .from(driverMessages)
      .where(and(eq(driverMessages.driverId, driverId), eq(driverMessages.de, de), eq(driverMessages.clientId, clientId)));
    return fila;
  }

  private async tieneTurno(driverId: string): Promise<boolean> {
    const [turno] = await this.db
      .select({ id: driverShifts.id })
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .limit(1);
    return Boolean(turno);
  }

  /**
   * Lo saca por el socket y, si el teléfono no está conectado, un aviso al
   * teléfono (PWA instalada).
   *
   * Conectado no quiere decir que le llegó (04/12/2026): un iPhone con la PWA
   * en segundo plano deja el socket colgado y el servidor tarda en notarlo, y
   * el mensaje se quedaba mudo. Si en `ESPERA_ACUSE_MS` la aplicación no
   * confirmó el recibido, sale también el aviso.
   */
  private async entregar(fila: Fila): Promise<void> {
    this.realtime.mensajeAlConductor(fila.driverId, aMensaje(fila, true));
    if (!(await this.realtime.conductorConectado(fila.driverId))) {
      await this.avisarAlTelefono(fila);
      return;
    }
    const espera = setTimeout(() => void this.siNoLlego(fila), ESPERA_ACUSE_MS);
    espera.unref?.();
  }

  private async siNoLlego(fila: Fila): Promise<void> {
    try {
      const [ahora] = await this.db
        .select({ entregado: driverMessages.deliveredAt })
        .from(driverMessages)
        .where(eq(driverMessages.id, fila.id));
      if (!ahora || ahora.entregado) return;
      await this.avisarAlTelefono(fila);
    } catch (error) {
      this.logger.warn({ err: error, driverId: fila.driverId }, 'No se pudo revisar si llegó el mensaje');
    }
  }

  private async avisarAlTelefono(fila: Fila): Promise<void> {
    await this.push
      .notifyAviso(fila.driverId, { clave: 'mensaje', titulo: 'Mensaje de la oficina', cuerpo: fila.texto.slice(0, 140) })
      .catch((error: unknown) => this.logger.warn({ err: error, driverId: fila.driverId }, 'No salió el aviso del mensaje'));
  }

  /* ------------------------------------------------------------ la oficina */

  async deLaOficina(driverId: string, entrada: { texto: string; clientId: string }, actor: AdminActor): Promise<Mensaje> {
    const [conductor] = await this.db.select({ id: drivers.id }).from(drivers).where(eq(drivers.id, driverId));
    if (!conductor) throw new AppError('NOT_FOUND', 'Ese conductor no existe');

    const repetido = await this.yaEstaba(driverId, 'oficina', entrada.clientId);
    if (repetido) return aMensaje(repetido, false);
    await this.limitar(`u:${actor.id}`, TOPE_DE_LA_OFICINA);

    const { fila, nuevo } = await this.guardar({
      id: uuidv7(),
      driverId,
      de: 'oficina',
      texto: entrada.texto,
      userId: actor.id,
      userName: actor.name,
      clientId: entrada.clientId,
    });
    if (nuevo) {
      await this.entregar(fila);
      this.realtime.mensajesCambiaron(driverId);
    }
    return aMensaje(fila, false);
  }

  /** Los conductores a los que llega un mensaje a varios. */
  private async destinatarios(para: DestinoDeDifusion): Promise<string[]> {
    if (para === 'todos') {
      // Todos los activos de la empresa, estén o no en turno: quien no tiene la
      // app abierta recibe el aviso al teléfono y lo ve al abrirla. Los
      // desactivados y los eliminados no: son los mismos que cuenta «Todos» en
      // Conductores.
      const filas = await this.db
        .select({ id: drivers.id })
        .from(drivers)
        .where(and(isNull(drivers.eliminadoAt), eq(drivers.active, true)));
      return filas.map((f) => f.id);
    }
    const filas = await this.db
      .selectDistinct({ driverId: driverShifts.driverId })
      .from(driverShifts)
      .where(isNull(driverShifts.endedAt));
    return filas.map((f) => f.driverId);
  }

  /**
   * El mismo mensaje a varios conductores, cada uno en su conversación: a
   * todos los de la empresa o solo a los que tienen turno abierto
   * (06/12/2026; antes solo existía lo segundo).
   */
  async aTodos(
    entrada: { texto: string; clientId: string; para?: DestinoDeDifusion },
    actor: AdminActor,
  ): Promise<{ enviados: number }> {
    const para = entrada.para ?? 'enTurno';
    await this.limitar(`u:${actor.id}`, TOPE_DE_LA_OFICINA);
    const ids = await this.destinatarios(para);
    if (ids.length === 0) return { enviados: 0 };

    /*
     * Un reintento del mismo envío (la respuesta no llegó a la oficina) sigue
     * siendo el mismo envío: si alguno ya lo tiene, se usa su misma marca, y
     * «Enviados antes» no lo muestra dos veces con las cuentas partidas.
     */
    const [anterior] = await this.db
      .select({ difusionId: driverMessages.difusionId })
      .from(driverMessages)
      .where(and(eq(driverMessages.de, 'oficina'), eq(driverMessages.clientId, entrada.clientId)))
      .limit(1);
    const difusionId = anterior?.difusionId ?? uuidv7();
    const filas = await this.db
      .insert(driverMessages)
      .values(
        ids.map((driverId) => ({
          id: uuidv7(),
          driverId,
          de: 'oficina',
          texto: entrada.texto,
          userId: actor.id,
          userName: actor.name,
          clientId: entrada.clientId,
          difusionId,
        })),
      )
      .onConflictDoNothing({ target: [driverMessages.driverId, driverMessages.de, driverMessages.clientId] })
      .returning();

    if (filas.length > 0) {
      await this.audit.record({
        actorId: actor.id,
        actorName: actor.name,
        role: actor.role,
        action: para === 'todos' ? 'Envió un mensaje a todos los conductores' : 'Envió un mensaje a todos los conductores en turno',
        entity: 'driver_messages',
        entityId: difusionId,
        after: { conductores: filas.length },
        ip: actor.ip,
      });
    }
    /*
     * La entrega sigue sin esperarla: con toda la flota, los avisos a los
     * teléfonos de quien no tiene la app abierta tardan, y los mensajes ya
     * quedaron guardados. Cada aplicación los pide también al conectarse.
     */
    void (async () => {
      for (const fila of filas) {
        try {
          await this.entregar(fila);
          this.realtime.mensajesCambiaron(fila.driverId);
        } catch (error) {
          this.logger.warn({ err: error, driverId: fila.driverId }, 'No se pudo entregar un mensaje a varios');
        }
      }
    })();

    if (filas.length === ids.length) return { enviados: filas.length };
    /*
     * Un reintento del mismo envío (03/12/2026): a quien ya lo tenía no se le
     * repite, y la oficina ve a cuántos les llegó en total, no un cero.
     */
    const { rows } = await this.db.execute<{ total: number }>(
      sql`select count(*)::int as total from driver_messages where de = 'oficina' and client_id = ${entrada.clientId}`,
    );
    return { enviados: rows[0]?.total ?? filas.length };
  }

  /** A cuántos llegaría un mensaje a varios y los últimos envíos, con cuántos lo leyeron. */
  async difusiones(): Promise<ResumenDeDifusiones> {
    const [todos, enTurno, envios] = await Promise.all([
      this.destinatarios('todos'),
      this.destinatarios('enTurno'),
      this.db.execute<{
        id: string;
        texto: string;
        autor: string | null;
        enviado: string;
        total: number;
        entregados: number;
        leidos: number;
      }>(sql`
        select difusion_id as id, min(texto) as texto, min(user_name) as autor,
               to_char(min(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as enviado,
               count(*)::int as total,
               count(delivered_at)::int as entregados,
               count(read_at)::int as leidos
          from driver_messages
         where difusion_id is not null and created_at > now() - interval '30 days'
         group by difusion_id
         order by min(created_at) desc
         limit 10
      `),
    ]);
    return {
      todos: todos.length,
      enTurno: enTurno.length,
      envios: envios.rows.map(
        (e): Difusion => ({
          id: e.id,
          texto: e.texto,
          autor: e.autor,
          enviadoEn: e.enviado,
          total: e.total,
          entregados: e.entregados,
          leidos: e.leidos,
        }),
      ),
    };
  }

  /** Las conversaciones que tienen algo, la más reciente primero, con lo que está sin leer. */
  async conversaciones() {
    const { rows } = await this.db.execute<{
      driver_id: string;
      texto: string;
      de: string;
      ultimo: string;
      sin_leer: number;
    }>(sql`
      select distinct on (m.driver_id)
             m.driver_id, m.texto, m.de,
             to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ultimo,
             (select count(*)::int from driver_messages n
               where n.driver_id = m.driver_id and n.de = 'conductor' and n.read_at is null) as sin_leer
        from driver_messages m
        -- Sin los eliminados: no salen en la lista y su número rojo quedaba pegado (15/12/2026).
        join drivers d on d.id = m.driver_id and d.eliminado_at is null
       order by m.driver_id, m.created_at desc
    `);
    return {
      conversaciones: rows
        .map((r) => ({ driverId: r.driver_id, ultimo: { texto: r.texto, de: r.de, at: r.ultimo }, sinLeer: r.sin_leer }))
        .sort((a, b) => b.ultimo.at.localeCompare(a.ultimo.at)),
    };
  }

  /** La conversación con un conductor, con sus inicios y cierres de turno del mismo rato. */
  async conversacion(driverId: string) {
    const recientes = await this.db
      .select()
      .from(driverMessages)
      .where(eq(driverMessages.driverId, driverId))
      .orderBy(desc(driverMessages.createdAt))
      .limit(TOPE_DE_CONVERSACION);
    const mensajes = recientes.reverse();

    // Los turnos desde el mensaje más viejo que se muestra, o los de los últimos dos días.
    const haceDosDias = new Date(Date.now() - 2 * 86_400_000);
    const desde = mensajes[0] && mensajes[0].createdAt < haceDosDias ? mensajes[0].createdAt : haceDosDias;
    const turnos = await this.db
      .select({ id: driverShifts.id, startedAt: driverShifts.startedAt, endedAt: driverShifts.endedAt, cierre: driverShifts.cierre })
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, driverId), sql`coalesce(${driverShifts.endedAt}, now()) >= ${desde.toISOString()}::timestamptz`))
      // Los cien más recientes: con el orden al derecho, a quien lleva muchos
      // turnos cortos se le quedaba por fuera justo el que tiene abierto.
      .orderBy(desc(driverShifts.startedAt))
      .limit(100);
    turnos.reverse();

    return {
      mensajes: mensajes.map((m) => aMensaje(m, false)),
      turnos: turnos.map((t) => ({
        id: t.id,
        startedAt: t.startedAt.toISOString(),
        endedAt: t.endedAt?.toISOString() ?? null,
        cierre: t.cierre,
      })),
      enTurno: turnos.some((t) => t.endedAt === null),
    };
  }

  /** La oficina abrió la conversación: lo que escribió el conductor queda leído. */
  async leidaPorLaOficina(driverId: string): Promise<{ leidos: number }> {
    const filas = await this.db
      .update(driverMessages)
      .set({ readAt: new Date(), deliveredAt: sql`coalesce(${driverMessages.deliveredAt}, now())` })
      .where(and(eq(driverMessages.driverId, driverId), eq(driverMessages.de, 'conductor'), isNull(driverMessages.readAt)))
      .returning({ id: driverMessages.id });
    if (filas.length > 0) this.realtime.mensajesCambiaron(driverId);
    return { leidos: filas.length };
  }

  /* ----------------------------------------------------------- el conductor */

  async delConductor(
    driverId: string,
    entrada: { texto?: string; rapida?: RespuestaRapida; clientId: string },
  ): Promise<Mensaje> {
    // Un reintento de la cola no pasa otra vez por el límite ni por el turno:
    // ese mensaje ya entró.
    const repetido = await this.yaEstaba(driverId, 'conductor', entrada.clientId);
    if (repetido) return aMensaje(repetido, true);

    if (!(await this.tieneTurno(driverId))) {
      throw new AppError('DRIVER_OFF_SHIFT', 'Para escribirle a la oficina hay que tener el turno abierto.');
    }
    await this.limitar(`d:${driverId}`, MENSAJES_POR_MINUTO);

    const { fila, nuevo } = await this.guardar({
      id: uuidv7(),
      driverId,
      de: 'conductor',
      texto: entrada.rapida ? RESPUESTAS_RAPIDAS[entrada.rapida] : entrada.texto!,
      rapida: entrada.rapida ?? null,
      clientId: entrada.clientId,
    });
    if (nuevo) this.realtime.mensajesCambiaron(driverId, true);
    return aMensaje(fila, true);
  }

  /** Lo que ve el conductor: su conversación, y si puede escribir ahora. */
  async paraElConductor(driverId: string) {
    const recientes = await this.db
      .select()
      .from(driverMessages)
      .where(eq(driverMessages.driverId, driverId))
      .orderBy(desc(driverMessages.createdAt))
      .limit(100);
    return {
      mensajes: recientes.reverse().map((m) => aMensaje(m, true)),
      puedeEscribir: await this.tieneTurno(driverId),
    };
  }

  /**
   * La aplicación confirma que recibió (o que mostró) mensajes de la oficina.
   * Solo toca los de ESTE conductor: un id ajeno sencillamente no coincide.
   */
  async confirmar(driverId: string, ids: string[], leidos: boolean): Promise<{ marcados: number }> {
    const filas = await this.db
      .update(driverMessages)
      .set(
        leidos
          ? { readAt: new Date(), deliveredAt: sql`coalesce(${driverMessages.deliveredAt}, now())` }
          : { deliveredAt: new Date() },
      )
      .where(
        and(
          eq(driverMessages.driverId, driverId),
          eq(driverMessages.de, 'oficina'),
          inArray(driverMessages.id, ids),
          isNull(leidos ? driverMessages.readAt : driverMessages.deliveredAt),
        ),
      )
      .returning({ id: driverMessages.id });
    if (filas.length > 0) this.realtime.mensajesCambiaron(driverId);
    return { marcados: filas.length };
  }

  /* ---------------------------------------------------- novedades de turno */

  /**
   * Inicios y cierres de turno de las últimas 24 horas, lo más reciente
   * primero. Salen de `driver_shifts`, que ya los guarda: quien entra al
   * panel después los ve igual que quien lo tenía abierto.
   */
  async novedadesDeTurno(): Promise<{ novedades: NovedadDeTurno[] }> {
    const { rows } = await this.db.execute<{
      id: string;
      tipo: 'inicio' | 'cierre';
      at: string;
      driver_id: string;
      conductor: string;
      codigo: string;
      placa: string;
      movil: string | null;
      cierre: string | null;
      minutos: number | null;
    }>(sql`
      select x.tipo || ':' || s.id as id, x.tipo,
             to_char(x.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at,
             s.driver_id, d.name as conductor, d.code as codigo, v.plate as placa, v.internal_number as movil,
             case when x.tipo = 'cierre' then s.cierre end as cierre,
             case when x.tipo = 'cierre' then round(extract(epoch from (s.ended_at - s.started_at)) / 60)::int end as minutos
        from driver_shifts s
        join drivers d on d.id = s.driver_id
        join vehicles v on v.id = s.vehicle_id
        cross join lateral (
          values ('inicio', s.started_at), ('cierre', s.ended_at)
        ) as x(tipo, at)
       where x.at is not null and x.at >= now() - interval '24 hours'
         -- Antes de abrir cada turno en dos filas (03/12/2026): sin esto se
         -- recorría la tabla entera de turnos, que crece con los años.
         and (s.started_at >= now() - interval '24 hours' or s.ended_at >= now() - interval '24 hours')
       order by x.at desc
       limit 80
    `);
    return {
      novedades: rows.map((r) => ({
        id: r.id,
        tipo: r.tipo,
        at: r.at,
        driverId: r.driver_id,
        conductor: r.conductor,
        codigo: r.codigo,
        placa: r.placa,
        movil: r.movil,
        cierre: r.cierre,
        minutos: r.minutos,
      })),
    };
  }
}
