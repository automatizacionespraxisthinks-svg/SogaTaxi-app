import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { and, desc, eq, getTableColumns, gt, gte, ilike, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { CreateRideInput, MedioDePago, NivelDeRecogida, Point, RideStatus, TransitionActor, WaveLogEntry } from '@tax/shared';
import { RIDE_STATUS_LABEL } from '@tax/shared';
import {
  LINEA_APLICACION,
  MAX_CARRERAS_ACTIVAS,
  OPEN_RIDE_STATUSES,
  RESERVA_MAX_DIAS,
  ambitoDelTexto,
  RESERVA_TOLERANCIA_MIN,
  canTransition,
  enlaceDeMapaValido,
  formatRideCode,
  haversineKm,
  leerDireccion,
  leerVia,
  mismaVia,
  nombreClaro,
  normalizarParaBuscar,
  puntoDeEnlace,
  recogidaSinSentido,
  tieneNomenclatura,
} from '@tax/shared';
import { DB, type Database, type Tx } from '../../db/db.module';
import {
  customers,
  drivers,
  rideAddressEdits,
  rideOffers,
  rideStatusHistory,
  rides,
  vehicles,
  wahaSessions,
  users,
} from '../../db/schema';
import { AppError } from '../../common/problem';
import { AuditService, type AuditEntryInput } from '../audit/audit.service';
import { OutboxService } from '../integrations/outbox.service';
import { TrayectosService } from '../pricing/trayectos.service';
import { GeocodingService, type MotivoGeocodificacion } from '../pricing/geocoding.service';
import { SitiosPorSectorService } from '../pricing/sitios-por-sector.service';
import { centroDelPueblo, DONDE_SE_RECOGE, puebloNombrado } from '../../db/municipios-vecinos';
import { REDIS, redisKeys } from '../../redis/redis.module';
import type { Redis } from 'ioredis';
import { ZonesService } from '../pricing/zones.service';
import { CatalogoService } from '../pricing/catalogo.service';
import { DispatchService, type RevisionDeCambio } from '../dispatch/dispatch.service';
import { vueltaNueva } from '../dispatch/estado-de-busqueda';
import { isUniqueViolation } from '../../common/pg-errors';
import { contiene, patronDeBusqueda } from '../../common/buscar';
import { deAPocos } from '../../common/de-a-pocos';
import { RealtimeGateway, restan } from '../../realtime/realtime.gateway';
import { PushService } from '../push/push.service';
import { enmascarar } from './titulares.service';
import { CARRERAS_PARA_RECORDAR, nombresUsados, recogidasUsadas, type NombreUsado, type RecogidaUsada } from './lo-de-siempre';
import { FotosService } from './fotos.service';
import { ubicarRecogida, type RecogidaUbicada } from './ubicar-recogida';
import { DireccionesAprendidasService, claveDeDireccion } from './direcciones-aprendidas';
import { DireccionesConProblemasService } from './direcciones-con-problemas';
import { DireccionesFijadasService } from './direcciones-fijadas';
import { BarriosService } from '../pricing/barrios.service';

/**
 * Con qué estados se puede cambiar el medio de pago (03/12/2026). Las
 * reservas sin lanzar también: todavía no se le ofrecieron a nadie.
 */
const MEDIO_DE_PAGO_CAMBIABLE: RideStatus[] = ['SCHEDULED', 'PENDING', 'NOTIFIED', 'UNASSIGNED', 'ASSIGNED'];

/**
 * La carrera para el listado, con solo las rondas del intento en curso
 * (03/12/2026). El listado trae hasta cientos de carreras y el panel solo usa
 * del registro de rondas la última y cuántas van en el intento («3 rondas,
 * nadie aceptó»); el registro entero, que puede llegar a cientos de entradas
 * por carrera, va en el detalle. Las entradas viejas
 * sin intento se dejan, que son de antes de que existiera.
 */
const CARRERA_CON_RONDAS_DEL_INTENTO = {
  ...getTableColumns(rides),
  waveLog: sql<WaveLogEntry[]>`(
    select coalesce(jsonb_agg(t.e order by t.i), '[]'::jsonb)
      from jsonb_array_elements(${rides.waveLog}) with ordinality as t(e, i)
     where coalesce((t.e->>'intento')::int, ${rides.intentoDespacho}) = ${rides.intentoDespacho}
  )`.as('wave_log'),
};

/**
 * Lo que recibe el conductor de una carrera que todavía no acepta
 * (24/12/2026): lo mismo que la oferta del socket. Antes iba la fila entera,
 * con las notas, donde a veces va el nombre de quien espera.
 */
const LO_QUE_VE_EN_LA_OFERTA = {
  id: rides.id,
  code: rides.code,
  status: rides.status,
  version: rides.version,
  pickupText: rides.pickupText,
  pickupReference: rides.pickupReference,
  pickupLat: rides.pickupLat,
  pickupLng: rides.pickupLng,
  pickupSource: rides.pickupSource,
  pickupNivel: rides.pickupNivel,
  vehicleType: rides.vehicleType,
  passengers: rides.passengers,
  pagoElectronico: rides.pagoElectronico,
  medioPago: rides.medioPago,
  servicio: rides.servicio,
  etaMinutes: rides.etaMinutes,
  wave: rides.wave,
  intentoDespacho: rides.intentoDespacho,
  /** Solo si va por turnos: el estado de la búsqueda es de la oficina. */
  porTurnos: sql<boolean>`${rides.despachoTurnos} is not null`,
};

/** Cómo se dice en el registro de dónde salió el punto de recogida. */
const ORIGEN_EN_PALABRAS = {
  compartida: 'que compartió el cliente',
  catalogo: 'de un lugar del catálogo',
  geocodificada: 'ubicada con Google',
} as const;

/**
 * La «línea» de las carreras que registra la oficina desde el panel. No es
 * una línea de WhatsApp: se guarda tal cual, y en Reportes sale aparte.
 */
export const LINEA_OFICINA = 'Oficina';

export interface Actor {
  kind: TransitionActor;
  name: string;
  id?: string;
  role?: string;
  ip?: string;
}

export interface TransitionOptions {
  note?: string;
  at?: Point;
  /** Cambios adicionales sobre la fila de la carrera. */
  patch?: Partial<typeof rides.$inferInsert>;
  /** Evento que se publica hacia n8n dentro de la misma transacción. */
  event?: { type: Parameters<OutboxService['enqueue']>[1]['type']; payload?: Record<string, unknown> };
  /**
   * Solo si la carrera sigue con este conductor (se mira con la fila
   * bloqueada). La oficina decide sobre el taxi que estaba viendo: si en el
   * entretanto otro la aceptó, no se le cambia la suya.
   */
  soloConConductor?: string | null;
  /** Solo si la carrera sigue en este estado (se mira con la fila bloqueada). */
  soloDesde?: RideStatus;
  /** El estado en que estaba, leído con la fila bloqueada. */
  alBloquear?: (estado: RideStatus) => void;
  /**
   * Con el cambio ya guardado y antes de `ride:changed`: lo que hay que
   * decirle a alguien antes de que su aplicación vuelva a preguntar.
   */
  antesDeAvisar?: (ride: typeof rides.$inferSelect) => void;
}

/**
 * Carreras.
 *
 * Es dueño del ciclo de vida, de la edición de dirección (RF-11) y del
 * historial de estados (§4.1).
 *
 * TODO cambio de estado pasa por `transition()`. Es a propósito: la tabla de
 * transiciones de `@tax/shared` se comprueba en un único sitio, y en la misma
 * transacción se escriben el historial, la auditoría y el evento del outbox.
 * Un atajo que actualice `rides.status` por fuera se saltaría las tres cosas.
 */
@Injectable()
export class RidesService {
  private readonly logger = new Logger(RidesService.name);

  /** Los pedidos que se guardan a la vez: el resto de las conexiones queda para aceptar, ver el taxi y despachar. */
  private readonly alCrear = deAPocos(6);

  /**
   * Mas alla de esto, la lectura del GPS no se cree. Paipa-Bogota son unos
   * 180 km, asi que un intermunicipal largo sigue cabiendo; lo que no cabe
   * es un (0, 0), que da la vuelta al mundo.
   */
  private static readonly DISTANCIA_MAXIMA_KM = 300;

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly trayectos: TrayectosService,
    private readonly geocoding: GeocodingService,
    private readonly zones: ZonesService,
    @Inject(CatalogoService) private readonly catalogo: CatalogoService,
    private readonly realtime: RealtimeGateway,
    private readonly fotos: FotosService,
    @Inject(forwardRef(() => DispatchService))
    private readonly dispatch: DispatchService,
    private readonly aprendidas: DireccionesAprendidasService,
    private readonly conProblemas: DireccionesConProblemasService,
    private readonly fijadas: DireccionesFijadasService,
    private readonly barrios: BarriosService,
    private readonly sitios: SitiosPorSectorService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly push: PushService,
  ) {}

  /**
   * Rechaza un punto que no es de Paipa. Que no caiga en una zona no es
   * motivo: las zonas son para las estadísticas, y un rincón del municipio
   * sin dibujar no puede dejar a un cliente sin taxi.
   */
  private async exigirMunicipio(point: Point): Promise<void> {
    const { dentro, municipio } = await this.geocoding.cobertura(point);
    if (!dentro) {
      throw new AppError(
        'OUT_OF_COVERAGE',
        municipio
          ? `El punto de recogida queda en ${municipio}, fuera del área de servicio (${DONDE_SE_RECOGE})`
          : `El punto de recogida está fuera del área de servicio (${DONDE_SE_RECOGE})`,
      );
    }
  }

  /**
   * La línea por la que entró el pedido, con el nombre que se ve en el panel.
   *
   * n8n puede mandar el nombre de la sesión de WAHA, el número de la línea
   * o su nombre: los tres llevan a la misma fila, y se guarda siempre el
   * nombre, para que en Reportes una línea no salga tres veces escrita de
   * tres formas. Si no coincide con ninguna, se guarda tal cual llegó: mejor
   * un nombre raro que perder de dónde vino la carrera.
   */
  private async lineaRegistrada(dicha: string | undefined): Promise<string | null> {
    if (!dicha) return null;
    if (dicha === LINEA_OFICINA || dicha === LINEA_APLICACION) return dicha;
    const digitos = (texto: string | null) => (texto ?? '').replace(/\D/g, '').slice(-10);
    const buscada = dicha.trim();
    try {
      const lineas = await this.db
        .select({ id: wahaSessions.id, label: wahaSessions.label, phone: wahaSessions.phone })
        .from(wahaSessions);
      const hallada =
        lineas.find((l) => l.id === buscada) ??
        lineas.find((l) => l.label.trim().toLowerCase() === buscada.toLowerCase()) ??
        (digitos(buscada).length >= 7
          ? lineas.find((l) => digitos(l.phone) === digitos(buscada) || digitos(l.label) === digitos(buscada))
          : undefined);
      if (hallada) return hallada.label;
      this.logger.warn({ line: buscada }, 'La línea del pedido no coincide con ninguna registrada: se guarda tal cual');
    } catch (error) {
      this.logger.warn({ error, line: buscada }, 'No se pudieron leer las líneas: se guarda la línea tal cual');
    }
    return buscada;
  }

  /* ------------------------------------------------------------- creación */

  /**
   * El código legible de la carrera: R-año-consecutivo, y el consecutivo
   * vuelve a 000001 cada año (02/12/2026). Antes salía de una sola secuencia
   * para siempre, y el año se leía del reloj del servidor, que corre en UTC:
   * las carreras del 31 de diciembre por la noche habrían salido con el año
   * siguiente. Ahora el año es el de Colombia y el contador va por año.
   *
   * La fila del año se bloquea al actualizarla, así que dos peticiones
   * simultáneas no obtienen el mismo número. La primera carrera de un año
   * crea la fila partiendo del último código ya usado ese año, por si hubiera
   * alguno: nunca se entrega un número menor.
   *
   * Por fuera de la transacción que guarda la carrera (31/12/2026): adentro,
   * la fila del año quedaba bloqueada hasta el final y cada carrera nueva
   * esperaba a que las de adelante terminaran de guardarse. En una hora pico
   * pedir un taxi llegó a tardar diez segundos. A cambio, si una carrera no
   * se alcanza a guardar, su número queda sin usar.
   */
  private async siguienteCodigo(): Promise<string> {
    const tx = this.db;
    const anio = sql`extract(year from now() at time zone 'America/Bogota')::int`;
    const siguiente = await tx.execute<{ year: number; last: number }>(sql`
      update ride_code_counters set last = last + 1
       where year = ${anio}
      returning year, last
    `);
    let fila = siguiente.rows[0];
    if (!fila) {
      const primera = await tx.execute<{ year: number; last: number }>(sql`
        insert into ride_code_counters (year, last)
        select a.anio,
               coalesce((
                 select max(substring(r.code from 8)::int) from rides r
                  where r.code ~ ('^R-' || a.anio || '-[0-9]{1,9}$')
               ), 0) + 1
          from (select ${anio} as anio) a
        on conflict (year) do update set last = ride_code_counters.last + 1
        returning year, last
      `);
      fila = primera.rows[0];
    }
    if (!fila) throw new AppError('INTERNAL', 'No se pudo generar el código de la carrera');
    let codigo = formatRideCode(Number(fila.year), Number(fila.last));

    /*
     * Si el número ya está usado, el contador se pone al día con el mayor
     * código del año (03/12/2026). Pasa si la API vieja siguió creando
     * carreras mientras la nueva aplicaba la migración que creó el contador:
     * sin esto, cada carrera chocaba con el código repetido y no entraba
     * ninguna. La comprobación normal es una búsqueda por índice; el recuento
     * caro solo corre ese día.
     */
    const usado = await tx.execute<{ hay: boolean }>(sql`select exists(select 1 from rides where code = ${codigo}) as hay`);
    if (usado.rows[0]?.hay) {
      const alDia = await tx.execute<{ year: number; last: number }>(sql`
        update ride_code_counters
           set last = greatest(last, coalesce((
                 select max(substring(r.code from 8)::int) from rides r
                  where r.code ~ ('^R-' || ${fila.year}::int || '-[0-9]{1,9}$')
               ), 0)) + 1
         where year = ${fila.year}::int
        returning year, last
      `);
      const nueva = alDia.rows[0];
      if (!nueva) throw new AppError('INTERNAL', 'No se pudo generar el código de la carrera');
      codigo = formatRideCode(Number(nueva.year), Number(nueva.last));
    }
    return codigo;
  }

  async create(input: CreateRideInput, actor: Actor, opciones: { reserva?: Reserva; clienteAppId?: string; movil?: string } = {}) {
    // Una reserva (02/12/2026) se guarda igual que cualquier carrera, pero
    // queda en «Reservada»: no busca taxi ni le avisa a nadie hasta su hora.
    const reserva = opciones.reserva;
    if (reserva) validarReserva(reserva);
    /*
     * El punto de recogida, por orden de confianza.
     *
     * Si el cliente compartio su ubicacion, esa manda: es exacta al metro y
     * no hay nada que adivinar. Si solo escribio una direccion, la resuelve
     * el geocodificador —aqui, nunca el agente de n8n, que podria cambiarle
     * un digito sin que se note— y lo que devuelve ya viene comprobado
     * contra las zonas con servicio.
     */
    // El enlace de ubicación del cliente cuenta como compartida: si n8n no
    // mandó el punto aparte, se lee del propio enlace.
    const pickupLink = enlaceDeMapaValido(input.pickup.link);
    let point = input.pickup.point ?? puntoDeEnlace(pickupLink) ?? undefined;

    /*
     * Datos que no sirven (21/11/2026). Una recogida «disponible» sin
     * ubicación compartida no la encuentra ningún conductor: se le devuelve
     * al agente MISSING_LOCATION, que ya sabe pedir la ubicación. Y si n8n
     * avisó que el nombre de WhatsApp no sirve, sin un nombre claro no se crea.
     */
    if (!point && recogidaSinSentido(input.pickup.text) && recogidaSinSentido(input.pickup.reference)) {
      throw new AppError(
        'MISSING_LOCATION',
        `«${input.pickup.text}» no es una dirección: pídale al cliente la dirección exacta o que comparta su ubicación por WhatsApp`,
      );
    }
    if (input.nombreObligatorio && !nombreClaro(input.customerName)) {
      throw new AppError(
        'MISSING_CUSTOMER_NAME',
        'El nombre de WhatsApp no sirve para identificar al cliente: pregúntale a nombre de quién va el taxi y vuelve a pedirlo con ese nombre',
      );
    }
    // El medio exacto si vino; si no, lo que diga la marca de antes.
    const medioPago: MedioDePago = input.medioPago ?? (input.pagoElectronico ? 'electronico' : 'efectivo');
    let pickupSource: 'compartida' | 'catalogo' | 'geocodificada' | 'sin_ubicar' = 'compartida';
    // Qué tanto se le cree al punto (11/12/2026): la ubicación del cliente es exacta.
    let pickupNivel: NivelDeRecogida = 'exacta';
    let direccionResuelta: string | undefined;
    // El punto es de ese cliente y de nadie más («mi casa»): ver `RecogidaUbicada.delCliente`.
    let soloDelCliente = false;
    let pickupText = input.pickup.text;

    /*
     * Sin ubicación compartida hay dos ayudas, Google y el catálogo de
     * lugares, y quién manda depende de cómo lo dijo el cliente: está todo
     * en `ubicarRecogida`, que es la misma función con que se corrige una
     * dirección (02/12/2026). Solo mueve el punto: `pickupText`, lo que lee
     * el conductor, sigue siendo lo que escribió el cliente.
     */
    // Para el registro: por qué Google no la ubicó, si no la ubicó.
    let motivoDeGoogle: MotivoGeocodificacion | undefined;

    if (!point) {
      const ubicada = await this.ubicarTexto(input.pickup.text, input.pickup.reference, { telefono: input.customerPhone });
      motivoDeGoogle = ubicada.motivoDeGoogle;
      if (ubicada.hallazgo) {
        point = ubicada.hallazgo.point;
        pickupSource = ubicada.hallazgo.source;
        pickupNivel = ubicada.hallazgo.nivel;
        direccionResuelta = ubicada.hallazgo.direccion;
        soloDelCliente = ubicada.hallazgo.delCliente ?? false;
      }
    }

    /*
     * Si no se pudo ubicar, la carrera se crea igual.
     *
     * El cliente da una direccion y el conductor la lee: asi se ha despachado
     * toda la vida y no hace falta un mapa para eso. Lo unico que necesita
     * coordenadas es el despacho, porque las oleadas son radios y un radio
     * necesita un centro; para eso basta el centro del pueblo.
     *
     * Rechazar la carrera seria lo peor de los dos mundos: el cliente se
     * queda sin taxi por un geocodificador que no entendio una nomenclatura
     * que el conductor habria leido sin problema. Queda marcada como
     * `sin_ubicar` para que en el panel se vea que ese punto del mapa es el
     * del pueblo y no el del cliente.
     */
    if (!point) {
      this.exigirVeredaUbicada(input.pickup.text, input.pickup.reference, motivoDeGoogle);
      // Al cliente de WhatsApp primero se le pregunta, hasta dos veces (11/12/2026).
      if (input.preguntarSiNoSeUbica) await this.preguntarAntesDeCrear(input.customerPhone, input.pickup.text, input.pickup.reference, motivoDeGoogle);
      // Si nombró un pueblo cercano sale hacia allá, no desde la plaza de Sogamoso (15/12/2026).
      const enElPueblo = this.porElPueblo(input.pickup.text);
      point = enElPueblo?.point ?? this.zones.puntoDeReferencia();
      pickupSource = enElPueblo?.source ?? 'sin_ubicar';
      pickupNivel = enElPueblo?.nivel ?? 'en_duda';
      if (enElPueblo) direccionResuelta = enElPueblo.direccion;
    }
    // Con la carrera en camino, la cuenta de preguntas de ese cliente vuelve a cero.
    if (input.preguntarSiNoSeUbica) void this.reiniciarPreguntas(input.customerPhone);

    if (!point) {
      // Solo si no hay ni una zona configurada: eso es un sistema sin montar.
      throw new AppError('MISSING_LOCATION', 'No hay zonas configuradas para despachar');
    }

    // La ubicación compartida es la única que llega sin comprobar: las de
    // Google y el catálogo ya vienen comprobadas, y la de «sin ubicar» es la
    // del pueblo.
    if (pickupSource === 'compartida') await this.exigirMunicipio(point);

    /*
     * Una ubicación compartida que cae en un lugar del catálogo lleva su
     * nombre delante: «Terminal de Transportes. Cra. 21 #24-18» se reconoce
     * de un vistazo, y es como la oficina y los clientes llaman ese sitio.
     */
    if (pickupSource === 'compartida') {
      const lugar = await this.catalogo.cercano(point);
      if (lugar && !normalizarParaBuscar(pickupText).includes(normalizarParaBuscar(lugar.name))) {
        pickupText = `${lugar.name}. ${pickupText}`;
        direccionResuelta = lugar.name;
      }
    }

    const trayecto = this.trayectos.medir(point, input.dropoff?.point);
    const pendingEvents: string[] = [];

    /*
     * Cuántos taxis van a este punto.
     *
     * «Necesito 5 taxis en la terminal» es UN pedido de cinco carreras, y se
     * crea de una vez: antes el agente tenía que llamar cinco veces a
     * `crear_carrera` y numerarlas bien, y en producción una vez llamó una
     * sola y el cliente quedó esperando cinco. Ahora las cinco salen en la
     * misma transacción —o ninguna—, cada una con su código, su despacho y
     * sus avisos, y numeradas desde `numeroEnPedido`.
     */
    const cantidad = input.cantidad;
    const numeros = Array.from({ length: cantidad }, (_, i) => input.numeroEnPedido + i);
    const notasDe = (numero: number) => {
      if (cantidad === 1) return input.notes;
      // La nota del grupo la pone la API: la del agente puede traer otra
      // cuenta («Taxi 1 de 5…») que aquí ya no vale.
      const propia = (input.notes ?? '').replace(/taxi\s+\d+\s+de\s+\d+[^.;\n]*[.;]?\s*/gi, '').trim();
      const grupo = `Taxi ${numero - input.numeroEnPedido + 1} de ${cantidad} en el mismo punto.`;
      return `${grupo}${propia ? ` ${propia}` : ''}`.slice(0, 280);
    };

    const line = await this.lineaRegistrada(input.line);

    const creadas = await this.alCrear(() => this.db
      .transaction(async (tx) => {
        const { id: customerId, nombre: nombreCliente } = await this.upsertCustomer(tx, input.customerPhone, input.customerName, input.consent);

        /*
         * Tope de taxis por teléfono.
         *
         * Se cuenta aquí dentro, con la fila del cliente ya bloqueada por
         * `upsertCustomer`, así que dos pedidos del mismo número a la vez se
         * ponen en fila en vez de contar los dos sobre el mismo estado y
         * pasar los dos. Antes el tope solo existía como una línea en el
         * prompt del agente, y una instrucción de texto no frena nada.
         *
         * Un pedido de varios que no cabe entero no se crea a medias: el
         * agente recibe cuántos caben y le pregunta al cliente.
         */
        // Las reservas se cuentan entre ellas: no ocupan al cliente hasta
        // que se lanzan, pero un teléfono tampoco reserva sin tope.
        const [activas] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(rides)
          .where(
            and(
              eq(rides.customerId, customerId),
              reserva ? eq(rides.status, 'SCHEDULED') : inArray(rides.status, OPEN_RIDE_STATUSES),
            ),
          );

        const cupo = Math.max(0, MAX_CARRERAS_ACTIVAS - (activas?.n ?? 0));
        if (cantidad > cupo) {
          throw new AppError(
            'MAX_ACTIVE_RIDES',
            reserva
              ? `Este teléfono ya tiene ${MAX_CARRERAS_ACTIVAS - cupo} taxis reservados: el tope es ${MAX_CARRERAS_ACTIVAS}`
              : cupo === 0
              ? `Este teléfono ya tiene ${MAX_CARRERAS_ACTIVAS} taxis activos`
              : `Este teléfono tiene cupo para ${cupo} taxi${cupo === 1 ? '' : 's'} más, no para ${cantidad}`,
            [{ path: 'cantidad', message: `cupo: ${cupo}` }],
          );
        }

        // Todos de una vez y antes de guardar nada: pide otra conexión, y con
        // la bitácora ya tomada las demás podrían estar todas esperándola.
        const codigos: string[] = [];
        for (let i = 0; i < cantidad; i++) codigos.push(await this.siguienteCodigo());

        const filas: (typeof rides.$inferSelect)[] = [];
        const bitacora: AuditEntryInput[] = [];
        for (const [i, numero] of numeros.entries()) {
          const rideId = uuidv7();
          // El móvil que escogió la oficina es para el primer taxi del pedido (27/12/2026).
          const movil = !reserva && numero === input.numeroEnPedido ? opciones.movil : undefined;

          const code = codigos[i]!;

          const [ride] = await tx
            .insert(rides)
            .values({
              id: rideId,
              code,
              status: reserva ? 'SCHEDULED' : 'PENDING',
              scheduledFor: reserva?.para,
              scheduledLeadMinutes: reserva?.anticipacionMin,
              version: 1,
              customerId,
              nombreCliente,
              pickupText,
              pickupReference: input.pickup.reference,
              pickupLat: point.lat,
              pickupLng: point.lng,
              pickupSource,
              pickupNivel,
              // Solo con ubicación compartida: un enlace que no llevó al punto
              // no tiene por qué abrirse en el teléfono del conductor.
              pickupLink: pickupSource === 'compartida' ? pickupLink : null,
              dropoffText: input.dropoff?.text,
              dropoffLat: input.dropoff?.point?.lat,
              dropoffLng: input.dropoff?.point?.lng,
              // Solo cuenta como dicho por el cliente si trae coordenadas: un
              // destino en palabras no sirve para medir nada.
              dropoffSource: input.dropoff?.point ? 'cliente' : undefined,
              zoneId: trayecto.originZoneId,
              // Sin ubicar, el punto es el del pueblo y no dice nada: decide lo escrito.
              ambito: pickupSource === 'sin_ubicar' ? ambitoDelTexto(pickupText) : this.zones.ambito(point),
              line,
              vehicleType: input.vehicleType,
              passengers: input.passengers,
              /*
               * Del 2 en adelante el pedido es de varios taxis a la vez, así que
               * la carrera se marca para que el índice
               * `one_active_ride_per_customer` no la rechace. El taxi 1 nunca
               * lleva la marca: por eso un cliente que repite el pedido sigue
               * chocando contra el índice y recibe «ya tiene taxi pedido».
               */
              // Una reserva siempre la lleva: se lanza sola, y a esa hora el
              // cliente puede tener otra carrera sin que eso la tumbe.
              allowsConcurrent: reserva ? true : numero > 1,
              pagoElectronico: medioPago !== 'efectivo',
              medioPago,
              servicio: input.servicio ?? null,
              // Solo las de la oficina: las de WhatsApp no las creó una persona.
              // Una integración que actúa como operador trae el id de su clave,
              // no el de un usuario.
              createdBy: actor.kind === 'operator' && actor.role !== 'integración' ? (actor.id ?? null) : null,
              clienteAppId: opciones.clienteAppId ?? null,
              etaMinutes: trayecto.etaMinutes,
              notes: notasDe(numero),
              despachoTurnos: movil ? vueltaNueva({ movil }) : undefined,
            })
            .returning();

          await tx.insert(rideStatusHistory).values({
            id: uuidv7(),
            rideId,
            fromStatus: null,
            toStatus: reserva ? 'SCHEDULED' : 'PENDING',
            actor: actor.kind,
            actorName: actor.name,
            actorId: actor.id,
            note: reserva ? `Reservada para ${horaDeSogamoso(reserva.para)}` : movil ? 'La oficina escogió el móvil' : undefined,
          });

          // De una reserva no sale nada hacia n8n hasta que se lance.
          if (!reserva) pendingEvents.push(
            await this.outbox.enqueue(tx, {
              type: 'ride.created',
              rideId,
              rideCode: code,
              rideVersion: 1,
              payload: {
                code,
                pickup: { ...input.pickup, text: pickupText, point },
                pickupSource,
                pickupNivel,
                pagoElectronico: medioPago !== 'efectivo',
                medioPago,
                servicio: input.servicio ?? null,
                // Para que el agente pueda confirmarle al cliente lo que se
                // entendio, sin tener que geocodificar el por su cuenta.
                direccionResuelta,
                dropoff: input.dropoff,
                zone: trayecto.originZoneName,
                ...(cantidad > 1 ? { pedido: { numero: numero - input.numeroEnPedido + 1, de: cantidad } } : {}),
              },
            }),
          );

          bitacora.push({
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role ?? actor.kind,
            action: reserva ? 'Reservó carrera' : 'Creó carrera',
            entity: 'rides',
            entityId: code,
            after: {
              code,
              status: reserva ? 'SCHEDULED' : 'PENDING',
              ...(reserva ? { para: reserva.para.toISOString(), anticipacionMin: reserva.anticipacionMin } : {}),
              ...(cantidad > 1 ? { pedido: `${numero - input.numeroEnPedido + 1} de ${cantidad}` } : {}),
            },
            ip: actor.ip,
          });

          filas.push(ride!);
        }
        // De último: la bitácora la espera toda la API hasta que esto se guarde.
        for (const entrada of bitacora) await this.audit.record(entrada, tx as unknown as Database);
        return filas;
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error, 'one_active_ride_per_customer')) {
          throw new AppError(
            'RIDE_ALREADY_ACTIVE',
            'Este teléfono ya tiene una carrera activa. El operador puede autorizar otra.',
          );
        }
        throw error;
      }));

    /*
     * Una línea por carrera con de dónde salió el punto. Es lo que permite
     * ver en los registros la diferencia entre tener la clave de Google o
     * no: sin ella, toda dirección escrita sale «sin_ubicar» con
     * `google: sin_clave`.
     */
    this.logger.log(
      {
        code: creadas.map((c) => c.code).join(', '),
        pickupSource,
        pickupNivel,
        ...(cantidad > 1 ? { cantidad } : {}),
        ...(motivoDeGoogle ? { google: motivoDeGoogle } : {}),
        ...(direccionResuelta ? { ubicadaComo: direccionResuelta } : {}),
      },
      reserva
        ? `Carrera reservada para ${horaDeSogamoso(reserva.para)}`
        : pickupSource === 'sin_ubicar'
        ? 'Carrera creada sin ubicar: se despacha desde el punto de partida'
        : `Carrera creada con la recogida ${ORIGEN_EN_PALABRAS[pickupSource]}`,
    );

    // Fuera de la transacción: antes del commit el trabajador no vería la fila.
    await this.outbox.notify(pendingEvents);
    // El registro de direcciones con problemas (11/12/2026): una vez por
    // pedido, aunque sean varios taxis, y sin que la carrera lo espere.
    void this.conProblemas.registrar({
      texto: input.pickup.text,
      barrio: this.barrioPara(input.pickup.text, input.pickup.reference, pickupSource === 'sin_ubicar' ? undefined : point),
      nivel: pickupNivel,
      punto: pickupSource === 'sin_ubicar' ? undefined : point,
      ubicadaComo: pickupNivel === 'aproximada' ? direccionResuelta : undefined,
      motivo: pickupSource === 'sin_ubicar' ? motivoDeGoogle : undefined,
      rideId: creadas[0]?.id,
      delCliente: soloDelCliente,
    });
    // El cliente compartió su ubicación y además escribió la dirección: si
    // esa dirección está en la lista, su punto queda de sugerencia.
    if (pickupSource === 'compartida') void this.conProblemas.sugerir(input.pickup.text, point, 'cliente');
    for (const ride of creadas) {
      this.realtime.rideChanged(ride);

      // La foto del lugar baja después, sin que nadie la espere. Con varios
      // taxis en el mismo punto, cada conductor ve la misma foto.
      if (input.pickupPhotoUrl) {
        this.fotos.enSegundoPlano(ride.id, input.pickupPhotoUrl, actor, (r) => this.realtime.rideChanged(r));
      }

      // Una reserva no se despacha ahora: la lanza la pasada de cada minuto.
      if (reserva) continue;

      // El despacho arranca en segundo plano; crear la carrera no debe esperar
      // a que se resuelva la primera oleada (objetivo: oferta visible < 3 s).
      void this.dispatch.buscarTaxi(ride.id).catch((error: unknown) => {
        this.logger.error({ err: error, rideId: ride.id }, 'No se pudo lanzar la oleada 1');
      });
    }

    /*
     * Un taxi: la carrera, como siempre. Varios: la primera, para que quien
     * lea `id` y `code` siga funcionando, más `rides` con todas en orden.
     */
    const [primera] = creadas;
    return cantidad === 1 ? primera! : { ...primera!, cantidad, rides: creadas };
  }

  private async upsertCustomer(
    tx: Tx,
    phone: string,
    name?: string,
    consent?: { version: string; channel: string },
  ): Promise<{ id: string; nombre: string | null }> {
    /*
     * Primero se asegura que la fila exista, y después se bloquea.
     *
     * Un cliente nuevo que pide varios taxis en un mensaje llega con varias
     * peticiones a la vez (el agente llama a `crear_carrera` en paralelo).
     * Antes se buscaba y, si no estaba, se insertaba: todas lo buscaban a la
     * vez, ninguna lo encontraba, todas insertaban y solo una ganaba; las
     * demás reventaban con `customers_phone_key` y un 500, y de cinco taxis
     * se creaban dos o tres. Con `on conflict do nothing` la segunda espera a
     * que la primera confirme y no hace nada; el `select` que sigue ya la ve.
     *
     * `for update` bloquea la fila del cliente hasta el final de la
     * transacción, y es lo que hace exacta la cuenta del tope: sin él, dos
     * pedidos simultáneos del mismo número cuentan los dos sobre el mismo
     * estado y los dos se creen con cupo.
     */
    await tx
      .insert(customers)
      .values({ id: uuidv7(), phone, name })
      .onConflictDoNothing({ target: customers.phone });

    const [cliente] = await tx
      .select({ id: customers.id, name: customers.name, consentVersion: customers.consentVersion })
      .from(customers)
      .where(eq(customers.phone, phone))
      .for('update')
      .limit(1);

    if (!cliente) throw new Error('No se pudo registrar el cliente');
    /*
     * La autorización (Ley 1581, art. 9): la primera vez, o cuando la empresa
     * publica una versión nueva de la política. La hora es la del servidor:
     * es la prueba, no la puede poner quien llama.
     */
    const cambios: Partial<typeof customers.$inferInsert> = {};
    if (name && cliente.name !== name) cambios.name = name;
    if (consent && cliente.consentVersion !== consent.version) {
      cambios.consentVersion = consent.version;
      cambios.consentChannel = consent.channel;
      cambios.consentAt = new Date();
    }
    if (Object.keys(cambios).length > 0) {
      await tx.update(customers).set(cambios).where(eq(customers.id, cliente.id));
    }
    return { id: cliente.id, nombre: name || cliente.name };
  }

  /* ---------------------------------------------------------- transición */

  /**
   * Único camino para cambiar el estado de una carrera.
   *
   * Comprueba la transición contra la tabla del dominio, escribe historial y
   * auditoría, publica el evento y avisa por socket. Devuelve la carrera ya
   * actualizada.
   */
  /**
   * Lo que se guarda al finalizar: destino y distancia.
   *
   * Casi nadie dice a donde va por WhatsApp; lo dice ya montado en el carro.
   * Por eso el destino se da por conocido cuando el taxi para: la posicion
   * del conductor al marcar finalizada es el destino. Si el cliente si lo
   * habia dicho, ese manda y la posicion del conductor no lo pisa.
   *
   * Nada de esto puede impedir cerrar una carrera. Sin GPS, con una lectura
   * absurda o con las zonas cambiadas, el conductor cierra igual y la
   * carrera queda sin distancia: un informe incompleto es mucho menos malo
   * que un taxista atrapado en una pantalla con el cliente ya bajandose.
   */
  async cierreDeCarrera(
    ride: typeof rides.$inferSelect,
    at: Point | undefined,
  ): Promise<{ patch: Partial<typeof rides.$inferInsert>; note?: string }> {
    const loDijoElCliente = ride.dropoffLat != null && ride.dropoffLng != null;
    const destino = loDijoElCliente
      ? { lat: ride.dropoffLat!, lng: ride.dropoffLng! }
      : at;

    if (!destino || ride.pickupLat == null || ride.pickupLng == null) {
      return {
        patch: {},
        note: loDijoElCliente ? undefined : 'Finalizó sin ubicación: queda sin distancia',
      };
    }

    /*
     * Si la recogida nunca se ubico, su punto es el centro del pueblo, no
     * donde estaba el cliente. Medir desde ahi daria una distancia falsa, y
     * una distancia falsa en un informe es peor que una casilla vacia.
     */
    if (ride.pickupSource === 'sin_ubicar') {
      return { patch: {}, note: 'Sin distancia: la recogida nunca se ubicó en el mapa' };
    }

    const origen = { lat: ride.pickupLat, lng: ride.pickupLng };

    /*
     * Guarda contra lecturas basura. Un GPS que devuelve (0, 0) pone el
     * destino en el golfo de Guinea: serian miles de kilometros, y ese numero
     * acabaria en un informe como si fuera cierto.
     */
    const enLineaRecta = haversineKm(origen, destino);
    if (enLineaRecta > RidesService.DISTANCIA_MAXIMA_KM) {
      return {
        patch: {},
        note: `Ubicación descartada: ${Math.round(enLineaRecta)} km del origen`,
      };
    }

    let trayecto;
    try {
      trayecto = this.trayectos.medir(origen, destino);
    } catch (error) {
      // La zona de origen ya no existe o cambió: se cierra igual.
      this.logger.warn({ rideId: ride.id, error }, 'No se pudo medir la carrera al finalizar');
      return { patch: {}, note: 'No se pudo calcular la distancia al finalizar' };
    }

    const patch: Partial<typeof rides.$inferInsert> = { distanceKm: trayecto.distanceKm };

    if (loDijoElCliente) return { patch };

    patch.dropoffLat = destino.lat;
    patch.dropoffLng = destino.lng;
    patch.dropoffSource = 'conductor';
    patch.dropoffText = ride.dropoffText ?? 'Donde terminó la carrera';

    return { patch, note: 'Destino tomado de donde finalizó el conductor' };
  }

  async transition(
    rideId: string,
    to: RideStatus,
    actor: Actor,
    options: TransitionOptions = {},
  ) {
    const eventIds: string[] = [];

    const updated = await this.db.transaction(async (tx) => {
      // `for update` serializa dos cambios simultáneos sobre la misma carrera:
      // el segundo espera y vuelve a leer el estado ya cambiado.
      const [current] = await tx
        .select()
        .from(rides)
        .where(eq(rides.id, rideId))
        .for('update')
        .limit(1);

      if (!current) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);

      if (options.soloDesde !== undefined && current.status !== options.soloDesde) {
        throw new AppError('INVALID_TRANSITION', 'La carrera cambió mientras tanto. Vuelva a abrir la ficha para ver cómo está.');
      }
      if (options.soloConConductor !== undefined && current.driverId !== options.soloConConductor) {
        throw new AppError(
          'INVALID_TRANSITION',
          actor.kind === 'driver'
            ? 'Esta carrera ya no es tuya. Revisa la pantalla o llama a la oficina.'
            : 'La carrera cambió de taxi mientras tanto. Vuelva a abrir la ficha para ver cómo está.',
        );
      }
      options.alBloquear?.(current.status);

      if (!canTransition(current.status, to, actor.kind)) {
        throw new AppError(
          'INVALID_TRANSITION',
          // Al conductor le sale en la pantalla: con sus palabras, no con las del programa.
          actor.kind === 'driver'
            ? 'Esta carrera ya cambió y ese paso no se puede dar. Revisa la pantalla o llama a la oficina.'
            : actor.kind === 'operator'
              ? 'La carrera ya cambió y ese paso no se puede dar. Vuelva a abrir la ficha para ver cómo está.'
              : actor.kind === 'customer'
                ? 'El viaje ya cambió y no se puede cancelar.'
                : `${actor.kind} no puede pasar de ${current.status} a ${to}`,
        );
      }

      const version = current.version + 1;
      const [next] = await tx
        .update(rides)
        .set({ ...options.patch, status: to, version, updatedAt: new Date() })
        .where(eq(rides.id, rideId))
        .returning();

      await tx.insert(rideStatusHistory).values({
        id: uuidv7(),
        rideId,
        fromStatus: current.status,
        toStatus: to,
        actor: actor.kind,
        actorName: actor.name,
        actorId: actor.id,
        lat: options.at?.lat,
        lng: options.at?.lng,
        note: options.note,
      });

      if (options.event) {
        eventIds.push(
          await this.outbox.enqueue(tx, {
            type: options.event.type,
            rideId,
            rideCode: current.code,
            rideVersion: version,
            payload: { code: current.code, status: to, ...options.event.payload },
          }),
        );
      }

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: `Cambió estado a ${to}`,
          entity: 'rides',
          entityId: current.code,
          before: { status: current.status, version: current.version },
          after: { status: to, version },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );

      return next;
    });

    await this.outbox.notify(eventIds);
    options.antesDeAvisar?.(updated);
    this.realtime.rideChanged(updated);
    // Turnos (etapa 2): con el cliente ya a bordo, el puesto que se le guardaba en la cola no hace falta.
    if (to === 'IN_PROGRESS' && updated.driverId) void this.dispatch.puestoTrasRecoger(updated.driverId, rideId);
    return updated;
  }

  /* ------------------------------------------------------------- reservas */

  /**
   * Lanza una reserva: pasa a `PENDING` y empieza a buscar taxi, igual que
   * una carrera recién pedida. La llama la pasada de cada minuto cuando llega
   * la hora, y la oficina con «Buscar taxi ya».
   *
   * `created_at` pasa a ser este momento y la hora en que se reservó queda
   * en `reservada_en`: así la espera, los vencimientos y los reportes la
   * cuentan desde ahora, que es cuando de verdad empezó a pedirse.
   */
  async lanzarReserva(rideId: string, actor: Actor) {
    const ride = await this.byId(rideId);
    if (ride.status !== 'SCHEDULED') {
      throw new AppError('INVALID_TRANSITION', 'Esta reserva ya se lanzó o se canceló');
    }
    const ahora = new Date();
    const lanzar = (sola: boolean) =>
      this.transition(rideId, 'PENDING', actor, {
        note:
          actor.kind === 'system'
            ? `Reserva para ${horaDeSogamoso(ride.scheduledFor ?? ahora)}: llegó la hora de buscar el taxi`
            : `Reserva para ${horaDeSogamoso(ride.scheduledFor ?? ahora)}: la oficina la lanzó antes de la hora`,
        patch: { createdAt: ahora, reservadaEn: ride.createdAt, allowsConcurrent: !sola },
        event: {
          type: 'ride.created',
          payload: {
            pickup: {
              text: ride.pickupText,
              reference: ride.pickupReference ?? undefined,
              point: { lat: ride.pickupLat!, lng: ride.pickupLng! },
            },
            pickupSource: ride.pickupSource,
            pickupNivel: ride.pickupNivel,
            pagoElectronico: ride.pagoElectronico,
            medioPago: ride.medioPago,
            servicio: ride.servicio,
            reservadaPara: ride.scheduledFor?.toISOString(),
          },
        },
      });

    /*
     * Si a esta hora el cliente no tiene otra carrera, esta queda como su
     * carrera corriente: un pedido repetido por WhatsApp choca con ella
     * («ya tiene taxi pedido»), como con cualquier otra. Si tiene otra, se
     * lanza al lado, que para eso es una reserva.
     */
    const [otras] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(rides)
      .where(
        and(
          eq(rides.customerId, ride.customerId),
          inArray(rides.status, OPEN_RIDE_STATUSES),
          eq(rides.allowsConcurrent, false),
        ),
      );
    let lanzada: Awaited<ReturnType<typeof lanzar>>;
    try {
      lanzada = await lanzar((otras?.n ?? 0) === 0);
    } catch (error) {
      // Pidió otra en ese instante: se lanza al lado.
      if (!isUniqueViolation(error, 'one_active_ride_per_customer')) throw error;
      lanzada = await lanzar(false);
    }

    void this.dispatch.buscarTaxi(rideId).catch((error: unknown) => {
      this.logger.error({ err: error, rideId }, 'No se pudo lanzar la oleada 1 de una reserva');
    });
    return lanzada;
  }

  /**
   * Las reservas a las que ya les llegó la hora, para la pasada de cada
   * minuto. Mira la base y no un temporizador: si la API se reinicia, la
   * siguiente pasada las encuentra igual. Una a la que se le pasó la hora
   * por más de la tolerancia NO se lanza sola —un taxi que llega una hora
   * tarde no le sirve a nadie—: queda en Reservas, marcada, para la oficina.
   */
  async lanzarReservasDeAhora(actor: Actor): Promise<number> {
    /*
     * Toda reserva a la que le llegó la hora se lanza, aunque vaya tarde
     * (decisión del 03/12/2026). Antes, pasados RESERVA_TOLERANCIA_MIN de su
     * hora (la API estuvo caída), se quedaba quieta esperando a la oficina sin
     * avisar a nadie; ahora sale a buscar taxi en el primer barrido y queda
     * en el registro que salió tarde.
     */
    const listas = await this.db
      .select({ id: rides.id, code: rides.code, para: rides.scheduledFor })
      .from(rides)
      .where(
        and(
          eq(rides.status, 'SCHEDULED'),
          sql`${rides.scheduledFor} - make_interval(mins => coalesce(${rides.scheduledLeadMinutes}, 0)) <= now()`,
        ),
      )
      .orderBy(rides.scheduledFor)
      .limit(50);

    let lanzadas = 0;
    for (const { id, code, para } of listas) {
      try {
        await this.lanzarReserva(id, actor);
        lanzadas += 1;
        const tarde = para ? Math.round((Date.now() - para.getTime()) / 60_000) : 0;
        if (tarde > RESERVA_TOLERANCIA_MIN) {
          this.logger.warn({ code, minutosTarde: tarde }, 'Reserva lanzada con retraso');
          this.realtime.alertOffice({
            kind: 'reserva_tarde',
            rideId: id,
            code,
            message: `Reserva ${code} lanzada con ${tarde} min de retraso: el sistema estuvo sin servicio a esa hora. Ya está buscando taxi; conviene llamar al cliente.`,
          });
        }
      } catch (error) {
        this.logger.warn({ err: error, code }, 'No se pudo lanzar una reserva');
      }
    }
    if (lanzadas) this.logger.log({ lanzadas }, 'Reservas lanzadas');
    return lanzadas;
  }

  /** Cambia la hora (o la anticipación) de una reserva que no se ha lanzado. */
  async cambiarReserva(rideId: string, reserva: Reserva, actor: Actor) {
    validarReserva(reserva);
    const updated = await this.db.transaction(async (tx) => {
      const [ride] = await tx.select().from(rides).where(eq(rides.id, rideId)).for('update').limit(1);
      if (!ride) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);
      if (ride.status !== 'SCHEDULED') {
        throw new AppError('INVALID_TRANSITION', 'Esta reserva ya se lanzó o se canceló: la hora no se puede cambiar');
      }
      const [next] = await tx
        .update(rides)
        .set({
          scheduledFor: reserva.para,
          scheduledLeadMinutes: reserva.anticipacionMin,
          version: ride.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(rides.id, rideId))
        .returning();
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: 'Cambió la hora de una reserva',
          entity: 'rides',
          entityId: ride.code,
          before: { para: ride.scheduledFor?.toISOString(), anticipacionMin: ride.scheduledLeadMinutes },
          after: { para: reserva.para.toISOString(), anticipacionMin: reserva.anticipacionMin },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
      return next!;
    });
    this.realtime.rideChanged(updated);
    return updated;
  }

  /* ------------------------------------------------------------ consultas */

  async byId(rideId: string) {
    const [ride] = await this.db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
    if (!ride) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);
    return ride;
  }

  /**
   * Carrera con el cliente incorporado.
   *
   * El panel necesita el nombre en cada fila; sin el join tendría que pedir
   * el cliente de cada carrera por separado, que con doscientas filas son
   * doscientas peticiones.
   */
  private withCustomer(opciones: { rondasDelIntento?: boolean } = {}) {
    return this.db
      .select({
        ride: opciones.rondasDelIntento ? CARRERA_CON_RONDAS_DEL_INTENTO : rides,
        // El de esta carrera; en las que no dijeron ninguno, el del cliente (01/01/2027).
        customerName: sql<string | null>`coalesce(${rides.nombreCliente}, ${customers.name})`,
        customerPhone: customers.phone,
        customerEsPrueba: customers.esPrueba,
        /*
         * Para el listado de Carreras (29/11/2026): quién la registró en la
         * oficina y qué taxi la llevó. El conductor y el carro van con la
         * carrera y no se sacan de la flota en vivo, porque una carrera de
         * ayer la pudo llevar alguien que hoy no está en turno.
         */
        createdByName: users.name,
        driverName: drivers.name,
        driverCode: drivers.code,
        vehiclePlate: vehicles.plate,
        vehicleInternalNumber: vehicles.internalNumber,
      })
      .from(rides)
      .innerJoin(customers, eq(customers.id, rides.customerId))
      .leftJoin(users, eq(users.id, rides.createdBy))
      .leftJoin(drivers, eq(drivers.id, rides.driverId))
      .leftJoin(vehicles, eq(vehicles.id, rides.vehicleId));
  }

  private static flatten(row: {
    ride: typeof rides.$inferSelect;
    customerName: string | null;
    customerPhone: string;
    customerEsPrueba: boolean;
    createdByName?: string | null;
    driverName?: string | null;
    driverCode?: string | null;
    vehiclePlate?: string | null;
    vehicleInternalNumber?: string | null;
  }) {
    // `customerName` ya lo trae: no va dos veces.
    const { nombreCliente: _nombre, ...ride } = row.ride;
    return {
      ...ride,
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      customerEsPrueba: row.customerEsPrueba,
      createdByName: row.createdByName ?? null,
      driverName: row.driverName ?? null,
      driverCode: row.driverCode ?? null,
      vehiclePlate: row.vehiclePlate ?? null,
      vehicleInternalNumber: row.vehicleInternalNumber ?? null,
    };
  }

  /**
   * Marca un teléfono como del equipo de pruebas. Vale para todas sus
   * carreras, también las de antes: Reportes las saca al contar.
   */
  async marcarClienteDePrueba(customerId: string, esPrueba: boolean, actor: Actor) {
    const [antes] = await this.db
      .select({ phone: customers.phone, esPrueba: customers.esPrueba })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!antes) throw new AppError('NOT_FOUND', 'Ese cliente no existe');
    if (antes.esPrueba === esPrueba) return { esPrueba };

    await this.db.transaction(async (tx) => {
      await tx.update(customers).set({ esPrueba }).where(eq(customers.id, customerId));
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: esPrueba ? 'Marcó un teléfono como de prueba' : 'Quitó la marca de prueba a un teléfono',
          entity: 'customers',
          // Sin el número completo (16/12/2026): la bitácora no se puede borrar.
          entityId: customerId,
          before: { esPrueba: antes.esPrueba },
          after: { esPrueba, telefono: enmascarar(antes.phone) },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
    return { esPrueba };
  }

  async detail(rideId: string) {
    const [row] = await this.withCustomer().where(eq(rides.id, rideId)).limit(1);
    if (!row) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);

    const [history, offers] = await Promise.all([
      this.db
        .select()
        .from(rideStatusHistory)
        .where(eq(rideStatusHistory.rideId, rideId))
        .orderBy(rideStatusHistory.at),
      this.db
        .select({
          driverId: rideOffers.driverId,
          driverName: drivers.name,
          wave: rideOffers.wave,
          intento: rideOffers.intento,
          sentAt: rideOffers.sentAt,
          expiresAt: rideOffers.expiresAt,
          etaMinutes: rideOffers.etaMinutes,
          distanceKm: rideOffers.distanceKm,
          response: rideOffers.response,
          aviso: rideOffers.aviso,
          recibidaAt: rideOffers.recibidaAt,
        })
        .from(rideOffers)
        .innerJoin(drivers, eq(drivers.id, rideOffers.driverId))
        .where(eq(rideOffers.rideId, rideId))
        .orderBy(rideOffers.sentAt),
    ]);

    /*
     * Quién la lleva, con lo que el cliente necesita para reconocer el taxi:
     * nombre, código interno y placa. El flujo de avisos de n8n lo lee de
     * aquí; antes tenía que buscarlo entre las ofertas, y la placa no estaba.
     */
    const [driver] = row.ride.driverId
      ? await this.db
          .select({
            id: drivers.id,
            code: drivers.code,
            name: drivers.name,
            plate: vehicles.plate,
            movil: vehicles.internalNumber,
          })
          .from(drivers)
          .leftJoin(vehicles, eq(vehicles.id, sql`${row.ride.vehicleId}::uuid`))
          .where(eq(drivers.id, row.ride.driverId))
          .limit(1)
      : [];

    return { ...RidesService.flatten(row), driver: driver ?? null, history, offers };
  }

  /* ------------------------------------------- ayudas de «Nueva carrera» */

  /**
   * Dónde queda una dirección con nomenclatura, para pintarla en el mapa
   * mientras la operadora todavía la escribe (27/11/2026). Es la misma
   * consulta que hará la creación, y queda en la caché: no se le paga dos
   * veces a Google. Los lugares del catálogo no pasan por aquí —el panel ya
   * los tiene, y `reconocer()` les cuenta un uso que aún no ocurrió—.
   *
   * Aquí NO se consultan las esquinas de la cuadra (02/12/2026): el panel
   * pregunta cada vez que la operadora deja de escribir 0,7 s, y cada
   * dirección a medio escribir que Google no conozca costaría hasta cuatro
   * consultas más. Al crear la carrera sí se intentan.
   */
  async ubicarParaLaOficina(texto: string): Promise<{ point: Point; direccion: string; aproximado?: boolean } | null> {
    /*
     * Un sitio por su nombre («Altos del Zohar casa 4»), de la lista de sitios
     * comprobados (15/12/2026). La creación ya los ubicaba, pero la pantalla
     * decía «Sin ubicar». Está en memoria: ni base de datos ni Google.
     */
    const elSitio = () => {
      const sitio = puebloNombrado(texto) ? null : this.sitios.buscar(texto);
      return sitio && !sitio.palabra ? { point: sitio.point, direccion: `${texto} (por el sitio «${sitio.nombre}»)` } : null;
    };
    if (!tieneNomenclatura(texto)) return elSitio();
    // Lo aprendido de los conductores también, sin cliente: solo con nomenclatura.
    // Lo guardado por la oficina primero, como al crear la carrera (11/12/2026).
    // Las dos se preguntan a la vez (14/12/2026); manda la de la oficina.
    const [fijada, aprendida] = await Promise.all([this.fijadas.buscar(texto), this.aprendidas.buscar(texto, null)]);
    if (fijada) return { point: fijada.point, direccion: `${texto} (guardada por la oficina)` };
    if (aprendida) return { point: aprendida.point, direccion: `${texto} (donde se ha recogido ${aprendida.veces} veces)` };
    /*
     * El mismo orden que al crear la carrera (07/12/2026): si el texto nombra
     * un sitio del catálogo («Calle 49 # 12A-79, conjunto La Turquesa») y
     * Google no da la puerta exacta, manda el sitio. Antes la vista previa no
     * miraba el catálogo y decía «sin ubicar» una dirección que al crear sí
     * quedaba ubicada. El uso del lugar no se cuenta: todavía no hay carrera.
     */
    const { hallazgo } = await ubicarRecogida(texto, null, {
      google: (t) => this.geocoding.resolverConMotivo(t, { esquinas: false }),
      lugar: (t) => this.catalogo.buscar(t),
      contarUso: async () => {},
    });
    if (!hallazgo) return elSitio();
    const aproximado = hallazgo.nivel === 'aproximada' || hallazgo.nivel === 'en_duda';
    return { point: hallazgo.point, direccion: hallazgo.direccion, ...(aproximado ? { aproximado } : {}) };
  }

  /**
   * La dirección del punto que la operadora marcó en el mapa (30/11/2026),
   * para llenar el campo cuando está vacío. `fuera` si el punto cae en otro
   * municipio: la carrera no se podría crear ahí.
   */
  async direccionParaLaOficina(point: Point): Promise<{ direccion: string | null; fuera: string | null; seguro: boolean }> {
    // A la vez (14/12/2026): no depende una de la otra.
    const [{ direccion, municipio }, cobertura] = await Promise.all([this.geocoding.direccionDe(point), this.geocoding.cobertura(point)]);
    return {
      direccion: cobertura.dentro ? direccion : null,
      fuera: cobertura.dentro ? null : (cobertura.municipio ?? municipio ?? 'otro municipio'),
      // Sin respuesta de Google decide la cercanía: es una suposición (24/12/2026).
      seguro: cobertura.como !== 'cerca' || municipio !== null,
    };
  }

  /**
   * El cliente que llama, por su celular: el nombre con el que quedó y sus
   * últimas recogidas, para no volver a digitar lo que ya se sabe. Solo lo
   * que la oficina ya ve en «Carreras»; de un titular suprimido, nada.
   */
  async clienteParaLaOficina(telefono: string): Promise<{
    nombre: string | null;
    /** La nota de la oficina sobre este cliente; nulo si no tiene. */
    nota: NotaDelCliente | null;
    /** A nombre de quiénes ha pedido, del más reciente al más viejo (01/01/2027). */
    nombres: NombreUsado[];
    recogidas: RecogidaUsada[];
    /** Cuántas carreras ha pedido y cuántas se cancelaron: una línea para la operadora. */
    carreras: number;
    canceladas: number;
    /**
     * Las que tiene en curso ahora (29/11/2026): con ellas la operadora
     * responde «¿dónde está mi taxi?» sin salir de «Nueva carrera», y no le
     * crea otra por error.
     */
    activas: {
      id: string;
      code: string;
      status: RideStatus;
      recogida: string;
      driverId: string | null;
      etaMinutes: number | null;
      creada: string;
    }[];
    /** Las reservas que tiene esperando su hora (02/12/2026). */
    reservas: { id: string; code: string; recogida: string; para: string }[];
  } | null> {
    const [cliente] = await this.db
      .select({
        id: customers.id,
        name: customers.name,
        nota: customers.notaOperadora,
        notaPor: customers.notaPor,
        notaEn: customers.notaEn,
      })
      .from(customers)
      .where(and(eq(customers.phone, telefono), isNull(customers.suprimidoAt)))
      .limit(1);
    if (!cliente) return null;

    /*
     * Las cuatro consultas van a la vez (14/12/2026): no dependen una de otra,
     * y en fila hacían esperar a la operadora la suma de las cuatro.
     */
    const [ultimas, [cuenta], activas, reservas] = await Promise.all([
      this.db
      .select({
        nombre: rides.nombreCliente,
        creada: rides.createdAt,
        texto: rides.pickupText,
        referencia: rides.pickupReference,
        lat: rides.pickupLat,
        lng: rides.pickupLng,
        origen: rides.pickupSource,
      })
      .from(rides)
      .where(eq(rides.customerId, cliente.id))
      .orderBy(desc(rides.createdAt))
      .limit(CARRERAS_PARA_RECORDAR),
      this.db
        .select({
          carreras: sql<number>`count(*)::int`,
          canceladas: sql<number>`count(*) filter (where ${rides.status} = 'CANCELLED')::int`,
        })
        .from(rides)
        .where(eq(rides.customerId, cliente.id)),
      this.db
        .select({
          id: rides.id,
          code: rides.code,
          status: rides.status,
          recogida: rides.pickupText,
          driverId: rides.driverId,
          etaMinutes: rides.etaMinutes,
          creada: rides.createdAt,
        })
        .from(rides)
        .where(and(eq(rides.customerId, cliente.id), inArray(rides.status, [...OPEN_RIDE_STATUSES])))
        .orderBy(desc(rides.createdAt))
        .limit(MAX_CARRERAS_ACTIVAS),
      this.db
        .select({ id: rides.id, code: rides.code, recogida: rides.pickupText, para: rides.scheduledFor })
        .from(rides)
        .where(and(eq(rides.customerId, cliente.id), eq(rides.status, 'SCHEDULED')))
        .orderBy(rides.scheduledFor)
        .limit(MAX_CARRERAS_ACTIVAS),
    ]);

    const nombres = nombresUsados(ultimas, cliente.name);

    return {
      nombre: cliente.name,
      nombres,
      nota: notaDe(cliente),
      reservas: reservas.map((r) => ({ ...r, para: (r.para ?? new Date()).toISOString() })),
      recogidas: recogidasUsadas(ultimas),
      carreras: cuenta?.carreras ?? 0,
      canceladas: cuenta?.canceladas ?? 0,
      activas: activas.map((a) => ({ ...a, creada: a.creada.toISOString() })),
    };
  }

  /**
   * Guarda la nota de la oficina sobre un cliente (02/12/2026), por su
   * celular. Si el cliente todavía no existe —la operadora la escribe antes
   * de crearle la primera carrera— se crea la fila: la carrera que venga
   * después la encuentra. Vacía, la nota se borra.
   *
   * En la bitácora queda quién la cambió y cuánto medía, no el texto: es un
   * dato del cliente, y la bitácora no se puede borrar cuando él lo pida.
   */
  async guardarNotaDelCliente(telefono: string, texto: string, actor: Actor): Promise<{ nota: NotaDelCliente | null }> {
    const nota = texto.trim() || null;
    return this.db.transaction(async (tx) => {
      await tx.insert(customers).values({ id: uuidv7(), phone: telefono }).onConflictDoNothing({ target: customers.phone });
      const [cliente] = await tx
        .select({ id: customers.id, nota: customers.notaOperadora, notaPor: customers.notaPor, notaEn: customers.notaEn })
        .from(customers)
        .where(and(eq(customers.phone, telefono), isNull(customers.suprimidoAt)))
        .for('update')
        .limit(1);
      if (!cliente) throw new AppError('NOT_FOUND', 'Ese cliente no existe');
      if ((cliente.nota ?? null) === nota) return { nota: notaDe(cliente) };

      const cambios = { notaOperadora: nota, notaPor: nota ? actor.name : null, notaEn: nota ? new Date() : null };
      await tx.update(customers).set(cambios).where(eq(customers.id, cliente.id));
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: nota ? 'Cambió la nota de un cliente' : 'Borró la nota de un cliente',
          entity: 'customers',
          entityId: cliente.id,
          before: { caracteres: cliente.nota?.length ?? 0 },
          after: { caracteres: nota?.length ?? 0 },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
      return { nota: notaDe({ nota: cambios.notaOperadora, notaPor: cambios.notaPor, notaEn: cambios.notaEn }) };
    });
  }

  /**
   * La nota del cliente de una carrera, para la ficha del panel. Va aparte
   * de `detail` a propósito: `detail` también lo responde la API pública, y
   * la nota no puede salir de la oficina.
   */
  async notaDelClienteDeLaCarrera(rideId: string): Promise<NotaDelCliente | null> {
    const [fila] = await this.db
      .select({ nota: customers.notaOperadora, notaPor: customers.notaPor, notaEn: customers.notaEn })
      .from(rides)
      .innerJoin(customers, eq(customers.id, rides.customerId))
      .where(eq(rides.id, rideId))
      .limit(1);
    return fila ? notaDe(fila) : null;
  }

  /**
   * El listado del panel. Sin fechas trae las más recientes, como siempre;
   * con `desde` y `hasta` (días de Sogamoso, los dos incluidos) trae las de
   * ese periodo, y `q` busca en lo que la operadora tiene a la mano: código,
   * cliente, celular, dirección, móvil, placa o conductor.
   */
  async list(status?: RideStatus[], limit = 100, filtros: { desde?: string; hasta?: string; q?: string; creadaPor?: string; sinPruebas?: boolean } = {}) {
    const condiciones: SQL[] = [];
    if (filtros.creadaPor) condiciones.push(eq(rides.createdBy, filtros.creadaPor));
    // Igual que «No incluir pruebas» de Operadoras (15/12/2026), para que las cuentas coincidan.
    if (filtros.sinPruebas) condiciones.push(sql`not ${customers.esPrueba} and not coalesce(${drivers.esPrueba}, false)`);
    if (status?.length) condiciones.push(inArray(rides.status, status));
    if (filtros.desde) {
      condiciones.push(gte(rides.createdAt, sql`(${filtros.desde}::date)::timestamp at time zone 'America/Bogota'`));
    }
    if (filtros.hasta) {
      condiciones.push(lt(rides.createdAt, sql`(${filtros.hasta}::date + 1)::timestamp at time zone 'America/Bogota'`));
    }
    const q = filtros.q?.trim();
    if (q) {
      // `%` y `_` escritos por la operadora se buscan tal cual.
      const patron = patronDeBusqueda(q);
      const soloDigitos = q.replace(/\D/g, '');
      const busqueda = or(
        ilike(rides.code, patron),
        contiene(sql`coalesce(${rides.nombreCliente}, ${customers.name})`, patron),
        contiene(rides.pickupText, patron),
        contiene(drivers.name, patron),
        ilike(vehicles.plate, patron),
        ilike(vehicles.internalNumber, patron),
        soloDigitos.length >= 4 ? ilike(customers.phone, `%${soloDigitos}%`) : undefined,
      );
      if (busqueda) condiciones.push(busqueda);
    }
    // Sin el registro entero de rondas (03/12/2026): ver `CARRERA_CON_RONDAS_DEL_INTENTO`.
    const query = this.withCustomer({ rondasDelIntento: true }).orderBy(desc(rides.createdAt)).limit(limit);
    const rows = await (condiciones.length ? query.where(and(...condiciones)) : query);
    return rows.map(RidesService.flatten);
  }

  /**
   * Estado del conductor al abrir o recargar la PWA.
   *
   * Sin esto, un conductor que recarga en mitad de una carrera vería la
   * pantalla de espera: el socket solo trae lo que pasa de ahora en adelante,
   * no lo que ya estaba pasando.
   */
  async driverSession(driverId: string) {
    // Con la carrera ya aceptada, el conductor sí ve el teléfono del cliente:
    // lo necesita para avisar que llegó. Antes de aceptar, no (§8.1).
    const [active] = await this.withCustomer()
      .where(
        and(
          eq(rides.driverId, driverId),
          inArray(rides.status, ['ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS']),
        ),
      )
      .limit(1);

    if (active) {
      // Quién de la oficina la registró no es asunto del conductor.
      const {
        createdByName: _oficina,
        createdBy: _quien,
        customerId: _cliente,
        clienteAppId: _cuenta,
        customerEsPrueba: _prueba,
        line: _linea,
        waveLog: _rondas,
        despachoTurnos: _busqueda,
        ...carrera
      } = RidesService.flatten(active);
      return { activeRide: { ...carrera, cambioDeDireccion: await this.ultimoCambioParaElConductor(carrera.id, carrera.assignedAt) }, pendingOffer: null };
    }

    // Una oferta viva que el conductor no vio porque estaba sin cobertura.
    // La oferta NO lleva cliente: el conductor decide con la dirección, la
    // distancia y la tarifa, no con quién es.
    const [offer] = await this.db
      .select({
        offerId: rideOffers.id,
        rideId: rideOffers.rideId,
        wave: rideOffers.wave,
        deTurno: rideOffers.deTurno,
        distanceKm: rideOffers.distanceKm,
        etaMinutes: rideOffers.etaMinutes,
        expiresAt: rideOffers.expiresAt,
        ride: LO_QUE_VE_EN_LA_OFERTA,
      })
      .from(rideOffers)
      .innerJoin(rides, eq(rides.id, rideOffers.rideId))
      .where(
        and(
          eq(rideOffers.driverId, driverId),
          eq(rideOffers.response, 'pending'),
          isNull(rideOffers.revokedAt),
          gt(rideOffers.expiresAt, new Date()),
          eq(rides.status, 'NOTIFIED'),
        ),
      )
      .orderBy(desc(rideOffers.sentAt))
      .limit(1);

    /*
     * La aplicación la recibe aquí, en la respuesta (30/11/2026): es una
     * entrega tan cierta como la del socket, y antes no quedaba anotada. El
     * conductor que volvía de un túnel veía la oferta y el panel seguía
     * diciendo «sin confirmar». Solo la primera vez.
     */
    if (offer) {
      await this.db
        .update(rideOffers)
        .set({ recibidaAt: new Date() })
        .where(and(eq(rideOffers.id, offer.offerId), isNull(rideOffers.recibidaAt)))
        .catch(() => undefined);
    }

    return { activeRide: null, pendingOffer: offer ? { ...offer, restanMs: restan(offer.expiresAt) } : null };
  }

  /**
   * El último cambio de la dirección desde que el conductor aceptó, para que
   * su aplicación le avise (30/11/2026). La aplicación recuerda cuáles ya
   * cerró con «Entendido» por su `id`. Viene con la carrera y no solo por el
   * socket: si estaba sin señal cuando el cliente la cambió, lo ve al volver.
   */
  private async ultimoCambioParaElConductor(rideId: string, assignedAt: Date | string | null | undefined) {
    const desde = assignedAt ? new Date(assignedAt) : null;
    const [cambio] = await this.db
      .select({
        id: rideAddressEdits.id,
        tipo: rideAddressEdits.field,
        antes: rideAddressEdits.previousValue,
        nuevo: rideAddressEdits.newValue,
        at: rideAddressEdits.at,
      })
      .from(rideAddressEdits)
      .where(
        and(
          eq(rideAddressEdits.rideId, rideId),
          inArray(rideAddressEdits.field, ['direccion', 'indicacion']),
          ...(desde ? [gt(rideAddressEdits.at, desde)] : []),
        ),
      )
      .orderBy(desc(rideAddressEdits.at))
      .limit(1);
    return cambio ? { ...cambio, at: cambio.at.toISOString() } : null;
  }

  /* ----------------------------------------------- edición de dirección */

  /**
   * RF-11. Cambiar el punto puede cambiar la zona y el tiempo estimado; por
   * eso se recalcula y se avisa a n8n con `ride.eta_updated`.
   */
  async updateAddress(
    rideId: string,
    update: { text?: string; reference?: string; point?: Point; link?: string },
    actor: Actor,
  ) {
    const leida = await this.byId(rideId);

    if (leida.status === 'COMPLETED' || leida.status === 'CANCELLED') {
      throw new AppError('INVALID_TRANSITION', 'La carrera ya terminó');
    }
    if (!update.text?.trim() && !update.reference?.trim() && !update.point && !update.link) {
      throw new AppError('VALIDATION_FAILED', 'Falta la dirección, la indicación o la ubicación nueva');
    }

    /*
     * Qué cambió (30/11/2026). Lo que el cliente dijo antes también le sirve
     * al conductor, así que nada se pierde por una corrección:
     *
     *  - Una ubicación compartida (punto o enlace) reemplaza la anterior: el
     *    enlace viejo apuntaría al sitio de antes. Si cae a menos de 80 m del
     *    punto que había, es el mismo sitio y la referencia de antes sigue.
     *  - Sin ubicación nueva y con el MISMO sitio escrito (n8n reenvía el
     *    punto cuando el cliente solo agrega una indicación, a veces más
     *    corto): el punto no se toca, queda el texto más completo y la
     *    indicación nueva se SUMA a la que había: «Portón verde. Frente a la
     *    panadería».
     *  - Sin ubicación nueva y con OTRO sitio escrito: se vuelve a ubicar
     *    como al crear la carrera, con el catálogo y Google. Antes el texto
     *    cambiaba y el punto se quedaba en el sitio viejo: el conductor leía
     *    la dirección nueva y el mapa lo llevaba a la vieja. Si no se puede
     *    ubicar, queda «sin ubicar» —el conductor lee la dirección— y nunca
     *    con el punto equivocado. La referencia de antes ya no aplica.
     *
     * Lo lento (Google, la cobertura) va ANTES de la transacción, sin
     * bloquear la carrera; las cuentas, DENTRO, con la fila bloqueada y
     * releída (03/12/2026). Antes se leía sin bloqueo, se esperaba a Google
     * y se escribía `version + 1` de lo leído: dos correcciones a la vez
     * repetían versión, y una que llegaba tarde editaba una carrera ya
     * cerrada.
     */
    const link = enlaceDeMapaValido(update.link);
    const puntoNuevo = update.point ?? puntoDeEnlace(link) ?? undefined;
    const textoNuevo = update.text?.trim() || '';

    type Ubicado = { point: Point; source: 'catalogo' | 'geocodificada'; nivel: NivelDeRecogida; direccion: string; delCliente?: boolean } | null;
    let ubicado: Ubicado | undefined;
    if (puntoNuevo) {
      await this.exigirMunicipio(puntoNuevo);
    } else if (textoNuevo && !mismoSitioEscrito(textoNuevo, leida.pickupText)) {
      let { hallazgo } = await this.ubicarTexto(textoNuevo, update.reference, { customerId: leida.customerId });
      if (!hallazgo) {
        // Una vereda que no se reconoce no sale al centro de ningún pueblo: se pide la ubicación.
        this.exigirVeredaUbicada(textoNuevo, update.reference);
        hallazgo = this.porElPueblo(textoNuevo);
      }
      ubicado = hallazgo ? { point: hallazgo.point, source: hallazgo.source, nivel: hallazgo.nivel, direccion: hallazgo.direccion, delCliente: hallazgo.delCliente } : null;
    }

    const eventIds: string[] = [];
    // En un objeto: lo llena la transacción y se usa después del commit.
    const tras: { revision: RevisionDeCambio | null } = { revision: null };

    const updated = await this.db.transaction(async (tx) => {
      const [ride] = await tx.select().from(rides).where(eq(rides.id, rideId)).for('update').limit(1);
      if (!ride) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);
      // Pudo terminar mientras se esperaba a Google.
      if (ride.status === 'COMPLETED' || ride.status === 'CANCELLED') {
        throw new AppError('INVALID_TRANSITION', 'La carrera ya terminó');
      }

      const anterior = { lat: ride.pickupLat!, lng: ride.pickupLng! };
      let point = anterior;
      let pickupText = ride.pickupText;
      let pickupReference: string | null = ride.pickupReference;
      let ubicacion: { pickupSource?: 'compartida' | 'catalogo' | 'geocodificada' | 'sin_ubicar'; pickupNivel?: NivelDeRecogida; pickupLink?: string | null } = {};
      // Qué le avisa la app al conductor (30/11/2026): otro sitio, o una
      // indicación nueva del mismo sitio. Null si para él no cambió nada.
      let cambio: 'direccion' | 'indicacion' | null = null;

      if (puntoNuevo) {
        const mismoSitio = ride.pickupSource !== 'sin_ubicar' && haversineKm(puntoNuevo, anterior) <= 0.08;
        point = puntoNuevo;
        ubicacion = { pickupSource: 'compartida', pickupNivel: 'exacta', pickupLink: link };
        if (textoNuevo) pickupText = textoNuevo;
        pickupReference = mismoSitio ? unirIndicaciones(ride.pickupReference, update.reference) : (update.reference?.trim() || null);
        cambio = !mismoSitio ? 'direccion' : pickupReference !== ride.pickupReference ? 'indicacion' : null;
      } else if (!textoNuevo || mismoSitioEscrito(textoNuevo, ride.pickupText)) {
        pickupText = textoMasCompleto(ride.pickupText, textoNuevo);
        pickupReference = unirIndicaciones(ride.pickupReference, update.reference);
        cambio = pickupReference !== ride.pickupReference ? 'indicacion' : null;
      } else {
        // Otra corrección cambió el texto mientras se esperaba: lo ubicado ya
        // no corresponde a la carrera que hay.
        if (ubicado === undefined) {
          throw new AppError(
            'INVALID_TRANSITION',
            'La dirección cambió mientras se guardaba esta corrección: vuelva a abrir la carrera e inténtelo otra vez.',
          );
        }
        pickupText = textoNuevo;
        pickupReference = update.reference?.trim() || null;
        cambio = 'direccion';
        if (ubicado) {
          point = ubicado.point;
          ubicacion = { pickupSource: ubicado.source, pickupNivel: ubicado.nivel, pickupLink: null };
        } else {
          point = this.zones.puntoDeReferencia() ?? anterior;
          ubicacion = { pickupSource: 'sin_ubicar', pickupNivel: 'en_duda', pickupLink: null };
        }
      }
      const trayecto = this.trayectos.medir(
        point,
        ride.dropoffLat && ride.dropoffLng ? { lat: ride.dropoffLat, lng: ride.dropoffLng } : undefined,
      );

      const [next] = await tx
        .update(rides)
        .set({
          pickupText,
          pickupReference,
          pickupLat: point.lat,
          pickupLng: point.lng,
          ...ubicacion,
          zoneId: trayecto.originZoneId,
          ambito: (ubicacion.pickupSource ?? ride.pickupSource) === 'sin_ubicar' ? ambitoDelTexto(pickupText) : this.zones.ambito(point),
          etaMinutes: trayecto.etaMinutes,
          // En la propia sentencia (03/12/2026): nunca dos cambios con la misma versión.
          version: sql`${rides.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(rides.id, rideId))
        .returning();

      /*
       * `field` dice la clase de cambio y de ahí sale el aviso al conductor
       * (`driverSession`): «direccion» guarda la dirección de antes y la
       * nueva; «indicacion», la indicación que se agregó.
       */
      await tx.insert(rideAddressEdits).values({
        id: uuidv7(),
        rideId,
        field: cambio ?? 'pickup',
        previousValue:
          cambio === 'indicacion' ? ride.pickupReference : [ride.pickupText, ride.pickupReference].filter(Boolean).join('. '),
        newValue: cambio === 'indicacion' ? (update.reference?.trim() ?? '') : [pickupText, pickupReference].filter(Boolean).join('. '),
        actor: actor.kind,
        actorName: actor.name,
      });

      if (ride.status !== 'SCHEDULED') eventIds.push(
        await this.outbox.enqueue(tx, {
          type: 'ride.eta_updated',
          rideId,
          rideCode: ride.code,
          rideVersion: next!.version,
          payload: {
            code: ride.code,
            pickup: { text: pickupText, reference: pickupReference ?? undefined, point },
            etaMinutes: trayecto.etaMinutes,
          },
        }),
      );

      /*
       * La bitácora va al final (03/12/2026): toma un cerrojo de toda la
       * base, y antes se quedaba tomado mientras se revisaban posiciones y
       * candidatos en Redis, frenando cada aceptación de la ciudad.
       */
      const anotar = () =>
        this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role ?? actor.kind,
            action: 'Editó dirección de recogida',
            entity: 'rides',
            entityId: ride.code,
            // Sin la dirección (16/12/2026): es del cliente y la bitácora no se
            // borra. La de antes y la nueva quedan en `ride_address_edits`.
            after: { cambio: cambio ?? 'punto' },
            ip: actor.ip,
          },
          tx as unknown as Database,
        );

      /*
       * Con la carrera viva, el punto nuevo puede dejar fuera al conductor o
       * a quienes tienen la oferta (03/12/2026, decisión del dueño): ver
       * `DispatchService.revisarTrasCambioEnTx`. Solo si el punto se movió de
       * verdad: una indicación nueva del mismo sitio no relanza nada.
       */
      const puntoMovido = cambio === 'direccion' && (point.lat !== anterior.lat || point.lng !== anterior.lng);
      if (puntoMovido && ['PENDING', 'NOTIFIED', 'ASSIGNED', 'DRIVER_ARRIVED'].includes(ride.status)) {
        const revision = await this.dispatch.revisarTrasCambioEnTx(
          tx,
          next!,
          { punto: true, pago: false, antes: 'Cambió la dirección de recogida' },
          actor,
        );
        eventIds.push(...revision.eventIds);
        tras.revision = revision;
        await anotar();
        return revision.ride;
      }
      await anotar();
      return next!;
    });

    await this.outbox.notify(eventIds);
    this.realtime.rideChanged(updated);
    // Una dirección corregida a mano también pasa por el registro (11/12/2026).
    if (ubicado !== undefined) {
      void this.conProblemas.registrar({
        texto: textoNuevo,
        barrio: this.barrioPara(textoNuevo, update.reference, ubicado?.point),
        nivel: ubicado?.nivel ?? 'en_duda',
        punto: ubicado?.point,
        ubicadaComo: ubicado?.nivel === 'aproximada' ? ubicado.direccion : undefined,
        rideId,
        delCliente: ubicado?.delCliente,
      });
    }
    if (tras.revision) {
      await this.dispatch.aplicarTrasCambio(tras.revision);
      // La ronda nueva pudo cambiar la carrera otra vez.
      return this.byId(rideId);
    }
    return updated;
  }

  /**
   * Ubica una dirección escrita, al crear la carrera y al corregirle la
   * dirección: las dos pasan por aquí (02/12/2026) y las reglas están en
   * `ubicarRecogida`. `hallazgo` nulo si ni Google ni el catálogo la ubican.
   */
  /**
   * Una vereda que no se pudo ubicar no sale desde la plaza (decisión del
   * 03/12/2026). Si es una de las del catálogo, la carrera ya salió desde su
   * centro; si no, se le ofrecería a los taxis de la plaza para un punto que
   * puede quedar a media hora. Mejor pedir la ubicación: el agente, con MISSING_LOCATION, le
   * pide al cliente el botón de ubicación de WhatsApp. Una dirección urbana
   * sin ubicar sí sale desde la plaza, como siempre: allí el conductor la lee
   * y llega.
   */
  /** El barrio para el registro: el que dijo el cliente, o el del punto sugerido. */
  private barrioPara(texto: string, referencia?: string | null, punto?: Point): string | undefined {
    const dicho = this.barrios.nombrados([texto, referencia].filter(Boolean).join('. '))[0]?.nombre;
    return dicho ?? (punto ? (this.barrios.barrioDe(punto) ?? undefined) : undefined);
  }

  /** Cuántas veces se le pregunta al cliente antes de crear la carrera sin punto. */
  static readonly PREGUNTAS_ANTES_DE_CREAR = 2;
  /** Pasado este rato sin que el cliente conteste, la cuenta empieza de nuevo. */
  private static readonly PREGUNTAS_VENCEN_S = 30 * 60;
  /** Las llamadas que llegan dentro de este rato son de la misma respuesta del asistente. */
  private static readonly RONDA_DE_PREGUNTAS_S = 15;

  /**
   * Se creó una carrera de ese cliente: su cuenta de preguntas vuelve a
   * cero. Menos si en esta misma respuesta se le está preguntando por otro
   * punto del pedido: esa pregunta sigue contando.
   */
  private async reiniciarPreguntas(telefono: string): Promise<void> {
    try {
      if (await this.redis.exists(redisKeys.rondaDePreguntas(telefono))) return;
      await this.redis.del(redisKeys.preguntasDeUbicacion(telefono));
    } catch {
      // Sin Redis no hay cuenta que reiniciar.
    }
  }

  /**
   * Una dirección que ninguna fuente pudo ubicar (11/12/2026, estrategia
   * aprobada el 10/12, punto 3): antes de crear la carrera se le pregunta al
   * cliente hasta dos veces —su ubicación o el barrio—. Con el barrio el
   * sistema ya tiene un punto (`porElBarrio`); con la ubicación, el exacto.
   * Si a la tercera sigue sin poderse ubicar, la carrera se crea con la
   * dirección escrita y sale por cercanía desde el centro, como antes. Si el
   * cliente no contesta, no hay tercera llamada y no se manda taxi.
   *
   * La cuenta la lleva la API, no el asistente, por teléfono y por media
   * hora: un modelo de lenguaje no es de fiar contando sus propios intentos.
   * Si Redis falla no se pregunta: la carrera no puede quedarse sin crear
   * por un contador.
   */
  private async preguntarAntesDeCrear(telefono: string, texto: string, referencia?: string | null, motivo?: string): Promise<void> {
    const clave = redisKeys.preguntasDeUbicacion(telefono);
    const ronda = redisKeys.rondaDePreguntas(telefono);
    let van: number;
    let rondaNueva: boolean;
    try {
      /*
       * Una ronda es una respuesta del asistente (revisión del 11/12/2026).
       * Un pedido con dos puntos sin ubicar llama aquí dos veces seguidas, y
       * al cliente le llega UN mensaje con las dos preguntas: cuenta como
       * una. Sin esto, ese pedido gastaba las dos preguntas de una vez y a
       * la respuesta siguiente ya se creaba sin punto.
       */
      rondaNueva = (await this.redis.set(ronda, 'abierta', 'EX', RidesService.RONDA_DE_PREGUNTAS_S, 'NX')) === 'OK';
      if (rondaNueva) {
        van = await this.redis.incr(clave);
        await this.redis.expire(clave, RidesService.PREGUNTAS_VENCEN_S);
        if (van > RidesService.PREGUNTAS_ANTES_DE_CREAR) {
          // Ya se preguntó lo acordado: en esta ronda todo se crea, y la cuenta queda en cero para el pedido siguiente.
          await this.redis.multi().del(clave).set(ronda, 'crear', 'EX', RidesService.RONDA_DE_PREGUNTAS_S).exec();
        }
      } else {
        if ((await this.redis.get(ronda)) === 'crear') return;
        van = Number(await this.redis.get(clave)) || 1;
      }
    } catch (error) {
      this.logger.warn({ error }, 'No se pudo llevar la cuenta de preguntas de ubicación: la carrera se crea sin preguntar');
      return;
    }
    if (van > RidesService.PREGUNTAS_ANTES_DE_CREAR) return;
    // A la lista de la oficina entra con la primera pregunta: la carrera, si se crea después, la cuenta otra vez.
    if (van === 1) void this.conProblemas.registrar({ texto, nivel: 'en_duda', motivo, barrio: this.barrioPara(texto, referencia) });
    const enPueblo = puebloNombrado(texto);
    const pedir = enPueblo
      ? 'que comparta su ubicación por WhatsApp o diga un sitio conocido que tenga cerca'
      : van === 1
        ? 'que comparta su ubicación por WhatsApp o diga en qué barrio queda'
        : 'que comparta su ubicación por WhatsApp o diga el barrio y un sitio conocido que tenga cerca';
    throw new AppError(
      'PICKUP_NOT_LOCATED',
      `No se pudo ubicar «${texto}» (pregunta ${van} de ${RidesService.PREGUNTAS_ANTES_DE_CREAR}): pídale al cliente ${pedir}. ` +
        (van < RidesService.PREGUNTAS_ANTES_DE_CREAR
          ? 'No se ha creado ninguna carrera.'
          : 'No se ha creado ninguna carrera; si contesta y sigue sin ubicarse, la próxima vez se crea con la dirección escrita.'),
    );
  }

  /**
   * El último recurso para ubicar (estrategia aprobada el 10/12, punto 1): el
   * barrio que dijo el cliente. Si ninguna fuente conoce la dirección pero el
   * barrio sí se reconoce, la carrera sale desde el centro de ese barrio y no
   * desde la plaza: los taxis que se buscan son los de ese sector. Queda
   * «aproximada»: el conductor llega con la dirección escrita.
   *
   * Desde el 15/12/2026 también los conjuntos y sectores de la lista
   * (`sitios-por-sector.ts`). Primero el sitio, que es más preciso; después el
   * barrio; y al final la palabra suelta que señala un sector.
   */
  private porElBarrio(texto: string, referencia?: string | null): RecogidaUbicada | null {
    if (puebloNombrado(texto)) return null;
    const sitio = this.sitios.buscar(texto) ?? (referencia ? this.sitios.buscar(referencia) : null);
    const conElSitio = (): RecogidaUbicada => ({
      point: sitio!.point,
      source: 'geocodificada',
      nivel: 'aproximada',
      direccion: `${texto} (aproximada: por el sitio «${sitio!.nombre}»; la dirección no se pudo ubicar)`,
    });
    if (sitio && !sitio.palabra) return conElSitio();
    const dicho = this.barrios.nombrados([texto, referencia].filter(Boolean).join('. ')).find((b) => b.confiable);
    const centro = dicho ? this.barrios.centroDe(dicho.nombre) : null;
    if (!dicho || !centro) return sitio ? conElSitio() : null;
    return {
      point: centro,
      source: 'geocodificada',
      nivel: 'aproximada',
      direccion: `${texto} (aproximada: centro del barrio ${dicho.nombre}; la dirección no se pudo ubicar)`,
    };
  }

  /**
   * El centro del pueblo cercano que nombra la dirección (15/12/2026), cuando
   * no se sabe en qué parte queda. Al cliente de WhatsApp se le pregunta
   * antes; esto es para que, si la carrera se crea, los taxis se busquen del
   * lado de ese pueblo.
   */
  private porElPueblo(texto: string): RecogidaUbicada | null {
    const enPueblo = puebloNombrado(texto);
    if (!enPueblo) return null;
    return {
      point: centroDelPueblo(enPueblo.pueblo),
      source: 'geocodificada',
      nivel: 'aproximada',
      direccion: `${texto} (aproximada: centro de ${enPueblo.pueblo}; la dirección no se pudo ubicar)`,
    };
  }

  private exigirVeredaUbicada(texto: string, referencia?: string | null, motivo?: string) {
    if (ambitoDelTexto([texto, referencia].filter(Boolean).join('. ')) !== 'rural') return;
    // No queda carrera, pero sí la vereda en la lista de la oficina (11/12/2026).
    void this.conProblemas.registrar({ texto, nivel: 'en_duda', motivo, barrio: this.barrioPara(texto, referencia) });
    throw new AppError(
      'MISSING_LOCATION',
      `No se encontró dónde queda «${texto}»: pídale al cliente que comparta su ubicación por WhatsApp, o márquela en el mapa`,
    );
  }

  private async ubicarTexto(
    texto: string,
    referencia: string | null | undefined,
    cliente: { telefono?: string; customerId?: string | null },
  ): Promise<{ hallazgo: RecogidaUbicada | null; motivoDeGoogle?: MotivoGeocodificacion }> {
    const customerId = cliente.customerId ?? (cliente.telefono ? await this.idDelCliente(cliente.telefono) : null);
    /*
     * Primero lo aprendido de los conductores (05/12/2026): donde de verdad
     * se recogió esa dirección, varias veces y en el mismo sitio. Ver
     * `DireccionesAprendidasService`.
     */
    /*
     * Antes que nada, lo que guardó la oficina (11/12/2026, estándar §3): la
     * operadora marcó ese punto a mano y es la fuente de más confianza
     * después de la ubicación del cliente.
     */
    const fijada = await this.fijadas.buscar(texto);
    if (fijada) {
      this.logger.log({ texto }, 'Dirección ubicada con lo guardado por la oficina');
      return { hallazgo: { point: fijada.point, source: 'geocodificada', nivel: 'verificada', direccion: `${texto} (guardada por la oficina)` } };
    }
    const aprendida = await this.aprendidas.buscar(texto, customerId);
    if (aprendida) {
      this.logger.log({ texto, veces: aprendida.veces }, 'Dirección ubicada con lo aprendido de los conductores');
      // Verificada: varias recogidas reales coinciden en ese sitio.
      return {
        hallazgo: {
          point: aprendida.point,
          source: 'geocodificada',
          nivel: 'verificada',
          direccion: `${texto} (donde se ha recogido ${aprendida.veces} veces)`,
          // Sin nomenclatura, lo aprendido es de ese cliente y de nadie más.
          delCliente: !claveDeDireccion(texto).conNomenclatura,
        },
      };
    }
    const pistas = await this.pistasParaUbicar(texto, referencia, { customerId });
    const ubicada = await ubicarRecogida(texto, referencia, {
      google: (t) => this.geocoding.resolverConMotivo(t, { pistas, contexto: referencia ?? undefined }),
      lugar: (t) => this.catalogo.buscar(t),
      contarUso: (id) => this.catalogo.contarUso(id),
    });
    if (ubicada.hallazgo) return ubicada;
    const porBarrio = this.porElBarrio(texto, referencia);
    if (porBarrio) this.logger.log({ texto }, 'Dirección sin ubicar: sale desde el centro del barrio que dijo el cliente');
    return porBarrio ? { ...ubicada, hallazgo: porBarrio } : ubicada;
  }

  /**
   * Pistas para cuando lo escrito sirve para dos sitios (05/12/2026): «la 13
   * con 10» puede ser la calle 13 con carrera 10 o la carrera 13 con calle
   * 10. Se escoge el que queda junto a una de estas, y si ninguna señala uno
   * con claridad no se adivina (ver `Callejero.ubicar`):
   *
   *  - dónde se recogió antes a este cliente: casi siempre pide desde los
   *    mismos sitios;
   *  - el sitio del catálogo que nombre la dirección o la referencia («frente
   *    al hospital»), sin contarle un uso;
   *  - el barrio que nombre la referencia.
   *
   * Nada de esto cambia el texto que lee el conductor, ni se le muestra a
   * nadie: solo ayuda a poner el punto. Un fallo aquí no impide ubicar.
   */
  private async idDelCliente(telefono: string): Promise<string | null> {
    try {
      const [c] = await this.db.select({ id: customers.id }).from(customers).where(eq(customers.phone, telefono)).limit(1);
      return c?.id ?? null;
    } catch {
      return null;
    }
  }

  private async pistasParaUbicar(
    texto: string,
    referencia: string | null | undefined,
    cliente: { customerId: string | null },
  ): Promise<Point[]> {
    const pistas: Point[] = [];
    try {
      if (cliente.customerId) {
        const anteriores = await this.db
          .select({ lat: rides.pickupLat, lng: rides.pickupLng })
          .from(rides)
          .where(and(eq(rides.customerId, cliente.customerId), sql`${rides.pickupSource} <> 'sin_ubicar'`, sql`${rides.pickupLat} is not null`))
          .orderBy(desc(rides.createdAt))
          .limit(40);
        for (const r of anteriores) if (r.lat !== null && r.lng !== null) pistas.push({ lat: r.lat, lng: r.lng });
      }
      const lugar = await this.catalogo.buscar([texto, referencia].filter(Boolean).join('. '));
      if (lugar) pistas.push(lugar.point);
      if (referencia) pistas.push(...this.geocoding.lugaresEn(referencia));
    } catch (error) {
      this.logger.warn({ error }, 'No se pudieron reunir las pistas para ubicar la dirección');
    }
    return pistas;
  }

  /* ------------------------------------------------- medio de pago */

  /**
   * Cambia el medio de pago de una carrera.
   *
   * El caso de siempre: nadie con pago electrónico la tomó, se le pregunta
   * al cliente si puede pagar en efectivo, y si dice que sí se cambia y se
   * relanza.
   *
   * Desde el 03/12/2026 también con la carrera buscando taxi o ya asignada
   * (decisión del dueño): si el conductor —o quien tiene la oferta— recibe
   * el medio nuevo, sigue con ella; si no, se le suelta o se le retira y se
   * vuelve a buscar. Ver `DispatchService.revisarTrasCambioEnTx`. Con el
   * conductor ya en el sitio o la carrera en curso, no: eso se arregla con
   * él en persona.
   */
  async cambiarMedioDePago(rideId: string, pedido: MedioDePago, actor: Actor) {
    const eventIds: string[] = [];
    const tras: { revision: RevisionDeCambio | null; sinCambio: boolean } = { revision: null, sinCambio: false };

    const updated = await this.db.transaction(async (tx) => {
      // Con la fila bloqueada (03/12/2026): ver `updateAddress`.
      const [ride] = await tx.select().from(rides).where(eq(rides.id, rideId)).for('update').limit(1);
      if (!ride) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);

      /*
       * Un cliente sin actualizar solo sabe decir «pago electrónico». Si la
       * carrera ya tiene su medio exacto (Nequi), eso no lo cambia: volverlo
       * genérico se la ofrecería a quien solo recibe Daviplata.
       */
      const medioPago: MedioDePago =
        pedido === 'electronico' && ride.medioPago !== 'efectivo' ? ride.medioPago : pedido;
      const pagoElectronico = medioPago !== 'efectivo';

      if (!MEDIO_DE_PAGO_CAMBIABLE.includes(ride.status)) {
        throw new AppError(
          'INVALID_TRANSITION',
          ride.status === 'DRIVER_ARRIVED' || ride.status === 'IN_PROGRESS'
            ? 'El conductor ya está con el cliente: el medio de pago se acuerda con él directamente.'
            : `El medio de pago ya no se puede cambiar: la carrera está «${RIDE_STATUS_LABEL[ride.status]}»`,
        );
      }
      if (ride.medioPago === medioPago) {
        tras.sinCambio = true;
        return ride;
      }

      const [next] = await tx
        .update(rides)
        .set({ pagoElectronico, medioPago, version: sql`${rides.version} + 1`, updatedAt: new Date() })
        .where(eq(rides.id, rideId))
        .returning();

      // La bitácora al final, como en `updateAddress` (03/12/2026).
      const anotar = () =>
        this.audit.record(
          {
            actorId: actor.id,
            actorName: actor.name,
            role: actor.role ?? actor.kind,
            action: 'Cambió el medio de pago',
            entity: 'rides',
            entityId: ride.code,
            before: { medioPago: ride.medioPago },
            after: { medioPago },
            ip: actor.ip,
          },
          tx as unknown as Database,
        );

      if (ride.status === 'PENDING' || ride.status === 'NOTIFIED' || ride.status === 'ASSIGNED') {
        const revision = await this.dispatch.revisarTrasCambioEnTx(
          tx,
          next!,
          { punto: false, pago: true, antes: 'Cambió el medio de pago' },
          actor,
        );
        eventIds.push(...revision.eventIds);
        tras.revision = revision;
        await anotar();
        return revision.ride;
      }
      await anotar();
      return next!;
    });

    if (tras.sinCambio) return updated;
    await this.outbox.notify(eventIds);
    this.realtime.rideChanged(updated);
    if (tras.revision) {
      await this.dispatch.aplicarTrasCambio(tras.revision);
      return this.byId(rideId);
    }
    return updated;
  }

  /**
   * Cancela la carrera. Queda dicho quién lo hizo (`cancelledBy`) y, si fue
   * el conductor, la clave del motivo (`cancelCode`): Reportes cuenta con
   * eso. El evento a n8n lleva lo mismo, para que el aviso al cliente pueda
   * distinguir quién la canceló.
   */
  async cancel(
    rideId: string,
    reason: string,
    actor: Actor,
    /**
     * `cierre`: por qué la cerró el sistema (`sin_conductor`, `caducada`), para
     * que n8n le diga al cliente lo que corresponde. Va aparte de `code`, que
     * es el motivo del conductor y cuentan los reportes.
     */
    opciones: { code?: string; at?: Point; cierre?: string; soloConConductor?: string } = {},
  ) {
    const antes = await this.byId(rideId);
    // Una reserva que no se ha lanzado se pidió por teléfono y no le ha
    // llegado nada al cliente: cancelarla tampoco le escribe (02/12/2026).
    const eraReserva = antes.status === 'SCHEDULED';
    const quien = actor.kind === 'customer' ? 'El cliente' : 'La oficina';
    const loQuePaso = `${quien} canceló la carrera ${antes.code}.`;
    const yaNoTiene =
      antes.status === 'ASSIGNED' ? ' Ya no tienes que ir.' : antes.status === 'DRIVER_ARRIVED' ? ' Ya no tienes que esperar.' : '';

    // El de la fila bloqueada, no el de la lectura de antes (24/12/2026): si un
    // conductor la aceptó en ese instante, también recupera su puesto.
    let previo: RideStatus = antes.status;
    const updated = await this.transition(rideId, 'CANCELLED', actor, {
      note: reason,
      at: opciones.at,
      soloConConductor: opciones.soloConConductor,
      alBloquear: (estado) => (previo = estado),
      patch: {
        cancelReason: reason,
        cancelledBy: actor.kind,
        // La causa del cierre del sistema también se guarda: Reportes la
        // cuenta como «se quedó sin taxi», no como una cancelación más.
        cancelCode: opciones.code ?? opciones.cierre ?? null,
        finishedAt: new Date(),
      },
      event: eraReserva
        ? undefined
        : {
            type: 'ride.cancelled',
            payload: {
              reason,
              cancelledBy: actor.kind,
              ...(opciones.code ? { code: opciones.code } : {}),
              ...(opciones.cierre ? { cierre: opciones.cierre } : {}),
            },
          },
      // Si la canceló él mismo, ya lo sabe.
      antesDeAvisar:
        actor.kind === 'driver'
          ? undefined
          : (ride) => this.avisarQueSeCerro(ride, 'Carrera cancelada', loQuePaso + yaNoTiene),
    });

    // Las ofertas vivas dejan de tener sentido y el conductor queda libre.
    await this.dispatch.revokeOffers(rideId);
    // El conductor de la fila ya bloqueada, no el de la lectura de antes
    // (02/12/2026): entre las dos pudo soltar la carrera y tomar otra.
    if (updated.driverId) {
      await this.dispatch.releaseDriver(updated.driverId);
      /*
       * Turnos (etapa 2): si la había tomado desde la cola y se cayó antes de
       * recoger al cliente, recupera su puesto cuando no fue cosa suya (la
       * canceló el cliente o la oficina, o el cliente no salió). Si la
       * canceló él, vuelve de último.
       */
      if (previo === 'ASSIGNED' || previo === 'DRIVER_ARRIVED') {
        const recupera = actor.kind !== 'driver' || opciones.code === 'cliente_no_aparece';
        // Si además recupera su puesto en la cola, es el mismo aviso, completado.
        await this.dispatch.puestoTrasCaerse(updated.driverId, rideId, recupera, actor.kind === 'driver' ? undefined : loQuePaso);
      }
    }

    return updated;
  }

  /**
   * Le avisa al conductor, con sonido, que su carrera se cerró sin que él la
   * cerrara (16/12/2026). Casi siempre va con Waze o Maps delante: sin esto
   * solo se enteraba al volver a la aplicación, y seguía manejando hasta
   * donde ya nadie lo esperaba. Por los dos caminos, como
   * `aplicarTrasCambio`: el socket (Android lo pone en la barra del teléfono)
   * y el push (la aplicación web).
   */
  private avisarQueSeCerro(ride: { id: string; driverId: string | null }, titulo: string, texto: string): void {
    if (!ride.driverId) return;
    // Antes de `ride:changed`: la app lo anota y no lo tapa con el aviso
    // genérico de «ya no está a tu nombre» al volver a preguntar.
    this.realtime.avisoAlConductor(ride.driverId, { rideId: ride.id, titulo, texto, soltada: true });
    void this.push.notifyAviso(ride.driverId, { clave: 'carrera', titulo, cuerpo: texto }).catch(() => undefined);
  }

  /**
   * La oficina finaliza una carrera en curso (03/12/2026): el conductor no
   * pudo hacerlo (se le apagó o dañó el celular, se le olvidó) y el taxi se
   * quedaba «en carrera» para siempre. Con motivo, que queda en la historia
   * de la carrera; la auditoría la anota `transition`. El destino y la
   * distancia salen de la última posición conocida del conductor, si la hay.
   */
  async finalizarPorLaOficina(rideId: string, motivo: string, actor: Actor, conductorVisto?: string | null, estadoVisto?: RideStatus) {
    const [fila] = await this.db.select().from(rides).where(eq(rides.id, rideId)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', `No existe la carrera ${rideId}`);
    // También con el taxi en camino o en el lugar (14/12/2026): el servicio se
    // hizo y el conductor no marcó las etapas.
    if (fila.status !== 'IN_PROGRESS' && fila.status !== 'ASSIGNED' && fila.status !== 'DRIVER_ARRIVED') {
      throw new AppError('INVALID_TRANSITION', 'Solo se puede terminar una carrera que tiene taxi: en camino, en el lugar o en curso.');
    }
    const cierre = await this.cierreDeCarrera(fila, undefined);
    const updated = await this.transition(rideId, 'COMPLETED', actor, {
      note: `Finalizada por la oficina (${actor.name ?? 'operadora'}): ${motivo}${cierre.note ? `. ${cierre.note}` : ''}`,
      patch: { finishedAt: new Date(), ...cierre.patch },
      event: { type: 'ride.completed', payload: { distanceKm: cierre.patch.distanceKm, porLaOficina: true } },
      // El taxi que la operadora tenía en pantalla; si no lo mandó (panel viejo), el de esta lectura.
      soloConConductor: conductorVisto === undefined ? fila.driverId : conductorVisto,
      // Si el conductor marcó «a bordo» mientras la operadora confirmaba, no se cierra un servicio que empieza.
      soloDesde: estadoVisto ?? fila.status,
      antesDeAvisar: (ride) => this.avisarQueSeCerro(ride, 'Carrera terminada', `La oficina dio por terminada la carrera ${ride.code}.`),
    });
    if (updated.driverId) {
      // Sin pasar por «a bordo», el puesto guardado en la cola se resuelve como al recoger.
      if (fila.status !== 'IN_PROGRESS') void this.dispatch.puestoTrasRecoger(updated.driverId, rideId);
      await this.dispatch.releaseDriver(updated.driverId);
    }
    return updated;
  }
}

/*
 * Ayudas de `updateAddress` (30/11/2026): que una corrección no le quite al
 * conductor nada de lo que el cliente ya había dicho.
 */

/** El mismo sitio escrito de otra forma: uno contiene al otro, o es la misma dirección. */
export function mismoSitioEscrito(nuevo: string, anterior: string): boolean {
  const a = normalizarParaBuscar(nuevo);
  const b = normalizarParaBuscar(anterior);
  if (!a || !b) return false;
  if (a === b) return true;
  // Dos direcciones completas: manda la dirección, no el parecido del texto
  // («cra 11 # 14-2» está dentro de «cra 11 # 14-20» y es otra puerta).
  const da = leerDireccion(nuevo)?.nucleo;
  const db = leerDireccion(anterior)?.nucleo;
  if (da && db) return da === db;
  // Si los dos nombran una vía y no es la misma, es otro sitio.
  const va = leerVia(nuevo);
  const vb = leerVia(anterior);
  if (va && vb && !mismaVia(va, vb) && !mismaVia(vb, va)) return false;
  return b.includes(a) || a.includes(b);
}

/** De dos textos del mismo sitio, el que dice más: así no se pierde «El cliente indica: …». */
export function textoMasCompleto(anterior: string, nuevo: string): string {
  if (!nuevo) return anterior;
  const a = normalizarParaBuscar(anterior);
  const n = normalizarParaBuscar(nuevo);
  if (a.includes(n)) return anterior;
  if (n.includes(a)) return nuevo;
  return nuevo.length > anterior.length ? nuevo : anterior;
}

/** Suma la indicación nueva a la que había, sin repetirla: «Portón verde. Frente a la panadería». */
export function unirIndicaciones(anterior: string | null | undefined, nueva: string | null | undefined): string | null {
  const vieja = anterior?.trim() ?? '';
  const otra = nueva?.trim() ?? '';
  if (!otra) return vieja || null;
  if (!vieja) return otra;
  const v = normalizarParaBuscar(vieja);
  const o = normalizarParaBuscar(otra);
  if (v.includes(o)) return vieja;
  if (o.includes(v)) return otra;
  return `${vieja.replace(/[.\s]+$/, '')}. ${otra}`.slice(0, 500);
}

/** La nota de la oficina sobre un cliente, con quién la cambió y cuándo. */
export interface NotaDelCliente {
  texto: string;
  por: string | null;
  en: string | null;
}

function notaDe(fila: { nota: string | null; notaPor: string | null; notaEn: Date | null }): NotaDelCliente | null {
  if (!fila.nota) return null;
  return { texto: fila.nota, por: fila.notaPor, en: fila.notaEn ? fila.notaEn.toISOString() : null };
}

/** Una reserva: para cuándo es el servicio y con cuánta anticipación se busca el taxi. */
export interface Reserva {
  para: Date;
  anticipacionMin: number;
}

const HORA_DE_SOGAMOSO = new Intl.DateTimeFormat('es-CO', {
  timeZone: 'America/Bogota',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

/** «mié, 3 dic, 6:30 a. m.», en la hora de Sogamoso. */
export function horaDeSogamoso(fecha: Date): string {
  return HORA_DE_SOGAMOSO.format(fecha);
}

/**
 * Una reserva tiene que dejar tiempo para buscar el taxi —si no, es una
 * carrera para ya— y no puede ir más allá del tope de días.
 */
export function validarReserva(reserva: Reserva, ahora = new Date()): void {
  if (Number.isNaN(reserva.para.getTime())) {
    throw new AppError('VALIDATION_FAILED', 'Falta la fecha y la hora de la reserva');
  }
  const minimo = ahora.getTime() + (reserva.anticipacionMin + 1) * 60_000;
  if (reserva.para.getTime() < minimo) {
    throw new AppError(
      'VALIDATION_FAILED',
      `Esa hora ya está muy cerca: con ${reserva.anticipacionMin} minutos de anticipación el taxi tendría que estarse buscando ya. Créela como carrera para ahora, o baje la anticipación.`,
      [{ path: 'reserva.para', message: 'muy cerca' }],
    );
  }
  if (reserva.para.getTime() > ahora.getTime() + RESERVA_MAX_DIAS * 86_400_000) {
    throw new AppError(
      'VALIDATION_FAILED',
      `Se puede reservar hasta con ${RESERVA_MAX_DIAS} días de anticipación`,
      [{ path: 'reserva.para', message: 'muy lejos' }],
    );
  }
}
