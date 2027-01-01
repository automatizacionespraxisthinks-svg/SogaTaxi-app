import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { uuidv7 } from 'uuidv7';
import type { z } from 'zod';
import {
  CELULAR_DE_MUESTRA,
  LINEA_APLICACION,
  MAX_CARRERAS_ACTIVAS,
  OPEN_RIDE_STATUSES,
  cuandoPuedePedir,
  etapaDelViaje,
  etapaViva,
  normalizarParaBuscar,
  type AntesDeCancelar,
  type CuentaDelCliente,
  type LugarEncontrado,
  type Point,
  type TaxiDelViaje,
  type ViajeCompartido,
  type ViajeDelCliente,
  type pedidoDelClienteSchema,
  type registroDelClienteSchema,
} from '@tax/shared';
import { randomToken, sha256Hex } from '../../common/crypto';
import { AppError } from '../../common/problem';
import { loadEnv } from '../../config/env';
import { DB, type Database } from '../../db/db.module';
import { clientesApp, customers, drivers, places, rides, vehicles, wahaSessions } from '../../db/schema';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { contar } from '../../redis/contar';
import { REDIS, redisKeys } from '../../redis/redis.module';
import { AuditService } from '../audit/audit.service';
import { FleetService } from '../fleet/fleet.service';
import { cupoDeGoogle } from '../pricing/geocoding.service';
import { BarriosService } from '../pricing/barrios.service';
import { TrayectosService } from '../pricing/trayectos.service';
import { RidesService, type Actor } from '../rides/rides.service';
import { enmascarar } from '../rides/titulares.service';
import type { ClientePrincipal } from './cliente.guard';
import { enlaceDelViaje, viajeDelEnlace } from './enlace-del-viaje';
import { SuspensionDelClienteService, type QuienPide } from './suspension-del-cliente.service';
import { etapaDeMuestra, viajeDeMuestra, type Muestra } from './viaje-de-muestra';

/** Pedidos por hora de un mismo celular. Nadie pide diez taxis en una hora. */
const PEDIDOS_POR_HORA = 10;
/** Consultas de direcciones al día de un celular: cada una puede costar una consulta a Google. */
const CONSULTAS_POR_DIA = 100;
/*
 * Topes por red y de toda la aplicación (24/12/2026). Los de arriba son por
 * cuenta, y registrarse no pide nada: con cuentas en serie se saltaban. Van
 * holgados, porque los operadores móviles sacan a muchos por la misma dirección:
 * por ahí puede venir la mitad de la ciudad (31/12/2026).
 */
const REGISTROS_POR_HORA_Y_RED = 2000;
/** De las consultas del día, cuánto puede gastar una sola red (31/12/2026): sube con `APP_CLIENTE_CONSULTAS_DIA`. */
const PARTE_DE_UNA_RED = 0.8;
/**
 * Taxis de la aplicación buscando a la vez, pedidos en la última media hora.
 * Pasado esto se avisa a la oficina, que ve si son falsos, y siguen entrando:
 * en una hora pico son clientes de verdad (31/12/2026, antes no entraban más).
 * Se cierra en `APP_CLIENTE_BUSCANDO_MAX`. Los más viejos no cuentan: uno que
 * nadie atendió sigue abierto hasta que la oficina lo cierre.
 */
const AVISAR_A_LA_OFICINA = 40;
const VENTANA_DE_AVALANCHA_MIN = 30;
/** Taxis (no pedidos) de una misma red en esa media hora: una sola no llena el tope de todos. */
const TAXIS_POR_RED = 200;
const llena = () =>
  new AppError('RATE_LIMITED', 'En este momento hay muchos pedidos. Espere unos minutos, o pida su taxi por WhatsApp.');
/** Cuánto tiempo después de terminado sigue abriendo el enlace compartido. */
const ENLACE_VIGENTE_MS = 2 * 3600_000;
/** Cuánto se recuerdan los viajes del celular de muestra. */
const MUESTRA_VIGENTE_S = 86_400;

