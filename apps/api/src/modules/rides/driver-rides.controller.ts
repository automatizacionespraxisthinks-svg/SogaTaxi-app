import { puedeMarcarClienteNoAparece } from '@tax/shared';
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CANCELABLE_POR_EL_CONDUCTOR,
  cancelacionConductorSchema,
  cancelacionRelanza,
  haversineKm,
  pointSchema,
  textoDelMotivo,
} from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { AppError } from '../../common/problem';
import { loadEnv } from '../../config/env';
import { DriverGuard } from '../identity/guards';
import { RidesService, type Actor } from './rides.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { FleetService } from '../fleet/fleet.service';
import { TurnosService } from '../fleet/turnos.service';
import { EmergenciasService } from '../fleet/emergencias.service';
import { ZonesService } from '../pricing/zones.service';
import { FotosService } from './fotos.service';
import { DireccionesAprendidasService } from './direcciones-aprendidas';
import { DireccionesConProblemasService } from './direcciones-con-problemas';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

/*
 * `haceSeg` (03/12/2026): cuántos segundos hace que el conductor tocó el
 * botón. Lo manda la cola de etapas guardadas sin señal. Antes la hora era
 * la de llegada al servidor: una carrera hecha entera sin señal llegaba con
 * «a bordo» y «finalizar» en el mismo segundo, «finalizar» se rechazaba por
 * «falta tiempo» y la carrera volvía a estar abierta con el pasajero ya
 * abajo. Va en segundos transcurridos, no en hora del teléfono: así un reloj
 * mal puesto no cambia nada.
 */
const atSchema = z.object({
  at: pointSchema.optional(),
  haceSeg: z.number().int().min(0).max(12 * 3600).optional(),
});

/**
 * La hora en que el conductor marcó la etapa: ahora menos `haceSeg`, nunca
 * antes de la etapa anterior. Así no se puede usar para saltarse el tiempo
 * mínimo a bordo más allá de lo que de verdad pasó.
 */
function horaMarcada(
  haceSeg: number | undefined,
  piso: Date | null | undefined,
  conSenalHastaMs: number | null = null,
): Date {
  const ahora = Date.now();
  let marcada = ahora - (haceSeg ?? 0) * 1000;
  /*
   * Y nunca más de dos minutos antes de que el teléfono dejara de mandar
   * ubicaciones (03/12/2026, `FleetService.pisoDeEtapa`): la última que
   * llegó, o el comienzo del hueco sin señal del que acaba de volver. Si el
   * toque de verdad fue sin señal, cae dentro del hueco y este piso no lo
   * recorta. Si el teléfono tenía señal, `haceSeg` no sirve para fechar
   * hacia atrás una etapa y saltarse el tiempo mínimo a bordo.
   */
  if (conSenalHastaMs !== null) marcada = Math.max(marcada, conSenalHastaMs - MARGEN_SIN_SENAL_MS);
  return new Date(Math.min(ahora, Math.max(marcada, piso?.getTime() ?? marcada)));
}
const MARGEN_SIN_SENAL_MS = 2 * 60_000;
const cancelarSchema = cancelacionConductorSchema.and(atSchema);

/**
 * Comandos del conductor sobre su carrera.
 *
 * Un conductor solo ve y toca las carreras ofrecidas o asignadas a él; la
 * comprobación es por objeto, no solo por rol (§8.1).
 */
@Controller('v1/driver/rides')
@UseGuards(DriverGuard)
export class DriverRidesController {
  private readonly env = loadEnv();

  /**
   * Desde cuándo (ms) se puede fechar la etapa, o null si no se sabe o no
   * hace falta (sin `haceSeg`). Ver `FleetService.pisoDeEtapa`.
   */
  private async conSenalHasta(driverId: string, haceSeg: number | undefined): Promise<number | null> {
    if (!haceSeg) return null;
    return this.fleet.pisoDeEtapa(driverId).catch(() => null);
  }

  constructor(
    private readonly rides: RidesService,
    private readonly dispatch: DispatchService,
    private readonly fleet: FleetService,
    private readonly fotos: FotosService,
    private readonly realtime: RealtimeGateway,
    private readonly aprendidas: DireccionesAprendidasService,
    private readonly conProblemas: DireccionesConProblemasService,
    private readonly turnos: TurnosService,
    private readonly emergencias: EmergenciasService,
    private readonly zones: ZonesService,
  ) {}

