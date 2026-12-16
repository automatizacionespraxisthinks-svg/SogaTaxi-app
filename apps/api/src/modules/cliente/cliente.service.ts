import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { uuidv7 } from 'uuidv7';
import type { z } from 'zod';
import {
  LINEA_APLICACION,
  OPEN_RIDE_STATUSES,
  etapaDelViaje,
  etapaViva,
  normalizarParaBuscar,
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
import { REDIS, redisKeys } from '../../redis/redis.module';
import { AuditService } from '../audit/audit.service';
import { FleetService } from '../fleet/fleet.service';
import { BarriosService } from '../pricing/barrios.service';
import { TrayectosService } from '../pricing/trayectos.service';
import { RidesService, type Actor } from '../rides/rides.service';
import { enmascarar } from '../rides/titulares.service';
import type { ClientePrincipal } from './cliente.guard';
import { enlaceDelViaje, viajeDelEnlace } from './enlace-del-viaje';

/** Pedidos por hora de un mismo celular. Nadie pide diez taxis en una hora. */
const PEDIDOS_POR_HORA = 10;
/** Cancelaciones en dos horas tras las que se le pide hablar con la oficina. */
const CANCELACIONES_EN_DOS_HORAS = 8;
/** Consultas de direcciones al día de un celular: cada una puede costar una consulta a Google. */
const CONSULTAS_POR_DIA = 100;
/** Cuánto tiempo después de terminado sigue abriendo el enlace compartido. */
const ENLACE_VIGENTE_MS = 2 * 3600_000;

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
  ) {}

  /* ------------------------------------------------------------- cuenta */

  async registrar(datos: z.output<typeof registroDelClienteSchema>): Promise<{ token: string; cuenta: CuentaDelCliente }> {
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

  async cuenta(cliente: { nombre: string; celular: string }): Promise<CuentaDelCliente> {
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
    return { nombre: cliente.nombre, celular: cliente.celular, oficina: { whatsapp, telefono } };
  }

  async cerrarSesion(id: string): Promise<void> {
    await this.db.update(clientesApp).set({ cerradoEn: new Date(), pushSubscription: null }).where(eq(clientesApp.id, id));
  }

  /**
   * «Borrar mi cuenta»: se van su nombre, su celular y la lista de viajes de
   * esta aplicación. Las carreras quedan en los registros de la empresa; como
   * el celular no está comprobado, borrar todo lo de ese número lo hace la
   * oficina (`TitularesService.suprimir`), que sí confirma quién lo pide.
   */
  async borrarCuenta(cliente: ClientePrincipal): Promise<void> {
    const [viva] = await this.db
      .select({ id: rides.id })
      .from(rides)
      .where(and(eq(rides.clienteAppId, cliente.id), inArray(rides.status, OPEN_RIDE_STATUSES)))
      .limit(1);
    if (viva) throw new AppError('VALIDATION_FAILED', 'Tiene un taxi en curso. Cuando termine, puede borrar su cuenta.');
    if (cliente.bloqueado) {
      // Sin sus datos, pero la fila sigue sosteniendo el bloqueo de ese celular.
      await this.db.update(rides).set({ clienteAppId: null }).where(eq(rides.clienteAppId, cliente.id));
      await this.db
        .update(clientesApp)
        .set({ nombre: '[borrado]', celular: '[borrado]', cerradoEn: new Date(), pushSubscription: null })
        .where(eq(clientesApp.id, cliente.id));
      return;
    }
    await this.db.delete(clientesApp).where(eq(clientesApp.id, cliente.id));
  }

  async guardarAvisos(id: string, suscripcion: object): Promise<void> {
    await this.db.update(clientesApp).set({ pushSubscription: JSON.stringify(suscripcion) }).where(eq(clientesApp.id, id));
  }

  /* -------------------------------------------------------- direcciones */

  /** Sitios del catálogo, barrios y direcciones que coinciden con lo que escribe. */
  async buscar(cliente: ClientePrincipal, texto: string): Promise<LugarEncontrado[]> {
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
      texto.length >= 5 &&
      (await this.cabe('consultas', cliente.id, CONSULTAS_POR_DIA, 86_400))
    ) {
      const hallada = await this.rides.ubicarParaLaOficina(texto);
      if (hallada) {
        const barrio = this.barrios.barrioDe(hallada.point);
        hallados.unshift({ nombre: texto, detalle: barrio ? `Barrio ${barrio}` : null, punto: hallada.point });
      }
    }
    return hallados;
  }

  /** Cómo se llama el punto donde dejó el mapa, y si hasta allá llega el servicio. */
  async direccionDe(
    cliente: ClientePrincipal,
    punto: Point,
  ): Promise<{ direccion: string | null; barrio: string | null; fuera: string | null }> {
    const barrio = this.barrios.barrioDe(punto);
    if (!(await this.cabe('consultas', cliente.id, CONSULTAS_POR_DIA, 86_400))) return { direccion: null, barrio, fuera: null };
    return { barrio, ...(await this.rides.direccionParaLaOficina(punto)) };
  }

  /* ------------------------------------------------------------- viajes */

  async pedir(cliente: ClientePrincipal, pedido: z.output<typeof pedidoDelClienteSchema>, ip: string): Promise<ViajeDelCliente[]> {
    if (cliente.bloqueado) {
      throw new AppError('CUSTOMER_BLOCKED', 'Desde este celular no se puede pedir por la aplicación. Comuníquese con la oficina.');
    }
    const [canceladas] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(rides)
      .where(
        and(
          eq(rides.clienteAppId, cliente.id),
          eq(rides.cancelledBy, 'customer'),
          sql`${rides.finishedAt} > now() - interval '2 hours'`,
        ),
      );
    if (
      (canceladas?.n ?? 0) >= CANCELACIONES_EN_DOS_HORAS ||
      !(await this.cabe('pedidos', cliente.id, PEDIDOS_POR_HORA, 3600))
    ) {
      throw new AppError('RATE_LIMITED', 'Ha pedido o cancelado muchos taxis seguidos. Para pedir otro, comuníquese con la oficina.');
    }

    /*
     * El celular no está comprobado: si ya es de un cliente con otro nombre,
     * ese nombre no se toca. El de la aplicación va en la nota, para que el
     * conductor pregunte por quien sí está esperando.
     */
    const [conocido] = await this.db
      .select({ nombre: customers.name })
      .from(customers)
      .where(eq(customers.phone, cliente.celular))
      .limit(1);
    const otroNombre = conocido?.nombre && normalizarParaBuscar(conocido.nombre) !== normalizarParaBuscar(cliente.nombre);

    await this.rides.create(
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
        consent: { version: 'app-2026-12', channel: 'aplicacion' },
      },
      this.actor(cliente, ip),
      { clienteAppId: cliente.id },
    );
    return this.viajes(cliente, true);
  }

  /** Los viajes pedidos desde este celular. `vivos`: solo los abiertos y los que acaban de cerrarse. */
  async viajes(cliente: ClientePrincipal, vivos: boolean): Promise<ViajeDelCliente[]> {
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
    return this.viajes(cliente, true);
  }

  async compartido(enlace: string): Promise<ViajeCompartido> {
    const rideId = viajeDelEnlace(enlace, this.env.SESSION_SECRET);
    const [fila] = rideId ? await this.consulta().where(eq(rides.id, rideId)).limit(1) : [];
    const cerrado = fila?.finishedAt?.getTime();
    if (!fila || (cerrado && Date.now() - cerrado > ENLACE_VIGENTE_MS)) {
      throw new AppError('NOT_FOUND', 'Este enlace ya no está disponible');
    }
    const { etapa, taxi } = await this.comoViaje(fila);
    return { etapa, taxi };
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

  async estaBloqueado(clienteAppId: string): Promise<{ bloqueado: boolean }> {
    const [fila] = await this.db
      .select({ en: clientesApp.bloqueadoEn })
      .from(clientesApp)
      .where(eq(clientesApp.id, clienteAppId))
      .limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Ese cliente ya borró su cuenta de la aplicación');
    return { bloqueado: fila.en !== null };
  }

  /* --------------------------------------------------------- por dentro */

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

  /** Cuenta un uso y dice si todavía cabe. Sin Redis no se frena a nadie. */
  private async cabe(que: string, id: string, tope: number, segundos: number): Promise<boolean> {
    try {
      const clave = redisKeys.clienteTope(que, id);
      const van = await this.redis.incr(clave);
      if (van === 1) await this.redis.expire(clave, segundos);
      return van <= tope;
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo contar el uso de la aplicación del cliente');
      return true;
    }
  }
}
