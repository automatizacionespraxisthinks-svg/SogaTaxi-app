import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { OPEN_RIDE_STATUSES } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import {
  clientesApp,
  customers,
  direccionesConProblemas,
  drivers,
  idempotencyKeys,
  outboxEvents,
  rideAddressEdits,
  rideDriverCancellations,
  ridePhotos,
  rideStatusHistory,
  rides,
  vehicles,
} from '../../db/schema';
import { AppError } from '../../common/problem';
import { AuditService } from '../audit/audit.service';
import type { Actor } from './rides.service';

/** El teléfono con solo los dos últimos dígitos: lo que va a la bitácora. */
export const enmascarar = (telefono: string) => `${'•'.repeat(Math.max(0, telefono.length - 2))}${telefono.slice(-2)}`;

/**
 * Derechos del titular de los datos (Ley 1581 de 2012, art. 8, 14 y 15;
 * 17/11/2026).
 *
 * El cliente que pide un taxi es titular de sus datos: su teléfono, su
 * nombre, dónde lo recogieron y a dónde iba. Puede pedir conocerlos (una
 * consulta: la ley da 10 días hábiles) y que se supriman (un reclamo: 15
 * días hábiles). Antes no había cómo responder ninguna de las dos desde el
 * sistema.
 *
 * - **Consultar** devuelve todo lo que el sistema guarda de esa persona, para
 *   entregárselo.
 * - **Suprimir** borra lo que la identifica y deja lo que no: la carrera
 *   sigue contando en las cifras (fecha, zona, conductor, estado), pero sin
 *   teléfono, nombre, direcciones, notas ni foto, y con la recogida
 *   redondeada a ~1 km. La autorización que dio se conserva como prueba de
 *   que el tratamiento fue legítimo mientras duró.
 *
 * Lo que vive fuera de esta base —la conversación en Chatwoot y la memoria
 * del agente en n8n— se borra allá; la respuesta lo recuerda.
 */
/** Cuánto tiempo después de cerrada una carrera el asistente todavía la ve. */
const MINUTOS_RECIEN_CERRADA = 20;

export interface ViajeParaElAsistente {
  id: string;
  code: string;
  status: string;
  pickupText: string;
  createdAt: string;
  cerradaAt: string | null;
  pagoElectronico: boolean;
  medioPago: string;
  cancelledBy: string | null;
  cancelCode: string | null;
  movil: string | null;
}