  /**
   * La foto del lugar que mandó el cliente. Solo para el conductor de la
   * carrera, y solo mientras va a recogerlo: es la puerta de una casa.
   */
  @Get(':rideId/photo')
  async photo(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const ride = await this.ownRide(rideId, requireDriver(request).id);
    if (ride.status !== 'ASSIGNED' && ride.status !== 'DRIVER_ARRIVED') {
      throw new AppError('NOT_FOUND', 'La foto solo se ve mientras vas a recoger al cliente');
    }
    const foto = await this.fotos.leer(rideId);
    if (!foto) throw new AppError('NOT_FOUND', 'Esta carrera no tiene foto');
    void reply.header('content-type', foto.mimeType).header('cache-control', 'private, no-store');
    return foto.content;
  }

  /**
   * Lo que la PWA necesita al abrir: quién es, si tiene carrera en curso y si
   * hay una oferta esperando. Es la primera llamada de la aplicación.
   */
  @Get('me')
  async me(@Req() request: FastifyRequest) {
    const driver = requireDriver(request);
    // Si su sanción automática ya se cumplió, vuelve a disponible ya, no
    // cuando pase el barrido (03/12/2026): si no, la app veía la sanción
    // vencida con el turno todavía en pausa y se quedaba en «En pausa»
    // mientras el despacho ya le mandaba ofertas.
    await this.fleet.reactivarSancionesCumplidas(driver.id).catch(() => 0);
    // La app Android dice su versión en cada vuelta (13/12/2026): así el panel
    // sabe quién ya actualizó aunque no haya vuelto a entrar.
    const version = Number(request.headers['x-app-version']);
    if (Number.isInteger(version) && version > 0 && version < 1_000_000) {
      await this.fleet.anotarVersionDeLaApp(driver.deviceId, version).catch(() => undefined);
    }

    const [session, shift, totals, documentos, suspendidoHasta] = await Promise.all([
      this.rides.driverSession(driver.id),
      this.fleet.currentShift(driver.id),
      this.fleet.todayTotals(driver.id),
      this.fleet.avisosParaElConductor(driver.id),
      this.fleet.suspensionDe(driver.id),
    ]);

    return {
      driver: { id: driver.id, code: driver.code, name: driver.name },
      shift,
      // Hasta cuándo dura la sanción automática (03/12/2026): el turno sigue
      // en pausa y vuelve solo a «disponible» a esa hora. Nulo si no hay.
      suspendidoHasta: suspendidoHasta?.toISOString() ?? null,
      // Si el turno se le cerró solo (30/11/2026), el porqué; nulo si no.
      turnoCerrado: shift ? null : await this.fleet.cierreAutomaticoDe(driver.id),
      totals,
      /*
       * Los documentos vencidos o por vencer (27/11/2026), para avisarle al
       * entrar: su licencia y los papeles del carro. `bloquea` dice si con
       * algo vencido no podrá abrir turno, que depende de si la empresa
       * activó esa regla.
       */
      avisos: documentos.avisos.map((d) => ({
        // `id` y `visto` son del 29/11/2026: con el id la aplicación avisa
        // que el conductor lo cerró con la X. Las versiones de antes los
        // ignoran y siguen mostrando el aviso como siempre.
        id: d.id,
        visto: d.visto,
        clase: d.clase,
        nombre: d.nombre,
        placa: d.placa ?? null,
        fecha: d.fecha,
        vencido: d.vencido,
        dias: d.dias,
        texto: d.texto,
        bloquea: d.bloquea,
      })),
      /** Si la oficina lo habilitó, o habilitó un carro suyo, y hasta cuándo. */
      excepciones: documentos.excepciones.map((e) => ({ de: e.de, placa: e.placa ?? null, hasta: e.hasta.toISOString() })),
      /*
       * Las reglas que la PWA necesita para comportarse igual que el
       * servidor. Vienen de aquí para que cambiarlas en el entorno de la API
       * no deje a la PWA haciendo otra cosa ni obligue a recompilarla:
       *
       *  - `minRideMinutes`: los minutos que tiene bloqueado «Finalizar».
       *  - `positionSeconds`: cada cuánto manda la posición, en carrera y en
       *    espera. Es lo que marca cada cuánto se mueve su taxi en el mapa
       *    de la oficina, porque cada envío se reparte por el socket.
       */
      rules: {
        minRideMinutes: this.env.MIN_DURACION_CARRERA_MIN,
        // El radio de «Llegué» (17/11/2026): la PWA lo tenía fijo en 150 m,
        // y si la oficina cambiaba `ARRIVAL_RADIUS_METERS` la pantalla decía
        // una cosa y el servidor registraba otra.
        arrivalRadiusMeters: this.env.ARRIVAL_RADIUS_METERS,
        // A los cuántos minutos sin ubicación se cierra solo el turno (24/12/2026):
        // la app decía siempre «20», aunque la oficina lo cambiara en Ajustes.
        posicionMaximaMin: this.zones.ajustesDespacho().posicionMaximaMin,
        positionSeconds: {
          ride: this.env.POSITION_REPORT_RIDE_SECONDS,
          idle: this.env.POSITION_REPORT_IDLE_SECONDS,
        },
      },
      ...session,
      // La oferta que estaba esperando, con lo mismo que trae la del socket (etapa 3).
      pendingOffer: session.pendingOffer
        ? {
            ...session.pendingOffer,
            ...(session.pendingOffer.ride.porTurnos
              ? await this.turnos
                  .paraLaOferta(driver.id, session.pendingOffer.ride, session.pendingOffer.deTurno)
                  .catch(() => ({}))
              : {}),
          }
        : null,
      // Su turno en la cola y las cantidades por barrio (etapa 3). Una aplicación anterior lo ignora.
      turno: shift ? await this.turnos.paraElConductor(driver.id).catch(() => null) : null,
      // La campana (etapa 4): solo dice si su aviso llegó y sigue abierto. No nombra la emergencia.
      campana: await this.emergencias.tieneAbierta(driver.id).catch(() => false),
    };
  }