const CAMPOS = {
  id: rides.id,
  status: rides.status,
  cancelCode: rides.cancelCode,
  cancelledBy: rides.cancelledBy,
  createdAt: rides.createdAt,
  finishedAt: rides.finishedAt,
  updatedAt: rides.updatedAt,
  pickupText: rides.pickupText,
  pickupReference: rides.pickupReference,
  pickupLat: rides.pickupLat,
  pickupLng: rides.pickupLng,
  medioPago: rides.medioPago,
  servicio: rides.servicio,
  driverId: rides.driverId,
  conductor: drivers.name,
  placa: vehicles.plate,
  movil: vehicles.internalNumber,
};

/**
 * La aplicación del cliente (15/12/2026).
 *
 * No crea nada por su cuenta: pide, cancela y consulta con los mismos casos
 * de uso de WhatsApp y de la oficina (`RidesService`), así que el despacho,
 * los topes y la bitácora son los de siempre. Aquí vive lo suyo: el registro
 * sin código, qué ve cada celular y los topes contra pedidos falsos.
 */
@Injectable()
export class ClienteService {
  private readonly logger = new Logger(ClienteService.name);
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly rides: RidesService,
    private readonly fleet: FleetService,
    private readonly trayectos: TrayectosService,
    private readonly barrios: BarriosService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeGateway,
    private readonly suspension: SuspensionDelClienteService,
  ) {}

  /* ------------------------------------------------------------- cuenta */

  async registrar(datos: z.output<typeof registroDelClienteSchema>, ip: string): Promise<{ token: string; cuenta: CuentaDelCliente }> {
    if (!(await this.cabe('registros-red', ip, REGISTROS_POR_HORA_Y_RED, 3600))) {
      throw new AppError('RATE_LIMITED', 'Hay muchos registros seguidos desde esta red. Espere un rato, o pida su taxi por WhatsApp.');
    }
    // El bloqueo sigue a la instalación: cerrar sesión y registrarse otra vez no lo quita.
    const [bloqueada] = await this.db
      .select({ en: clientesApp.bloqueadoEn })
      .from(clientesApp)
      .where(and(eq(clientesApp.instalacion, datos.instalacion), isNotNull(clientesApp.bloqueadoEn)))
      .limit(1);
    const token = randomToken();
    await this.db.insert(clientesApp).values({
      id: uuidv7(),
      tokenHash: sha256Hex(token),
      nombre: datos.nombre,
      celular: datos.celular,
      instalacion: datos.instalacion,
      bloqueadoEn: bloqueada?.en ?? null,
    });
    return { token, cuenta: await this.cuenta(datos) };
  }

  async cuenta(cliente: QuienPide & { nombre: string }): Promise<CuentaDelCliente> {
    let whatsapp = this.env.OFICINA_WHATSAPP ?? null;
    if (!whatsapp) {
      const [linea] = await this.db
        .select({ phone: wahaSessions.phone })
        .from(wahaSessions)
        .where(isNotNull(wahaSessions.phone))
        .orderBy(desc(wahaSessions.connected), wahaSessions.id)
        .limit(1);
      whatsapp = linea?.phone ?? null;
    }
    whatsapp = whatsapp?.replace(/\D/g, '') || null;
    // Un celular sin indicativo no abre en WhatsApp.
    if (whatsapp?.length === 10) whatsapp = `57${whatsapp}`;
    const telefono = this.env.OFICINA_TELEFONO ?? (whatsapp ? `+${whatsapp}` : null);
    const suspendidoHasta = await this.suspension.hasta(cliente);
    return {
      nombre: cliente.nombre,
      celular: cliente.celular,
      oficina: { whatsapp, telefono },
      suspendidoHasta: suspendidoHasta?.toISOString() ?? null,
    };
  }

  async cerrarSesion(id: string): Promise<void> {
    // Registrarse otra vez es otra cuenta: el taxi que viene quedaba sin poder verse ni cancelarse (24/12/2026).
    if (await this.tieneTaxi(id)) throw new AppError('VALIDATION_FAILED', 'Tiene un taxi en curso. Cuando termine, puede cerrar la sesión.');
    await this.db.update(clientesApp).set({ cerradoEn: new Date(), pushSubscription: null }).where(eq(clientesApp.id, id));
  }

  /**
   * «Borrar mi cuenta»: se van su nombre, su celular y la lista de viajes de
   * esta aplicación. Las carreras quedan en los registros de la empresa; como
   * el celular no está comprobado, borrar todo lo de ese número lo hace la
   * oficina (`TitularesService.suprimir`), que sí confirma quién lo pide.
   *
   * También los registros anteriores de ese mismo celular en este teléfono
   * (27/12/2026): cada vez que cerraba sesión y volvía a entrar quedaba otra
   * fila con su nombre y su número, y borrar la cuenta solo quitaba la última.
   */
  async borrarCuenta(cliente: ClientePrincipal): Promise<void> {
    const suyas = (
      await this.db
        .select({ id: clientesApp.id })
        .from(clientesApp)
        .where(and(eq(clientesApp.instalacion, cliente.instalacion), eq(clientesApp.celular, cliente.celular)))
    ).map((c) => c.id);
    if (await this.tieneTaxi(...suyas)) throw new AppError('VALIDATION_FAILED', 'Tiene un taxi en curso. Cuando termine, puede borrar su cuenta.');
    if (cliente.bloqueado) {
      // Sin sus datos, pero la fila sigue sosteniendo el bloqueo de ese celular.
      await this.db.update(rides).set({ clienteAppId: null }).where(inArray(rides.clienteAppId, suyas));
      await this.db
        .update(clientesApp)
        .set({ nombre: '[borrado]', celular: '[borrado]', cerradoEn: new Date(), pushSubscription: null })
        .where(inArray(clientesApp.id, suyas));
      return;
    }
    await this.db.delete(clientesApp).where(inArray(clientesApp.id, suyas));
    if (cliente.celular === CELULAR_DE_MUESTRA) await this.redis.del(redisKeys.clienteMuestra(cliente.id));
  }

  async guardarAvisos(id: string, suscripcion: object): Promise<void> {
    await this.db.update(clientesApp).set({ pushSubscription: JSON.stringify(suscripcion) }).where(eq(clientesApp.id, id));
  }

  /* -------------------------------------------------------- direcciones */

  /** Sitios del catálogo, barrios y direcciones que coinciden con lo que escribe. */
  async buscar(cliente: ClientePrincipal, texto: string, ip: string): Promise<LugarEncontrado[]> {
    const palabras = normalizarParaBuscar(texto).split(' ').filter(Boolean);
    if (palabras.length === 0) return [];
    const catalogo = await this.db
      .select({ nombre: places.name, otros: places.aliases, lat: places.lat, lng: places.lng })
      .from(places)
      .where(eq(places.active, true))
      .orderBy(desc(places.uses));
    const hallados: LugarEncontrado[] = catalogo
      .filter((l) =>
        [l.nombre, ...l.otros].some((n) => {
          const suyas = normalizarParaBuscar(n).split(' ');
          return palabras.every((p) => suyas.some((s) => s.startsWith(p)));
        }),
      )
      .slice(0, 5)
      .map((l) => {
        const punto = { lat: l.lat, lng: l.lng };
        const barrio = this.barrios.barrioDe(punto);
        return { nombre: l.nombre, detalle: barrio ? `Barrio ${barrio}` : null, punto };
      });

    for (const b of this.barrios.nombrados(texto).slice(0, 2)) {
      const punto = this.barrios.centroDe(b.nombre);
      if (punto) hallados.push({ nombre: `Barrio ${b.nombre}`, detalle: 'Mueva el mapa hasta el punto exacto', punto, aproximado: true });
    }

    // Una dirección, o un sitio que no está en el catálogo: el mismo buscador de «Nueva carrera».
    if (
      (/\d/.test(texto) || hallados.length === 0) &&
      texto.length >= 5
    ) {
      const hallada = await cupoDeGoogle.run(this.cupo(cliente.id, ip), () => this.rides.ubicarParaLaOficina(texto));
      if (hallada) {
        const barrio = this.barrios.barrioDe(hallada.point);
        hallados.unshift({
          nombre: texto,
          detalle: hallada.aproximado ? 'Mueva el mapa hasta el punto exacto' : barrio ? `Barrio ${barrio}` : null,
          punto: hallada.point,
          // No es la puerta (24/12/2026): sin esto entraba como exacta y el taxi iba a otro lado.
          ...(hallada.aproximado ? { aproximado: true } : {}),
        });
      }
    }
    return hallados;
  }

  /** Cómo se llama el punto donde dejó el mapa, y si hasta allá llega el servicio. */
  async direccionDe(
    cliente: ClientePrincipal,
    punto: Point,
    ip: string,
  ): Promise<{ direccion: string | null; barrio: string | null; fuera: string | null }> {
    const barrio = this.barrios.barrioDe(punto);
    const { direccion, fuera, seguro } = await cupoDeGoogle.run(this.cupo(cliente.id, ip), () => this.rides.direccionParaLaOficina(punto));
    // Sin cupo de Google no se sabe en qué municipio queda: no se le dice que
    // hasta allá no se llega. Al pedirlo se vuelve a comprobar.
    return { barrio, direccion, fuera: seguro ? fuera : null };
  }

  /* ------------------------------------------------------------- viajes */

  async pedir(cliente: ClientePrincipal, pedido: z.output<typeof pedidoDelClienteSchema>, ip: string): Promise<ViajeDelCliente[]> {
    if (cliente.bloqueado) {
      throw new AppError('CUSTOMER_BLOCKED', 'Desde este celular no se puede pedir por la aplicación. Comuníquese con la oficina.');
    }
    if (cliente.celular === CELULAR_DE_MUESTRA) return this.pedirDeMuestra(cliente, pedido);
    const hasta = await this.suspension.hasta(cliente);
    if (hasta) {
      throw new AppError(
        'CUSTOMER_SUSPENDED',
        `Canceló varios taxis seguidos. Podrá pedir de nuevo por la aplicación ${cuandoPuedePedir(hasta)} Si necesita un taxi, llame o escriba a la oficina.`,
      );
    }

    // Antes de contarle el pedido: volver a tocar mientras pasa no gasta su cupo.
    await this.frenarAvalancha(pedido.cantidad);
    // Por red puede no ser culpa de quien pide: se le dice lo mismo que en una avalancha.
    // Lo que no llega a ser un taxi no gasta el cupo de los demás de esa red.
    const contarEnLaRed = (taxis: number) => this.cabe('taxis-red', ip, TAXIS_POR_RED, VENTANA_DE_AVALANCHA_MIN * 60, taxis);
    if (!(await contarEnLaRed(pedido.cantidad))) {
      await contarEnLaRed(-pedido.cantidad);
      throw llena();
    }
    // El suyo, de último (24/12/2026): que su red estuviera llena no le gasta el cupo.
    if (!(await this.cabe('pedidos', cliente.id, PEDIDOS_POR_HORA, 3600))) {
      await contarEnLaRed(-pedido.cantidad);
      throw new AppError('RATE_LIMITED', 'Ha pedido muchos taxis seguidos. Para pedir otro, comuníquese con la oficina.');
    }

    /*
     * El celular no está comprobado: si ya es de un cliente con otro nombre,
     * ese nombre no se toca. El de la aplicación va en la nota, para que el
     * conductor pregunte por quien sí está esperando.
     */
    const [conocido] = await this.db
      .select({ nombre: customers.name, autorizo: customers.consentVersion })
      .from(customers)
      .where(eq(customers.phone, cliente.celular))
      .limit(1);
    const otroNombre = conocido?.nombre && normalizarParaBuscar(conocido.nombre) !== normalizarParaBuscar(cliente.nombre);

    await this.rides
      .create(
      {
        customerPhone: cliente.celular,
        ...(conocido?.nombre ? {} : { customerName: cliente.nombre }),
        pickup: { text: pedido.direccion, point: pedido.punto, ...(pedido.indicacion ? { reference: pedido.indicacion } : {}) },
        vehicleType: 'sedan',
        passengers: 1,
        numeroEnPedido: 1,
        cantidad: pedido.cantidad,
        pagoElectronico: pedido.medioPago !== 'efectivo',
        medioPago: pedido.medioPago,
        servicio: pedido.servicio,
        line: LINEA_APLICACION,
        notes: otroNombre ? `Lo espera ${cliente.nombre}.` : undefined,
        // La autorización que ya dio por otro medio no se reemplaza: aquí
        // nadie comprobó que el número sea suyo.
        ...(conocido?.autorizo ? {} : { consent: { version: 'app-2026-12', channel: 'aplicacion' } }),
      },
      this.actor(cliente, ip),
      { clienteAppId: cliente.id },
      )
      .catch(async (error: unknown) => {
        await contarEnLaRed(-pedido.cantidad);
        return this.explicarCupo(error, cliente);
      });
    return this.viajes(cliente, true);
  }

  /**
   * El cupo es del número, y el número no está comprobado (24/12/2026). Si lo
   * que lo llena no se pidió desde aquí, no se le dice: era una forma de
   * averiguar si otra persona tiene un taxi en este momento.
   */
  private async explicarCupo(error: unknown, cliente: ClientePrincipal): Promise<never> {
    if (error instanceof AppError && (error.code === 'RIDE_ALREADY_ACTIVE' || error.code === 'MAX_ACTIVE_RIDES')) {
      if (!(await this.tieneTaxi(cliente.id))) throw new AppError('VALIDATION_FAILED', 'No se pudo pedir el taxi por la aplicación. Escriba o llame a la oficina y con gusto le ayudan.');
      // El texto de siempre le habla a la operadora (27/12/2026).
      throw new AppError(error.code, 'Ya tiene un taxi pedido. Si necesita otro, escriba o llame a la oficina.');
    }
    throw error;
  }

  /** Pedidos falsos en masa: que no saquen a toda la flota a la calle. */
  private async frenarAvalancha(cantidad: number): Promise<void> {
    const [van] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(rides)
      .where(
        and(
          isNotNull(rides.clienteAppId),
          inArray(rides.status, ['PENDING', 'NOTIFIED', 'UNASSIGNED']),
          sql`${rides.createdAt} > now() - make_interval(mins => ${VENTANA_DE_AVALANCHA_MIN})`,
        ),
      );
    const buscando = (van?.n ?? 0) + cantidad;
    const cerrada = buscando > this.env.APP_CLIENTE_BUSCANDO_MAX;
    if (!cerrada && buscando <= AVISAR_A_LA_OFICINA) return;
    if (await this.cabe('avalancha', cerrada ? 'cerrada' : 'aviso', 1, 600)) {
      this.logger.warn({ buscando, cerrada }, 'Muchos taxis buscando a la vez por la aplicación del cliente');
      this.realtime.alertOffice({
        kind: 'app_cliente_llena',
        message: cerrada
          ? `Hay ${van?.n} taxis buscando pedidos por la aplicación del cliente. Revise que no sean falsos: por ahora no entran más por ahí.`
          : `Hay ${buscando} taxis buscando pedidos por la aplicación del cliente. Siguen entrando; revise que no sean falsos.`,
      });
    }
    if (cerrada) throw llena();
  }

  /** Los viajes pedidos desde este celular. `vivos`: solo los abiertos y los que acaban de cerrarse. */
  async viajes(cliente: ClientePrincipal, vivos: boolean): Promise<ViajeDelCliente[]> {
    if (cliente.celular === CELULAR_DE_MUESTRA) return this.viajesDeMuestra(await this.muestras(cliente.id), vivos);
    const filas = await this.consulta()
      .where(
        and(
          eq(rides.clienteAppId, cliente.id),
          vivos
            ? or(
                inArray(rides.status, OPEN_RIDE_STATUSES),
                sql`coalesce(${rides.finishedAt}, ${rides.updatedAt}) > now() - interval '30 minutes'`,
              )
            : undefined,
        ),
      )
      // Los de un mismo pedido nacen a la vez: el código los deja en su orden.
      .orderBy(desc(rides.createdAt), rides.code)
      .limit(vivos ? 20 : 60);
    return Promise.all(filas.map((f) => this.comoViaje(f)));
  }

  async cancelar(cliente: ClientePrincipal, rideId: string, motivo: string, ip: string): Promise<ViajeDelCliente[]> {
    if (cliente.celular === CELULAR_DE_MUESTRA) return this.cancelarDeMuestra(cliente, rideId);
    const [suya] = await this.db
      .select({ status: rides.status })
      .from(rides)
      .where(and(eq(rides.id, rideId), eq(rides.clienteAppId, cliente.id)))
      .limit(1);
    if (!suya) throw new AppError('NOT_FOUND', 'No encontramos ese viaje');
    // Tocó dos veces, o el sistema lo cerró antes: ya está como quería.
    if (suya.status === 'CANCELLED') return this.viajes(cliente, true);
    if (suya.status === 'IN_PROGRESS' || suya.status === 'COMPLETED') {
      throw new AppError('INVALID_TRANSITION', 'El viaje ya empezó y no se puede cancelar.');
    }
    await this.rides.cancel(rideId, motivo, this.actor(cliente, ip));
    // También la cuenta quien escucha las carreras; aquí se espera, para que la
    // aplicación ya sepa si con esta quedó suspendido.
    await this.suspension.anotar(rideId);
    return this.viajes(cliente, true);
  }

  /** Qué pasaría si cancela ese viaje ahora (27/12/2026): se le advierte antes, no después. */
  async antesDeCancelar(cliente: ClientePrincipal, rideId: string): Promise<AntesDeCancelar> {
    if (cliente.celular === CELULAR_DE_MUESTRA) return { lleva: 0, cuenta: false };
    const [suya] = await this.db
      .select({ pedidoEn: rides.createdAt, llegoEn: rides.arrivedAt })
      .from(rides)
      .where(and(eq(rides.id, rideId), eq(rides.clienteAppId, cliente.id)))
      .limit(1);
    if (!suya) throw new AppError('NOT_FOUND', 'No encontramos ese viaje');
    return this.suspension.antesDeCancelar(cliente, suya);
  }

  async compartido(enlace: string): Promise<ViajeCompartido> {
    const rideId = viajeDelEnlace(enlace, this.env.SESSION_SECRET);
    const [fila] = rideId ? await this.consulta().where(eq(rides.id, rideId)).limit(1) : [];
    if (rideId && !fila) {
      const muestra = await this.redis.get(redisKeys.clienteMuestraViaje(rideId));
      if (muestra) {
        const { etapa, taxi } = this.viajesDeMuestra([JSON.parse(muestra) as Muestra], false)[0]!;
        return { etapa, taxi };
      }
    }
    const cerrado = fila?.finishedAt?.getTime();
    if (!fila || (cerrado && Date.now() - cerrado > ENLACE_VIGENTE_MS)) {
      throw new AppError('NOT_FOUND', 'Este enlace ya no está disponible');
    }
    const { etapa, taxi } = await this.comoViaje(fila);
    return { etapa, taxi };
  }

  /* ------------------------------------------------- celular de muestra */

  private async muestras(clienteAppId: string): Promise<Muestra[]> {
    const guardadas = await this.redis.get(redisKeys.clienteMuestra(clienteAppId));
    return guardadas ? (JSON.parse(guardadas) as Muestra[]) : [];
  }

  private async guardarMuestras(clienteAppId: string, muestras: Muestra[]): Promise<void> {
    const varias = this.redis.multi().set(redisKeys.clienteMuestra(clienteAppId), JSON.stringify(muestras), 'EX', MUESTRA_VIGENTE_S);
    for (const m of muestras) varias.set(redisKeys.clienteMuestraViaje(m.id), JSON.stringify(m), 'EX', MUESTRA_VIGENTE_S);
    await varias.exec();
  }

  private viajesDeMuestra(muestras: Muestra[], vivos: boolean): ViajeDelCliente[] {
    const ahora = Date.now();
    return muestras
      .map((m) => viajeDeMuestra(m, ahora, enlaceDelViaje(m.id, this.env.SESSION_SECRET)))
      .filter((v) => !vivos || !v.cerradoEn || ahora - Date.parse(v.cerradoEn) < 30 * 60_000);
  }

  /** Se ve igual que un pedido de verdad, pero no crea ninguna carrera (27/12/2026). */
  private async pedirDeMuestra(cliente: ClientePrincipal, pedido: z.output<typeof pedidoDelClienteSchema>): Promise<ViajeDelCliente[]> {
    const antes = await this.muestras(cliente.id);
    const ahora = Date.now();
    if (antes.filter((m) => etapaViva(etapaDeMuestra(m, ahora))).length + pedido.cantidad > MAX_CARRERAS_ACTIVAS) {
      throw new AppError('MAX_ACTIVE_RIDES', `Puede tener hasta ${MAX_CARRERAS_ACTIVAS} taxis pedidos a la vez.`);
    }
    const nuevas = Array.from({ length: pedido.cantidad }, (): Muestra => ({
      id: uuidv7(),
      pedidoEn: ahora,
      direccion: pedido.direccion,
      indicacion: pedido.indicacion || null,
      punto: pedido.punto,
      medioPago: pedido.medioPago,
      servicio: pedido.servicio ?? null,
    }));
    const todas = [...nuevas, ...antes].slice(0, 20);
    await this.guardarMuestras(cliente.id, todas);
    return this.viajesDeMuestra(todas, true);
  }

  private async cancelarDeMuestra(cliente: ClientePrincipal, rideId: string): Promise<ViajeDelCliente[]> {
    const todas = await this.muestras(cliente.id);
    const suya = todas.find((m) => m.id === rideId);
    if (!suya) throw new AppError('NOT_FOUND', 'No encontramos ese viaje');
    const etapa = etapaDeMuestra(suya, Date.now());
    if (etapa === 'en_carrera' || etapa === 'terminado') {
      throw new AppError('INVALID_TRANSITION', 'El viaje ya empezó y no se puede cancelar.');
    }
    suya.canceladoEn ??= Date.now();
    await this.guardarMuestras(cliente.id, todas);
    return this.viajesDeMuestra(todas, true);
  }

  /* ------------------------------------------------------------ oficina */

  /** La oficina bloquea, o vuelve a dejar pedir, al celular que hizo esa carrera. */
  async bloquear(clienteAppId: string, bloqueado: boolean, actor: Actor): Promise<{ bloqueado: boolean }> {
    const [fila] = await this.db.select().from(clientesApp).where(eq(clientesApp.id, clienteAppId)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Ese cliente ya borró su cuenta de la aplicación');
    await this.db.transaction(async (tx) => {
      await tx
        .update(clientesApp)
        .set({ bloqueadoEn: bloqueado ? new Date() : null })
        .where(eq(clientesApp.instalacion, fila.instalacion));
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: bloqueado ? 'Bloqueó un celular en la aplicación del cliente' : 'Desbloqueó un celular en la aplicación del cliente',
          entity: 'customers',
          // Sin el número completo (16/12/2026): la bitácora no se puede borrar.
          entityId: clienteAppId,
          after: { bloqueado, telefono: enmascarar(fila.celular) },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
    return { bloqueado };
  }

  async estaBloqueado(clienteAppId: string): Promise<{ bloqueado: boolean; suspendidoHasta: string | null }> {
    const [fila] = await this.db.select().from(clientesApp).where(eq(clientesApp.id, clienteAppId)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Ese cliente ya borró su cuenta de la aplicación');
    const hasta = await this.suspension.hasta(fila);
    return { bloqueado: fila.bloqueadoEn !== null, suspendidoHasta: hasta?.toISOString() ?? null };
  }

  /** La oficina le quita la suspensión por cancelar seguido (27/12/2026). */
  async quitarSuspension(clienteAppId: string, actor: Actor): Promise<void> {
    const [fila] = await this.db.select().from(clientesApp).where(eq(clientesApp.id, clienteAppId)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Ese cliente ya borró su cuenta de la aplicación');
    await this.db.transaction(async (tx) => {
      await this.suspension.quitar(fila, tx as unknown as Database);
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: 'Quitó la suspensión de un cliente en la aplicación',
          entity: 'customers',
          entityId: clienteAppId,
          after: { telefono: enmascarar(fila.celular) },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
  }

  /* --------------------------------------------------------- por dentro */

  private async tieneTaxi(...cuentas: string[]): Promise<boolean> {
    const [viva] = await this.db
      .select({ id: rides.id })
      .from(rides)
      .where(and(inArray(rides.clienteAppId, cuentas), inArray(rides.status, OPEN_RIDE_STATUSES)))
      .limit(1);
    return Boolean(viva);
  }

  private consulta() {
    return this.db
      .select(CAMPOS)
      .from(rides)
      .leftJoin(drivers, eq(drivers.id, rides.driverId))
      .leftJoin(vehicles, eq(vehicles.id, rides.vehicleId))
      .$dynamic();
  }

  private async comoViaje(f: Awaited<ReturnType<ClienteService['consulta']>>[number]): Promise<ViajeDelCliente> {
    const etapa = etapaDelViaje(f.status, f.cancelCode);
    const punto = f.pickupLat != null && f.pickupLng != null ? { lat: f.pickupLat, lng: f.pickupLng } : null;
    const conTaxi = etapa === 'en_camino' || etapa === 'llego' || etapa === 'en_carrera';
    let taxi: TaxiDelViaje | null = null;
    if (f.driverId && etapa !== 'buscando') {
      // La ubicación del taxi solo mientras es el suyo: terminado el viaje, ya es asunto del conductor.
      const posicion = conTaxi ? await this.fleet.posicionParaElCliente(f.driverId).catch(() => null) : null;
      taxi = { movil: f.movil, placa: f.placa, conductor: f.conductor, posicion };
    }
    return {
      id: f.id,
      etapa,
      pedidoEn: f.createdAt.toISOString(),
      cerradoEn: etapaViva(etapa) ? null : (f.finishedAt ?? f.updatedAt).toISOString(),
      recogida: f.pickupText,
      indicacion: f.pickupReference,
      punto,
      medioPago: f.medioPago,
      servicio: f.servicio,
      taxi,
      minutos: etapa === 'en_camino' && taxi?.posicion && punto ? this.trayectos.medir(taxi.posicion, punto).etaMinutes : null,
      canceladoPor: f.cancelledBy,
      enlace: enlaceDelViaje(f.id, this.env.SESSION_SECRET),
    };
  }

  /**
   * Sin el nombre de la persona (16/12/2026): este nombre va al historial y a
   * la bitácora, que no se puede corregir, y si pide borrar sus datos se
   * quedaba ahí. Quién es se sabe por la carrera.
   */
  private actor(cliente: ClientePrincipal, ip: string): Actor {
    return { kind: 'customer', name: 'Aplicación', id: cliente.id, role: 'aplicación', ip };
  }

  /** Lo que se pregunta antes de cada llamada a Google: por celular, por red y de toda la aplicación al día. */
  private cupo(id: string, ip: string): () => Promise<boolean> {
    return async () => {
      if (!(await this.cabe('consultas', id, CONSULTAS_POR_DIA, 86_400))) return false;
      const lleno = !(await this.cabe('consultas-red', ip, Math.ceil(this.env.APP_CLIENTE_CONSULTAS_DIA * PARTE_DE_UNA_RED), 86_400))
        ? 'una red'
        : !(await this.cabe('consultas', 'todas', this.env.APP_CLIENTE_CONSULTAS_DIA, 86_400))
          ? 'toda la aplicación'
          : null;
      if (!lleno) return true;
      // Que quede dicho (27/12/2026): desde aquí la gente ve «Punto en el mapa» en vez de su dirección.
      if (await this.cabe('consultas-aviso', lleno, 1, 3600)) {
        this.logger.warn({ lleno }, 'Se acabó por hoy el cupo de consultas de direcciones de la aplicación del cliente');
      }
      return false;
    };
  }

  /** Cuenta un uso y dice si todavía cabe. Sin Redis no se frena a nadie. */
  private async cabe(que: string, id: string, tope: number, segundos: number, cuantos = 1): Promise<boolean> {
    try {
      // Resumido: una dirección de internet no queda escrita en Redis.
      const clave = redisKeys.clienteTope(que, sha256Hex(id).slice(0, 32));
      return (await contar(this.redis, clave, segundos, cuantos)) <= tope;
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo contar el uso de la aplicación del cliente');
      return true;
    }
  }
}