@Injectable()
export class TitularesService {
  private readonly logger = new Logger(TitularesService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Si ese teléfono ya pidió algún taxi (y no pidió borrar sus datos). n8n lo
   * usa para mostrar el aviso de privacidad solo a los clientes nuevos: quien
   * ya pidió un taxi ya lo recibió y dio la autorización. No devuelve nada más
   * que sí o no.
   */
  async conocido(telefono: string): Promise<boolean> {
    const [fila] = await this.db
      .select({ id: customers.id })
      .from(customers)
      .innerJoin(rides, eq(rides.customerId, customers.id))
      .where(and(eq(customers.phone, telefono), sql`${customers.suprimidoAt} is null`))
      .limit(1);
    return Boolean(fila);
  }

  /**
   * Los taxis de ese teléfono que importan ahora (07/12/2026): los que
   * siguen vivos y los que se cerraron hace poco.
   *
   * El asistente de WhatsApp guardaba su propia lista de carreras por
   * conversación, y cuando esa lista se perdía (dos mensajes atendidos a la
   * vez) le decía al cliente «no vemos un taxi a su nombre» con el taxi ya
   * en camino. Ahora la lista sale de aquí en cada turno: lo que diga la base
   * de datos es lo que hay. Las recién cerradas sirven para que, si el
   * cliente reclama justo después, el asistente sepa de qué habla.
   *
   * Las reservas (SCHEDULED) no cuentan: todavía no son un taxi en camino.
   */
  async viajesDe(telefono: string): Promise<{ activas: ViajeParaElAsistente[]; cerradas: ViajeParaElAsistente[] }> {
    const filas = await this.db
      .select({
        id: rides.id,
        code: rides.code,
        status: rides.status,
        pickupText: rides.pickupText,
        createdAt: rides.createdAt,
        cerradaAt: sql<Date | null>`coalesce(${rides.finishedAt}, ${rides.updatedAt})`,
        pagoElectronico: rides.pagoElectronico,
        medioPago: rides.medioPago,
        cancelledBy: rides.cancelledBy,
        cancelCode: rides.cancelCode,
        movil: vehicles.internalNumber,
      })
      .from(rides)
      .innerJoin(customers, eq(customers.id, rides.customerId))
      .leftJoin(vehicles, eq(vehicles.id, rides.vehicleId))
      .where(
        and(
          eq(customers.phone, telefono),
          sql`${customers.suprimidoAt} is null`,
          sql`(${rides.status} in ('PENDING','NOTIFIED','ASSIGNED','DRIVER_ARRIVED','IN_PROGRESS','UNASSIGNED')
               or (${rides.status} in ('COMPLETED','CANCELLED')
                   and coalesce(${rides.finishedAt}, ${rides.updatedAt}) > now() - interval '${sql.raw(String(MINUTOS_RECIEN_CERRADA))} minutes'))`,
        ),
      )
      .orderBy(rides.createdAt)
      .limit(20);
    const viaje = (f: (typeof filas)[number]): ViajeParaElAsistente => ({
      id: f.id,
      code: f.code,
      status: f.status,
      pickupText: f.pickupText,
      createdAt: f.createdAt.toISOString(),
      cerradaAt: f.status === 'COMPLETED' || f.status === 'CANCELLED' ? (f.cerradaAt ? new Date(f.cerradaAt).toISOString() : null) : null,
      pagoElectronico: f.pagoElectronico,
      medioPago: f.medioPago,
      cancelledBy: f.cancelledBy,
      cancelCode: f.cancelCode,
      movil: f.movil ?? null,
    });
    const cerrada = (f: (typeof filas)[number]) => f.status === 'COMPLETED' || f.status === 'CANCELLED';
    return { activas: filas.filter((f) => !cerrada(f)).map(viaje), cerradas: filas.filter(cerrada).map(viaje) };
  }

  /** Lo básico de un titular, buscado por su teléfono. */
  async buscar(telefono: string) {
    const [cliente] = await this.db
      .select({
        id: customers.id,
        telefono: customers.phone,
        nombre: customers.name,
        desde: customers.createdAt,
        autorizacionVersion: customers.consentVersion,
        autorizacionFecha: customers.consentAt,
        autorizacionCanal: customers.consentChannel,
        suprimidoAt: customers.suprimidoAt,
      })
      .from(customers)
      .where(eq(customers.phone, telefono))
      .limit(1);
    if (!cliente) throw new AppError('NOT_FOUND', 'No hay ningún cliente con ese teléfono');

    const [cuenta] = await this.db
      .select({
        total: sql<number>`count(*)::int`,
        // Una reserva también cuenta (15/12/2026): todavía hay que llamarlo y llegar.
        abiertas: sql<number>`count(*) filter (where ${inArray(rides.status, [...OPEN_RIDE_STATUSES, 'SCHEDULED'])})::int`,
        ultima: sql<Date | null>`max(${rides.createdAt})`,
      })
      .from(rides)
      .where(eq(rides.customerId, cliente.id));

    return { ...cliente, carreras: cuenta?.total ?? 0, abiertas: cuenta?.abiertas ?? 0, ultimaCarrera: cuenta?.ultima ?? null };
  }

  /**
   * Todo lo que el sistema guarda del titular, para entregárselo (consulta).
   * Queda en la bitácora quién lo sacó y cuándo.
   */
  async consultar(customerId: string, actor: Actor) {
    const [cliente] = await this.db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
    if (!cliente) throw new AppError('NOT_FOUND', 'El cliente no existe');

    const carreras = await this.db
      .select({
        codigo: rides.code,
        aNombreDe: rides.nombreCliente,
        pedida: rides.createdAt,
        estado: rides.status,
        recogida: rides.pickupText,
        referencia: rides.pickupReference,
        latitud: rides.pickupLat,
        longitud: rides.pickupLng,
        destino: rides.dropoffText,
        pasajeros: rides.passengers,
        pagoElectronico: rides.pagoElectronico,
        notas: rides.notes,
        motivoDeCancelacion: rides.cancelReason,
        conductor: drivers.name,
        placa: vehicles.plate,
        tieneFoto: sql<boolean>`${rides.pickupPhotoAt} is not null`,
      })
      .from(rides)
      .leftJoin(drivers, eq(drivers.id, rides.driverId))
      .leftJoin(vehicles, eq(vehicles.id, rides.vehicleId))
      .where(eq(rides.customerId, customerId))
      .orderBy(desc(rides.createdAt));

    await this.audit.record({
      actorId: actor.id,
      actorName: actor.name,
      role: actor.role ?? actor.kind,
      action: 'Entregó los datos de un cliente (consulta del titular)',
      entity: 'customers',
      entityId: customerId,
      after: { telefono: enmascarar(cliente.phone), carreras: carreras.length },
      ip: actor.ip,
    });

    return {
      generado: new Date().toISOString(),
      responsable: 'SOGATAXI S.A.',
      titular: {
        telefono: cliente.suprimidoAt ? null : cliente.phone,
        nombre: cliente.name,
        // Lo que la oficina anotó sobre él: también es un dato suyo.
        notaDeLaOficina: cliente.notaOperadora,
        clienteDesde: cliente.createdAt,
        autorizacion: cliente.consentVersion
          ? { version: cliente.consentVersion, fecha: cliente.consentAt, canal: cliente.consentChannel }
          : null,
        datosSuprimidos: cliente.suprimidoAt,
      },
      carreras,
      fueraDeEsteSistema:
        'La conversación de WhatsApp vive en Chatwoot y en la memoria del asistente (n8n); se consulta allá.',
    };
  }

  /**
   * Suprime lo que identifica al titular (reclamo de supresión). No se puede
   * con una carrera abierta: el conductor necesita el teléfono y la
   * dirección para llegar. Todo va en una transacción: o se borra todo, o
   * nada.
   */
  async suprimir(customerId: string, motivo: string, actor: Actor) {
    const resultado = await this.db.transaction(async (tx) => {
      const [cliente] = await tx
        .select()
        .from(customers)
        .where(eq(customers.id, customerId))
        .for('update')
        .limit(1);
      if (!cliente) throw new AppError('NOT_FOUND', 'El cliente no existe');
      if (cliente.suprimidoAt) throw new AppError('VALIDATION_FAILED', 'Los datos de este cliente ya se suprimieron');

      const suyas = await tx
        .select({ id: rides.id, status: rides.status })
        .from(rides)
        .where(eq(rides.customerId, customerId));
      if (suyas.some((r) => r.status === 'SCHEDULED' || (OPEN_RIDE_STATUSES as string[]).includes(r.status))) {
        throw new AppError(
          'VALIDATION_FAILED',
          'Tiene una carrera abierta o una reserva: espere a que termine o cancélela antes de suprimir sus datos.',
        );
      }
      const ids = suyas.map((r) => r.id);

      if (ids.length > 0) {
        // La carrera queda para las cifras, sin lo que identifica a la persona.
        await tx
          .update(rides)
          .set({
            nombreCliente: null,
            pickupText: '[suprimido]',
            pickupReference: null,
            pickupLink: null,
            pickupLat: sql`round(${rides.pickupLat}::numeric, 2)::float8`,
            pickupLng: sql`round(${rides.pickupLng}::numeric, 2)::float8`,
            dropoffText: null,
            dropoffLat: null,
            dropoffLng: null,
            notes: null,
            cancelReason: sql`case when ${rides.cancelReason} is null then null else '[suprimido]' end`,
            pickupPhotoAt: null,
          })
          .where(inArray(rides.id, ids));
        await tx.delete(ridePhotos).where(inArray(ridePhotos.rideId, ids));
        // Del registro de direcciones con problemas se va lo que solo esa
        // persona escribiría («donde la señora Rosa»); una nomenclatura es de
        // la ciudad, no de ella, y lo que escribió ya quedó suprimido arriba.
        await tx
          .delete(direccionesConProblemas)
          .where(and(inArray(direccionesConProblemas.ultimaCarreraId, ids), eq(direccionesConProblemas.conNomenclatura, false)));
        await tx
          .update(rideAddressEdits)
          .set({
            previousValue: null,
            newValue: '[suprimido]',
            actorName: sql`case when ${rideAddressEdits.actor} = 'customer' then '[suprimido]' else ${rideAddressEdits.actorName} end`,
          })
          .where(inArray(rideAddressEdits.rideId, ids));
        /*
         * El historial de la carrera (16/12/2026): el nombre de quien pidió o
         * canceló desde la aplicación, el motivo de la cancelación —el mismo
         * texto que arriba se quita de la carrera— y el punto exacto donde
         * esperó el taxi, que es la puerta de la persona. También los otros dos
         * motivos que se escriben a mano: el de la oficina al finalizarla y el
         * del conductor al soltarla. Los pasos, sus
         * horas y quién los dio en la oficina o en el taxi se conservan.
         */
        await tx
          .update(rideStatusHistory)
          .set({
            actorName: sql`case when ${rideStatusHistory.actor} = 'customer' then '[suprimido]' else ${rideStatusHistory.actorName} end`,
            note: sql`case
              when ${rideStatusHistory.note} is not null
               and (${rideStatusHistory.toStatus} = 'CANCELLED'
                    or ${rideStatusHistory.note} like 'Finalizada por la oficina%'
                    or ${rideStatusHistory.note} like '% canceló: %')
              then '[suprimido]' else ${rideStatusHistory.note} end`,
            lat: sql`round(${rideStatusHistory.lat}::numeric, 2)::float8`,
            lng: sql`round(${rideStatusHistory.lng}::numeric, 2)::float8`,
          })
          .where(inArray(rideStatusHistory.rideId, ids));
        // Dónde estaba el conductor que la soltó, y lo que escribió con «Otro».
        await tx
          .update(rideDriverCancellations)
          .set({
            motivoTexto: sql`case when ${rideDriverCancellations.motivo} = 'otro' then '[suprimido]' else ${rideDriverCancellations.motivoTexto} end`,
            lat: sql`round(${rideDriverCancellations.lat}::numeric, 2)::float8`,
            lng: sql`round(${rideDriverCancellations.lng}::numeric, 2)::float8`,
          })
          .where(inArray(rideDriverCancellations.rideId, ids));
        // Lo que se le mandó a n8n de esas carreras ya se entregó: no hace
        // falta guardar la dirección ni el teléfono.
        await tx
          .update(outboxEvents)
          .set({ payload: { suprimido: true } })
          .where(and(inArray(outboxEvents.rideId, ids), inArray(outboxEvents.status, ['delivered', 'dead'])));
        // Los que todavía no salían tampoco se mandan (16/12/2026): guardaban
        // la dirección, y al entregarse la volvían a dejar hasta 30 días.
        await tx
          .update(outboxEvents)
          .set({
            payload: { suprimido: true },
            status: 'dead',
            nextAttemptAt: null,
            lastError: 'No se manda: el cliente pidió borrar sus datos',
          })
          .where(and(inArray(outboxEvents.rideId, ids), inArray(outboxEvents.status, ['pending', 'delivering'])));
      }

      // Los registros de la aplicación con ese celular, y con ellos sus sesiones (15/12/2026).
      await tx.delete(clientesApp).where(eq(clientesApp.celular, cliente.phone));

      // Respuestas guardadas para reintentos: llevan el teléfono.
      await tx.delete(idempotencyKeys).where(sql`${idempotencyKeys.responseBody}::text like ${`%${cliente.phone}%`}`);

      await tx
        .update(customers)
        .set({
          phone: `suprimido:${cliente.id}`,
          name: null,
          notaOperadora: null,
          notaPor: null,
          notaEn: null,
          suprimidoAt: new Date(),
        })
        .where(eq(customers.id, customerId));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: 'Suprimió los datos de un cliente (reclamo del titular)',
          entity: 'customers',
          entityId: customerId,
          after: { telefono: enmascarar(cliente.phone), carreras: ids.length, motivo: motivo.trim().slice(0, 200) },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );

      return { carreras: ids.length };
    });

    this.logger.log({ customerId, carreras: resultado.carreras }, 'Datos de un cliente suprimidos');
    return {
      ok: true,
      carreras: resultado.carreras,
      pendienteFuera:
        'Falta borrar la conversación en Chatwoot y la memoria del asistente en n8n: el sistema no las guarda.',
    };
  }
}