  /** Los servicios de hoy, para decir cuál estaba mal ubicado (etapa 3, pantalla 4). */
  @Get('hoy')
  serviciosDeHoy(@Req() request: FastifyRequest) {
    return this.conProblemas.serviciosDeHoy(requireDriver(request).id);
  }

  /** «Esta dirección estaba mal ubicada»: la oficina verá dónde recogió al cliente. */
  @Post(':rideId/direccion-mal')
  @HttpCode(204)
  async direccionMal(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    const driver = requireDriver(request);
    await this.conProblemas.avisoDelConductor(rideId, { id: driver.id, name: driver.name, code: driver.code });
  }

  @Post(':rideId/accept')
  accept(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    const driver = requireDriver(request);
    return this.dispatch.accept(rideId, driver.id, actorFrom(request));
  }

  /**
   * El conductor cerró un recordatorio de documentos con la X (29/11/2026).
   * Queda como visto: no le vuelve a salir hasta el plazo siguiente, y la
   * oficina sabe que se enteró. Repetirlo no hace nada.
   */
  @Post('avisos/:avisoId/visto')
  async avisoVisto(@Req() request: FastifyRequest, @Param('avisoId', ParseUUIDPipe) avisoId: string) {
    await this.fleet.marcarRecordatorioVisto(requireDriver(request).id, avisoId);
    return { ok: true };
  }

  @Post(':rideId/reject')
  async reject(@Req() request: FastifyRequest, @Param('rideId', ParseUUIDPipe) rideId: string) {
    await this.dispatch.reject(rideId, requireDriver(request).id);
    return { ok: true };
  }

  /**
   * «Llegué». A menos de 150 m del punto es normal; más lejos se acepta
   * igual, pero queda registrada la excepción (§5.3). El conductor no se
   * queda bloqueado por un GPS impreciso en una vereda.
   *
   * En una carrera sin ubicar no se mide: su punto es el centro del pueblo,
   * no el del cliente, y toda llegada saldría como excepción.
   */
  @Post(':rideId/arrived')
  async arrived(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(atSchema)) body: z.infer<typeof atSchema>,
  ) {
    const driver = requireDriver(request);
    const ride = await this.ownRide(rideId, driver.id);
    if (yaPaso(ride.status, 'DRIVER_ARRIVED')) return ride;

    let note: string | undefined;
    if (body.at && ride.pickupLat && ride.pickupLng && ride.pickupSource !== 'sin_ubicar') {
      const meters =
        haversineKm(body.at, { lat: ride.pickupLat, lng: ride.pickupLng }) * 1000;
      if (meters > this.env.ARRIVAL_RADIUS_METERS) {
        note = `Excepción: marcó llegada a ${Math.round(meters)} m del punto`;
      }
    }

    const arrivedAt = horaMarcada(body.haceSeg, ride.assignedAt, await this.conSenalHasta(driver.id, body.haceSeg));
    return this.rides.transition(rideId, 'DRIVER_ARRIVED', actorFrom(request), {
      soloConConductor: driver.id,
      note,
      at: body.at,
      // Detenido o andando (11/12/2026): un «Llegué» marcado andando no enseña dónde es la recogida.
      patch: { arrivedAt, llegoDetenido: await this.aprendidas.llegoDetenido(driver.id, body.at, arrivedAt) },
      event: { type: 'ride.driver_arrived' },
    });
  }

  @Post(':rideId/board')
  async board(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(atSchema)) body: z.infer<typeof atSchema>,
  ) {
    const driver = requireDriver(request);
    const ride = await this.ownRide(rideId, driver.id);
    if (yaPaso(ride.status, 'IN_PROGRESS')) return ride;

    const aBordo = await this.rides.transition(rideId, 'IN_PROGRESS', actorFrom(request), {
      soloConConductor: driver.id,
      note: 'Pasajero a bordo',
      at: body.at,
      patch: {
        startedAt: horaMarcada(
          body.haceSeg,
          ride.arrivedAt ?? ride.assignedAt,
          await this.conSenalHasta(driver.id, body.haceSeg),
        ),
      },
      event: { type: 'ride.started' },
    });
    // Dónde se recogió de verdad, contra lo que el sistema creía (11/12/2026).
    // En segundo plano: el conductor no espera por esto.
    void this.conProblemas.trasLaRecogida(rideId, body.at);
    return aBordo;
  }

  @Post(':rideId/finish')
  async finish(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(atSchema)) body: z.infer<typeof atSchema>,
  ) {
    const driver = requireDriver(request);
    const ride = await this.ownRide(rideId, driver.id);
    if (yaPaso(ride.status, 'COMPLETED')) return ride;

    /*
     * Tiempo mínimo a bordo. La PWA tiene el botón bloqueado esos minutos,
     * pero eso es cortesía: quien quiera saltárselo llama a la API sin la
     * PWA, y aquí es donde de verdad se impide. La oficina sí puede cerrar
     * antes desde el panel, que es otra ruta: para eso está.
     */
    const minimoMs = this.env.MIN_DURACION_CARRERA_MIN * 60_000;
    const finalizada = horaMarcada(
      body.haceSeg,
      ride.startedAt ?? ride.arrivedAt ?? ride.assignedAt,
      await this.conSenalHasta(driver.id, body.haceSeg),
    );
    if (ride.status === 'IN_PROGRESS' && ride.startedAt) {
      const faltanMs = ride.startedAt.getTime() + minimoMs - finalizada.getTime();
      if (faltanMs > 0) {
        const minutos = Math.ceil(faltanMs / 60_000);
        throw new AppError(
          'RIDE_TOO_SHORT',
          `Todavía no se puede finalizar: falta${minutos === 1 ? '' : 'n'} ${minutos} ${minutos === 1 ? 'minuto' : 'minutos'}`,
        );
      }
    }

    /*
     * Aqui es donde la carrera consigue su destino. Casi nadie lo dice por
     * WhatsApp —lo dice ya montado en el carro—, asi que hasta este momento
     * la mayoria de carreras solo tienen punto de partida. La posicion del
     * conductor al cerrar es el destino, y con el salen la distancia y la
     * tarifa real.
     */
    const cierre = await this.rides.cierreDeCarrera(ride, body.at);

    const updated = await this.rides.transition(rideId, 'COMPLETED', actorFrom(request), {
      soloConConductor: driver.id,
      at: body.at,
      note: cierre.note,
      patch: { finishedAt: finalizada, ...cierre.patch },
      event: {
        type: 'ride.completed',
        payload: { distanceKm: cierre.patch.distanceKm },
      },
    });

    // El conductor vuelve a Disponible, condición de la transición (§5.3).
    await this.dispatch.releaseDriver(driver.id);
    return updated;
  }

  /** Comprueba que la carrera es de este conductor antes de dejar tocarla. */
  /**
   * El conductor cancela su carrera por una causa mayor, con motivo.
   *
   * Solo antes de recoger al cliente: asignada o en el lugar. Con el pasajero
   * a bordo ya no: la carrera se termina, o la oficina decide. La máquina de
   * estados también lo impide; aquí se dice con palabras del conductor.
   *
   * Queda en la bitácora de la carrera (con dónde estaba el conductor), en la
   * auditoría y en Reportes, y la oficina recibe una alerta: el cliente se
   * quedó sin taxi y alguien tiene que ocuparse.
   */
  @Post(':rideId/cancel')
  async cancel(
    @Req() request: FastifyRequest,
    @Param('rideId', ParseUUIDPipe) rideId: string,
    @Body(zodBody(cancelarSchema)) body: z.infer<typeof cancelarSchema>,
  ) {
    const driver = requireDriver(request);
    const ride = await this.ownRide(rideId, driver.id);
    if (!(CANCELABLE_POR_EL_CONDUCTOR as readonly string[]).includes(ride.status)) {
      throw new AppError(
        'INVALID_TRANSITION',
        ride.status === 'IN_PROGRESS'
          ? 'Con el pasajero a bordo ya no se puede cancelar: termina la carrera o llama a la oficina.'
          : 'Esta carrera ya no se puede cancelar.',
      );
    }

    const motivo = textoDelMotivo(body.motivo, body.detalle);

    // «El cliente no aparece» solo vale con el taxi ya en el punto: marcarlo
    // desde lejos era la forma de soltar la carrera sin que contara.
    if (body.motivo === 'cliente_no_aparece' && !puedeMarcarClienteNoAparece(ride.status)) {
      throw new AppError(
        'INVALID_TRANSITION',
        'Para marcar que el cliente no aparece, primero tienes que llegar al punto y tocar «Llegué».',
      );
    }

    /*
     * Fuerza mayor (21/11/2026): la carrera no se cancela, se le busca otro
     * taxi al cliente y se le avisa cuando lo haya. Solo «El cliente no
     * aparece» la cierra.
     */
    if (cancelacionRelanza(body.motivo)) {
      return this.dispatch.soltarPorFuerzaMayor(
        rideId,
        { id: driver.id, name: driver.name, code: driver.code },
        { clave: body.motivo, texto: motivo },
        body.at,
      );
    }

    // El motivo va solo: quién canceló ya queda en `cancelled_by` y en la
    // bitácora, y así se lee igual en el panel, en Reportes y en n8n.
    const cancelada = await this.rides.cancel(rideId, motivo, actorFrom(request), {
      code: body.motivo,
      at: body.at,
      soloConConductor: driver.id,
    });

    this.realtime.alertOffice({
      kind: 'driver_cancelled',
      rideId,
      code: ride.code,
      message: `${driver.name} (${driver.code}) canceló ${ride.code}: ${motivo}. Se cerró la carrera y se le avisó al cliente.`,
    });
    return cancelada;
  }

  private async ownRide(rideId: string, driverId: string) {
    const ride = await this.rides.byId(rideId);
    if (ride.driverId !== driverId) {
      throw new AppError('FORBIDDEN', 'Esa carrera no está asignada a este conductor');
    }
    return ride;
  }
}

/**
 * La etapa ya estaba dada. El celular reintenta cuando se le cae la señal a
 * mitad de camino: la primera vez sí llegó y lo que se perdió fue la
 * respuesta. Se le contesta con la carrera como está, sin error y sin tocar
 * nada: antes recibía un rechazo y la aplicación tiraba la etapa, o le
 * mostraba al conductor un fallo de algo que había salido bien.
 */
const ORDEN_DE_ETAPAS = ['DRIVER_ARRIVED', 'IN_PROGRESS', 'COMPLETED'] as const;
export function yaPaso(estado: string, etapa: (typeof ORDEN_DE_ETAPAS)[number]): boolean {
  const va = (ORDEN_DE_ETAPAS as readonly string[]).indexOf(estado);
  return va >= ORDEN_DE_ETAPAS.indexOf(etapa);
}

function requireDriver(request: FastifyRequest) {
  if (!request.driver) throw new AppError('UNAUTHORIZED', 'Sin conductor en la petición');
  return request.driver;
}

function actorFrom(request: FastifyRequest): Actor {
  const driver = requireDriver(request);
  return { kind: 'driver', name: driver.name, id: driver.id, role: 'conductor', ip: request.ip };
}
