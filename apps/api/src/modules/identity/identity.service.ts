import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { and, eq, inArray, isNull, ne, or, gt, lt, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { DB, type Database } from '../../db/db.module';
import { apiKeys, driverDevices, driverShifts, drivers, rides, roles, sessions, userRecoveryCodes, users } from '../../db/schema';
import { AppError } from '../../common/problem';
import { contar } from '../../redis/contar';
import { REDIS } from '../../redis/redis.module';
import {
  decryptColumn,
  documentHash,
  encryptColumn,
  hashSecret,
  randomToken,
  sha256Hex,
  verifySecret,
} from '../../common/crypto';
import { base32Decode, generateTotpSecret, otpauthUri, verifyTotp } from '../../common/totp';
import { loadEnv } from '../../config/env';
import {
  ACTIVE_RIDE_STATUSES,
  esCodigoDeAcceso,
  evaluatePassword,
  finDeSuspension,
  normalizeLogin,
  permisosDelRol,
  sigueSuspendido,
  type Permiso,
} from '@tax/shared';
import { AuditService } from '../audit/audit.service';

/** Intentos fallidos antes de bloquear y cuánto dura el bloqueo. */
export const INTENTOS_POR_CELULAR = 5;
export const MINUTOS_DE_BLOQUEO = 15;

/**
 * A qué cuenta apunta lo que escribió el conductor, tal como lo busca
 * `loginDriver`: la cédula sin puntos ni espacios, o el código de conductor.
 * El bloqueo por intentos se cuenta sobre esto (03/12/2026): antes contaba lo
 * escrito, y «1.234.567», «1234567» y «1 234 567» eran tres contadores para la
 * misma cédula.
 */
export function claveDeAcceso(code: string): string {
  const digitos = code.replace(/\D/g, '');
  return digitos.length >= 5 ? digitos : code.trim();
}

/** Lo mismo para todo lo que falle al entrar al panel: no dice qué cuentas existen. */
export const MENSAJE_ACCESO_OFICINA = 'Correo o contraseña incorrectos';

export const INTENTOS_DE_USUARIO = 5;
/**
 * Tope de la cuenta de la oficina al entrar (24/12/2026), por encima del de
 * cada red (cinco, en el controlador). Con cinco para la cuenta entera,
 * cualquiera que supiera el usuario de un administrador lo dejaba por fuera
 * cada quince minutos desde cualquier parte.
 */
const TOPE_CUENTA_OFICINA = 25;
const claveDeConfirmacion = (userId: string) => `confirmar:oficina:${userId}`;
/**
 * Tope de la cuenta del conductor, por encima del de cada celular: solo
 * salta si alguien prueba PIN desde muchas redes a la vez.
 */
const TOPE_CUENTA_CONDUCTOR = 20;

/** Lo único que dice el acceso del conductor cuando no entra, sea cual sea la causa. */
export const MENSAJE_ACCESO_CONDUCTOR =
  'Cédula o código incorrectos. Tras varios intentos el acceso se pausa 15 minutos; si no tienes tu código, pídelo en la oficina.';

/**
 * El código de confirmación no valió y el fallo todavía no se contó: quien
 * llama lo cuenta con `contarCodigoFallido` cuando cierre su transacción.
 */
export class CodigoDeConfirmacionFallido extends AppError {
  constructor() {
    super('SECOND_FACTOR_INVALID', 'Código incorrecto o ya usado: espere el siguiente');
  }
}

/** Un hash Argon2 de nada, para que un código inexistente tarde lo mismo que uno real. */
let falso: Promise<string> | undefined;
function hashFalso(): Promise<string> {
  falso ??= hashSecret(`no-existe-${Math.random()}`);
  return falso;
}

export interface ApiPrincipal {
  kind: 'integration';
  id: string;
  name: string;
  scopes: string[];
}

export interface UserPrincipal {
  kind: 'user';
  id: string;
  name: string;
  /** Lo necesita el panel para juzgar una contraseña nueva igual que aquí. */
  email: string;
  /** Clave del rol (`administrador`, `operador` o uno creado en el panel). */
  role: string;
  roleName: string;
  /**
   * Se leen del rol en cada petición, no al entrar: un permiso que se quita
   * deja de servir en la siguiente, sin esperar a que caduque la sesión.
   */
  permissions: Permiso[];
  /** Si no, la sesión solo sirve para darlo de alta (§8.1). */
  totpEnabled: boolean;
  /**
   * Entró con una contraseña que generó otra persona. Hasta cambiarla, la
   * sesión solo sirve para eso (`AllowWithTemporaryPassword`).
   */
  mustChangePassword: boolean;
}

export interface DriverPrincipal {
  kind: 'driver';
  id: string;
  code: string;
  name: string;
  deviceId: string;
}

/**
 * Identidad y acceso (§8.1).
 *
 * Tres actores con mecanismos distintos y ninguna credencial compartida:
 *  - oficina: correo + contraseña Argon2id + TOTP, sesión en cookie;
 *  - conductor: código + placa + PIN, con el dispositivo registrado;
 *  - integración: clave de API con ámbitos, solo desde la red interna.
 */
@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    // Por token explícito: `tsx`, con el que corren los comandos de `cli/`,
    // no emite los metadatos de tipos que Nest usa para inyectar.
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** A quién avisarle que a alguien se le cerraron las sesiones: los paneles abiertos se cortan ya. */
  alCerrarSesiones?: (userId: string) => void;

  /* -------------------------------------------------------- claves de API */

  /**
   * Las claves tienen la forma `tax_<prefijo-hex>_<secreto>`. El prefijo
   * permite encontrar la fila sin verificar Argon2 contra toda la tabla, que
   * es lo que convertiría esto en una denegación de servicio trivial.
   *
   * El prefijo es hexadecimal a propósito: el secreto va en base64url, cuyo
   * alfabeto incluye `_`, así que solo se puede partir por los dos primeros
   * separadores y el resto es el secreto entero.
   */
  async verifyApiKey(presented: string): Promise<ApiPrincipal | null> {
    const match = /^tax_([0-9a-f]{8})_(.+)$/.exec(presented);
    if (!match) return null;
    const [, prefix, secret] = match as unknown as [string, string, string];

    const [row] = await this.db
      .select()
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.prefix, prefix),
          isNull(apiKeys.revokedAt),
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, new Date())),
        ),
      )
      .limit(1);

    if (!row) return null;
    if (!(await verifySecret(row.keyHash, secret))) return null;

    // No se espera a que termine: marcar el uso no puede frenar la petición.
    void this.db
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, row.id))
      .catch((error: unknown) => this.logger.warn({ err: error }, 'No se pudo marcar el uso de la clave'));

    return { kind: 'integration', id: row.id, name: row.name, scopes: row.scopes };
  }

  /* ---------------------------------------------------------- conductores */

  /**
   * Acceso del conductor: código + PIN (§8.1).
   *
   * El código circula entre compañeros, así que el PIN es lo único que de
   * verdad autentica. Se bloquea a los cinco intentos y siempre se responde
   * lo mismo, para no revelar si el código existe.
   *
   * La placa salió del acceso el 17/11/2026: aquí solo se comprobaba que
   * tuviera cinco letras, y el carro de verdad se elige al abrir el turno,
   * porque un conductor maneja varios carros y un carro varios conductores.
   * El acceso dice QUIÉN es; el turno, en QUÉ carro va.
   */
  private async conductorQueEntra(code: string): Promise<typeof drivers.$inferSelect | undefined> {
    /*
     * Se entra con la cédula (02/12/2026). Se busca por su huella —la cédula
     * va cifrada—, y solo quien todavía no la tiene cargada entra con su
     * código de conductor: si no, el código de un compañero, que todos
     * conocen, seguiría sirviendo de usuario.
     */
    const digitos = code.replace(/\D/g, '');
    const [porCedula] = digitos.length >= 5
      ? await this.db
          .select()
          .from(drivers)
          .where(and(eq(drivers.documentHash, documentHash(loadEnv().ENCRYPTION_KEY, digitos)), eq(drivers.active, true)))
          .limit(1)
      : [];
    const [porCodigo] = porCedula
      ? []
      : await this.db
          .select()
          .from(drivers)
          .where(and(eq(drivers.code, code.trim()), eq(drivers.active, true), isNull(drivers.documentHash)))
          .limit(1);
    return porCedula ?? porCodigo;
  }

  /**
   * Un resumen de la clave que vale hoy para esa cuenta (24/12/2026). Va en el
   * nombre del contador de intentos por red: al darle una clave nueva desde la
   * oficina o el servidor, la cuenta empieza de cero. Antes la nueva seguía
   * diciendo «incorrecta» hasta quince minutos, como si no sirviera.
   */
  async resumenDeLaClave(quien: 'conductor' | 'oficina', cuenta: string): Promise<string> {
    if (quien === 'conductor') return sha256Hex((await this.conductorQueEntra(cuenta))?.pinHash ?? '');
    const [user] = await this.db
      .select({ clave: users.passwordHash, conFactor: users.totpEnabled })
      .from(users)
      .where(and(eq(users.email, normalizeLogin(cuenta)), eq(users.active, true)))
      .limit(1);
    return sha256Hex(user ? `${user.clave}|${user.conFactor}` : '');
  }

  async loginDriver(
    code: string,
    pin: string,
    deviceLabel: string,
    installId?: string,
    appVersion?: number,
  ): Promise<{
    driver: DriverPrincipal;
    refreshToken: string;
    /** Sesiones que este acceso cerró en otros celulares, para cortar su socket. */
    sesionesCerradas: { driverId: string; deviceId: string; motivo: string }[];
  }> {
    const driver = await this.conductorQueEntra(code);

    /*
     * Siempre la misma respuesta y el mismo tiempo (17/11/2026).
     *
     * Antes, un código que no existía respondía al instante y uno bloqueado
     * decía «bloqueado»: así se sabía qué códigos existen, y con cinco PIN
     * malos por código se podía bloquear a toda la flota a propósito. Ahora
     * un código que no existe pasa igual por Argon2, y uno bloqueado no dice
     * que lo está. El bloqueo por celular y red (5 intentos, 15 minutos) lo
     * lleva el controlador; aquí queda el de la cuenta, con un tope más alto,
     * para frenar un ataque repartido entre muchas redes.
     */
    const invalid = new AppError('UNAUTHORIZED', MENSAJE_ACCESO_CONDUCTOR);
    if (!driver) {
      await verifySecret(await hashFalso(), pin);
      throw invalid;
    }

    /*
     * El intento se reserva ANTES de verificar (03/12/2026). Antes se miraba
     * `lockedUntil` en lo leído y se sumaba después de Argon2: una ráfaga de N
     * peticiones a la vez leía todas «no bloqueada» y probaba N PIN, por encima
     * del tope. Ahora se suma en una sola sentencia condicionada a que la
     * cuenta no esté bloqueada: la que no encuentra fila, se rechaza.
     */
    const [reservado] = await this.db
      .update(drivers)
      .set({
        // Con el bloqueo vencido se empieza de cero, como en la oficina.
        failedAttempts: sql`case when ${drivers.lockedUntil} <= now() then 1 else ${drivers.failedAttempts} + 1 end`,
        lockedUntil: sql`case when (case when ${drivers.lockedUntil} <= now() then 1 else ${drivers.failedAttempts} + 1 end) >= ${TOPE_CUENTA_CONDUCTOR}
                             then now() + make_interval(mins => ${MINUTOS_DE_BLOQUEO})
                             when ${drivers.lockedUntil} <= now() then null
                             else ${drivers.lockedUntil} end`,
      })
      .where(and(eq(drivers.id, driver.id), or(isNull(drivers.lockedUntil), sql`${drivers.lockedUntil} <= now()`)))
      .returning({ id: drivers.id });
    if (!reservado) {
      // Bloqueada: la misma respuesta y el mismo tiempo que un PIN malo.
      await verifySecret(await hashFalso(), pin);
      throw invalid;
    }

    // Seis caracteres o nada: el PIN viejo de cuatro dígitos ya no entra,
    // aunque sea el correcto. Pasa igual por Argon2, para tardar lo mismo.
    const ok = (await verifySecret(driver.pinHash, pin)) && esCodigoDeAcceso(pin);
    // El intento ya quedó contado arriba.
    if (!ok) throw invalid;

    // Después del PIN y no antes: decir «suspendido» a quien no lo tiene
    // revelaría que el código existe. Con el PIN correcto, en cambio, se le
    // dice hasta cuándo; un «PIN incorrecto» lo mandaría a pedir otro.
    if (sigueSuspendido(driver.suspendidoHasta)) {
      // El PIN era el correcto: el intento reservado no cuenta como fallo.
      await this.db.update(drivers).set({ failedAttempts: 0, lockedUntil: null }).where(eq(drivers.id, driver.id));
      throw new AppError(
        'DRIVER_SUSPENDED',
        `Estás suspendido hasta el ${finDeSuspension(driver.suspendidoHasta!)}; para cualquier duda, llama a la oficina.`,
      );
    }

    const refreshToken = randomToken(32);
    let deviceId = uuidv7();
    const sesionesCerradas: { driverId: string; deviceId: string; motivo: string }[] = [];

    await this.db.transaction(async (tx) => {
      await tx
        .update(drivers)
        .set({ failedAttempts: 0, lockedUntil: null })
        .where(eq(drivers.id, driver.id));

      // El mismo celular reutiliza su fila en vez de crear una nueva. Si no,
      // cada acceso dejaría un dispositivo vivo más y el conductor recibiría
      // la misma oferta repetida, una vez por acceso.
      const [existing] = installId
        ? await tx
            .select({ id: driverDevices.id })
            .from(driverDevices)
            .where(
              and(
                eq(driverDevices.driverId, driver.id),
                eq(driverDevices.installId, installId),
                isNull(driverDevices.revokedAt),
              ),
            )
            .limit(1)
        : [];

      if (existing) {
        deviceId = existing.id;
        // El token anterior deja de valer al sobrescribir el hash. La
        // suscripción de push se conserva: es el mismo navegador y sigue
        // siendo válida.
        await tx
          .update(driverDevices)
          .set({
            label: deviceLabel,
            refreshTokenHash: sha256Hex(refreshToken),
            appVersion: appVersion ?? null,
            lastSeenAt: new Date(),
            loginAt: new Date(),
          })
          .where(eq(driverDevices.id, deviceId));
      } else {
        await tx.insert(driverDevices).values({
          id: deviceId,
          driverId: driver.id,
          installId: installId ?? null,
          label: deviceLabel,
          refreshTokenHash: sha256Hex(refreshToken),
          appVersion: appVersion ?? null,
          lastSeenAt: new Date(),
        });
      }

      /*
       * Un celular, un conductor a la vez.
       *
       * Si este celular estaba a nombre de otro conductor (el carro lo
       * manejan dos con el mismo teléfono), su sesión aquí se revoca y su
       * suscripción de push se borra: si no, al de antes le seguirían
       * llegando ofertas al teléfono que ahora tiene el compañero.
       */
      if (installId) {
        const ajenos = await tx
          .update(driverDevices)
          .set({ revokedAt: new Date(), pushSubscription: null })
          .where(
            and(
              eq(driverDevices.installId, installId),
              ne(driverDevices.driverId, driver.id),
              isNull(driverDevices.revokedAt),
            ),
          )
          .returning({ id: driverDevices.id, driverId: driverDevices.driverId });
        for (const fila of ajenos) {
          sesionesCerradas.push({
            driverId: fila.driverId,
            deviceId: fila.id,
            motivo: `${driver.name} entró en este celular. Tu sesión aquí quedó cerrada.`,
          });
        }
      }

      /*
       * Un conductor, un celular activo (17/11/2026).
       *
       * Como WhatsApp: entrar en otro teléfono cierra la sesión del anterior
       * y le borra el push. Antes un conductor podía quedar activo en varios
       * a la vez: las ofertas le llegaban a todos, y quien conociera su PIN
       * podía usar su cuenta en otro teléfono sin que él se enterara. Esto
       * también retira las filas sin identificador que dejaba una versión
       * vieja de la aplicación, una por acceso.
       */
      const anteriores = await tx
        .update(driverDevices)
        .set({ revokedAt: new Date(), pushSubscription: null })
        .where(
          and(
            eq(driverDevices.driverId, driver.id),
            ne(driverDevices.id, deviceId),
            isNull(driverDevices.revokedAt),
          ),
        )
        .returning({ id: driverDevices.id });
      for (const fila of anteriores) {
        sesionesCerradas.push({
          driverId: driver.id,
          deviceId: fila.id,
          motivo: 'Entraste en otro celular. Aquí la sesión quedó cerrada.',
        });
      }
    });

    return {
      driver: {
        kind: 'driver',
        id: driver.id,
        code: driver.code,
        name: driver.name,
        deviceId,
      },
      refreshToken,
      sesionesCerradas,
    };
  }

  /** Resuelve el principal de un refresh token de conductor. */
  async resolveDriverToken(token: string): Promise<DriverPrincipal | null> {
    const dias = loadEnv().DRIVER_SESSION_IDLE_DAYS;
    const [row] = await this.db
      .select({
        deviceId: driverDevices.id,
        driverId: drivers.id,
        code: drivers.code,
        name: drivers.name,
        active: drivers.active,
        suspendidoHasta: drivers.suspendidoHasta,
        /*
         * Quince días sin abrir turno (02/12/2026). Cuenta desde lo último
         * que pasó: que entró con su código en este celular o que tuvo un
         * turno (uno abierto es «ahora»). El que trabaja a diario no lo nota;
         * el celular que quedó guardado en un cajón deja de tener acceso.
         */
        vencida: sql<boolean>`greatest(
            ${driverDevices.loginAt},
            coalesce((select coalesce(s.ended_at, now()) from driver_shifts s where s.driver_id = ${drivers.id} order by s.started_at desc limit 1), ${driverDevices.loginAt})
          ) < now() - make_interval(days => ${dias})`,
      })
      .from(driverDevices)
      .innerJoin(drivers, eq(drivers.id, driverDevices.driverId))
      .where(
        and(eq(driverDevices.refreshTokenHash, sha256Hex(token)), isNull(driverDevices.revokedAt)),
      )
      .limit(1);

    if (!row) return null;
    if (row.vencida) {
      const [cerrada] = await this.db
        .update(driverDevices)
        .set({ revokedAt: new Date(), expiredAt: new Date(), pushSubscription: null })
        .where(and(eq(driverDevices.id, row.deviceId), isNull(driverDevices.revokedAt)))
        .returning({ id: driverDevices.id });
      if (cerrada) {
        await this.audit.record({
          actorName: 'Sistema',
          role: 'sistema',
          action: `Cerró la sesión de un conductor por ${dias} días sin abrir turno`,
          entity: 'drivers',
          entityId: row.code,
        });
      }
      return null;
    }
    return this.conductorSiPuedeEntrar(row);
  }

  /** Si este token es de una sesión que se cerró sola por falta de uso. */
  async sesionVencidaDelToken(token: string): Promise<boolean> {
    const [row] = await this.db
      .select({ expiredAt: driverDevices.expiredAt })
      .from(driverDevices)
      .where(eq(driverDevices.refreshTokenHash, sha256Hex(token)))
      .limit(1);
    return Boolean(row?.expiredAt);
  }

  /**
   * Hasta cuándo está suspendido el dueño de este token, si lo está
   * (27/11/2026). El guardia lo usa para decirle «está suspendido hasta las
   * 3:45» en vez de «sesión inválida»: con una sanción de media hora, el
   * conductor tiene que saber que es cosa de esperar y no de llamar.
   */
  async suspensionDelToken(token: string): Promise<Date | null> {
    const [row] = await this.db
      .select({ hasta: drivers.suspendidoHasta, active: drivers.active })
      .from(driverDevices)
      .innerJoin(drivers, eq(drivers.id, driverDevices.driverId))
      .where(and(eq(driverDevices.refreshTokenHash, sha256Hex(token)), isNull(driverDevices.revokedAt)))
      .limit(1);
    return row?.active && row.hasta && sigueSuspendido(row.hasta) ? row.hasta : null;
  }

  private async conductorSiPuedeEntrar(row: {
    driverId: string;
    code: string;
    name: string;
    deviceId: string;
    suspendidoHasta: Date | null;
    active?: boolean;
  }): Promise<DriverPrincipal | null> {
    /*
     * Un suspendido queda fuera de la PWA, salvo que tenga una carrera
     * andando: se la deja terminar, porque cortarle el acceso dejaría al
     * pasajero a mitad de camino y la carrera abierta para siempre. Al
     * cerrarla se le cierra también el turno, y la siguiente petición ya no
     * pasa. Solo se consulta para los suspendidos, que son pocos.
     */
    // Lo mismo con el que la oficina desactivó (02/12/2026): antes quedaba
    // fuera al instante y su carrera en curso no la podía cerrar nadie.
    if (row.active === false || sigueSuspendido(row.suspendidoHasta)) {
      const [enCarrera] = await this.db
        .select({ id: rides.id })
        .from(rides)
        .where(and(eq(rides.driverId, row.driverId), inArray(rides.status, ACTIVE_RIDE_STATUSES)))
        .limit(1);
      /*
       * La sanción automática por cancelar (03/12/2026) deja el turno abierto
       * y en pausa: la aplicación sigue entrando para mostrar «vuelves a las
       * …» y seguir mandando la ubicación. No puede aceptar ofertas ni salir
       * de la pausa hasta la hora. La suspensión de la oficina cierra el
       * turno, así que con ella no hay turno abierto y queda fuera.
       */
      const [turno] =
        enCarrera || row.active === false
          ? []
          : await this.db
              .select({ id: driverShifts.id })
              .from(driverShifts)
              .where(and(eq(driverShifts.driverId, row.driverId), isNull(driverShifts.endedAt)))
              .limit(1);
      if (!enCarrera && !turno) return null;
    }

    return {
      kind: 'driver',
      id: row.driverId,
      code: row.code,
      name: row.name,
      deviceId: row.deviceId,
    };
  }

  /* ------------------------------------------------------ Web Push */

  /**
   * Guarda la suscripción de push del dispositivo.
   *
   * Va en `driver_devices` y no en `drivers` porque un conductor puede tener
   * más de un celular, y porque revocar el dispositivo debe llevarse también
   * su canal de avisos: si no, un teléfono perdido seguiría recibiendo las
   * carreras de su dueño.
   */
  async savePushSubscription(deviceId: string, subscription: unknown): Promise<void> {
    await this.db
      .update(driverDevices)
      .set({ pushSubscription: JSON.stringify(subscription), lastSeenAt: new Date() })
      .where(eq(driverDevices.id, deviceId));
  }

  /**
   * Los códigos y contraseñas malos de quien YA entró, aparte de los fallos al
   * entrar (24/12/2026). Compartían contador: con cinco claves malas de
   * cualquiera, al dueño de la cuenta se le cerraba todo al primer código mal
   * escrito. Devuelve cuántos lleva en estos quince minutos.
   */
  private sumarFalloConSesion(userId: string): Promise<number> {
    return contar(this.redis, claveDeConfirmacion(userId), MINUTOS_DE_BLOQUEO * 60);
  }

  /**
   * Reserva un intento ANTES de verificar la contraseña (03/12/2026). Suma en
   * una sola sentencia y solo si la cuenta no está bloqueada; devuelve cuántos
   * lleva, o `null` si está bloqueada. Antes se miraba el bloqueo en lo leído
   * y se sumaba después de Argon2: N peticiones a la vez leían todas «no
   * bloqueada» y probaban N contraseñas, por encima del tope de cinco.
   */
  private reservarIntentoDeUsuario(userId: string): Promise<number | null> {
    return this.sumarIntentoDeUsuario(userId, true);
  }

  /**
   * Devuelve el intento reservado cuando la contraseña resultó correcta pero
   * el acceso sigue (falta el segundo factor, o la temporal caducó). Si no, el
   * paso normal —contraseña, y luego el código en otra petición— dejaría un
   * fallo en cada acceso. No se pone en cero: así, quien sabe la contraseña
   * no limpia los fallos del segundo factor con cada intento. Si fue esta
   * reserva la que llegó al tope, el bloqueo se quita: el intento era bueno.
   */
  private async devolverIntentoDeUsuario(userId: string): Promise<void> {
    await this.db
      .update(users)
      .set({
        failedAttempts: sql`greatest(${users.failedAttempts} - 1, 0)`,
        lockedUntil: sql`case when ${users.failedAttempts} - 1 >= ${TOPE_CUENTA_OFICINA} then ${users.lockedUntil} else null end`,
      })
      .where(eq(users.id, userId));
  }

  private async sumarIntentoDeUsuario(userId: string, soloSiNoBloqueada: boolean): Promise<number | null> {
    const [fila] = await this.db
      .update(users)
      .set({
        // Con el bloqueo ya vencido se empieza de cero (03/12/2026). Antes el
        // contador seguía en el tope y un solo error volvía a bloquear 15
        // minutos: con una petición cada cuarto de hora, cualquiera dejaba a
        // una operadora fuera todo el día.
        failedAttempts: sql`case when ${users.lockedUntil} <= now() then 1 else ${users.failedAttempts} + 1 end`,
        lockedUntil: sql`case when (case when ${users.lockedUntil} <= now() then 1 else ${users.failedAttempts} + 1 end) >= ${TOPE_CUENTA_OFICINA}
                             then now() + make_interval(mins => ${MINUTOS_DE_BLOQUEO})
                             when ${users.lockedUntil} <= now() then null
                             else ${users.lockedUntil} end`,
      })
      .where(
        soloSiNoBloqueada
          ? and(eq(users.id, userId), or(isNull(users.lockedUntil), sql`${users.lockedUntil} <= now()`))
          : eq(users.id, userId),
      )
      .returning({ intentos: users.failedAttempts });
    return fila ? fila.intentos : null;
  }

  /**
   * El conductor sale de este celular («Cambiar de conductor»): la sesión
   * deja de valer y el push se borra, para que no le lleguen ofertas a un
   * teléfono que ya tiene otro.
   */
  async revocarDispositivo(deviceId: string): Promise<void> {
    await this.db
      .update(driverDevices)
      .set({ revokedAt: new Date(), pushSubscription: null })
      .where(eq(driverDevices.id, deviceId));
  }

  async clearPushSubscription(deviceId: string): Promise<void> {
    await this.db
      .update(driverDevices)
      .set({ pushSubscription: null })
      .where(eq(driverDevices.id, deviceId));
  }

  /** Dispositivos vivos de un conductor con push configurado. */
  async pushTargetsFor(driverId: string): Promise<{ deviceId: string; subscription: string }[]> {
    const rows = await this.db
      .select({ deviceId: driverDevices.id, subscription: driverDevices.pushSubscription })
      .from(driverDevices)
      .where(and(eq(driverDevices.driverId, driverId), isNull(driverDevices.revokedAt)));

    return rows
      .filter((row): row is { deviceId: string; subscription: string } => Boolean(row.subscription))
      .map((row) => ({ deviceId: row.deviceId, subscription: row.subscription }));
  }

  /** La oficina revoca un celular perdido (§8.1). */
  async revokeDevice(deviceId: string): Promise<void> {
    await this.db
      .update(driverDevices)
      .set({ revokedAt: new Date() })
      .where(eq(driverDevices.id, deviceId));
  }

  /* -------------------------------------------------------------- oficina */

  async loginUser(
    email: string,
    password: string,
    secondFactor?: string,
    ip?: string,
    userAgent?: string,
  ): Promise<{ user: UserPrincipal; token: string; expiresAt: Date }> {
    const env = loadEnv();
    const [fila] = await this.db
      .select({ user: users, rol: roles })
      .from(users)
      .innerJoin(roles, eq(roles.key, users.role))
      .where(and(eq(users.email, normalizeLogin(email)), eq(users.active, true)))
      .limit(1);

    const invalid = new AppError('UNAUTHORIZED', MENSAJE_ACCESO_OFICINA);
    if (!fila) {
      // El mismo tiempo que con un usuario real: no se delata cuál existe.
      await verifySecret(await hashFalso(), password);
      throw invalid;
    }
    const user = fila.user;

    /*
     * El intento se reserva antes de verificar (03/12/2026): ver
     * `reservarIntentoDeUsuario`. Y una cuenta bloqueada responde lo mismo
     * que una contraseña mala, después de pasar por Argon2: «Cuenta
     * bloqueada», y al instante, delataba qué correos existen.
     */
    if ((await this.reservarIntentoDeUsuario(user.id)) === null) {
      await verifySecret(await hashFalso(), password);
      throw invalid;
    }

    // Si es mala, el intento ya quedó contado arriba.
    if (!(await verifySecret(user.passwordHash, password))) throw invalid;
    // Buena: el intento no cuenta. Al abrir la sesión el contador vuelve a cero.
    await this.devolverIntentoDeUsuario(user.id);

    // Después de comprobarla, no antes: decir «caducó» a quien no la sabe
    // revelaría que la cuenta existe y que tiene una temporal pendiente.
    if (user.tempPasswordExpiresAt && user.tempPasswordExpiresAt <= new Date()) {
      throw new AppError(
        'TEMP_PASSWORD_EXPIRED',
        'La contraseña temporal caducó: pida otra a un administrador',
      );
    }

    /*
     * Segundo factor (§8.1). Solo se exige si está activo: una cuenta recién
     * creada tiene que poder entrar una vez para darlo de alta, y el guardia
     * de sesión se encarga de que esa sesión no sirva para nada más.
     */
    let usedCounter: number | undefined;
    let usedRecoveryCodeId: string | undefined;

    if (user.totpEnabled) {
      if (!secondFactor) {
        throw new AppError('TOTP_REQUIRED', 'Escriba el código de su aplicación de autenticación');
      }

      const check = await this.checkSecondFactor(user, secondFactor);
      if (!check.ok) {
        // Un código fallido cuenta igual que una contraseña fallida: seis
        // dígitos son uno entre un millón, pero mil intentos son gratis.
        await this.sumarIntentoDeUsuario(user.id, false);
        throw new AppError('TOTP_INVALID', 'Código incorrecto o ya usado');
      }

      usedCounter = check.counter;
      usedRecoveryCodeId = check.recoveryCodeId;
    }

    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600_000);

    await this.db.transaction(async (tx) => {
      /*
       * Quemar el código va en la misma transacción que abrir la sesión y
       * con una condición (25/11/2026). Antes se escribía sin mirar: dos
       * accesos a la vez con el mismo código pasaban los dos la comprobación
       * de arriba y los dos entraban. Ahora solo uno encuentra el contador
       * todavía por debajo (o el código de respaldo todavía sin usar); el
       * otro no cambia ninguna fila y se rechaza.
       */
      const actualizado = await tx
        .update(users)
        .set({
          failedAttempts: 0,
          lockedUntil: null,
          lastLoginAt: new Date(),
          ...(usedCounter != null ? { totpLastCounter: usedCounter } : {}),
        })
        .where(
          usedCounter != null
            ? and(eq(users.id, user.id), or(isNull(users.totpLastCounter), lt(users.totpLastCounter, usedCounter)))
            : eq(users.id, user.id),
        )
        .returning({ id: users.id });
      if (actualizado.length === 0) throw new AppError('TOTP_INVALID', 'Código incorrecto o ya usado');

      if (usedRecoveryCodeId) {
        const gastado = await tx
          .update(userRecoveryCodes)
          .set({ usedAt: new Date() })
          .where(and(eq(userRecoveryCodes.id, usedRecoveryCodeId), isNull(userRecoveryCodes.usedAt)))
          .returning({ id: userRecoveryCodes.id });
        if (gastado.length === 0) throw new AppError('TOTP_INVALID', 'Código incorrecto o ya usado');
      }

      await tx.insert(sessions).values({
        id: uuidv7(),
        userId: user.id,
        tokenHash: sha256Hex(token),
        ip,
        userAgent,
        expiresAt,
      });
    });

    // Entró bien: los códigos que falló antes con la sesión abierta ya no
    // cuentan. Sin esto, con la temporal recién puesta no la podía cambiar.
    await this.redis.del(claveDeConfirmacion(user.id));

    if (usedRecoveryCodeId) {
      this.logger.warn(
        { userId: user.id },
        'Acceso con código de respaldo: el operador perdió su teléfono',
      );
    }

    return {
      user: {
        kind: 'user',
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        roleName: fila.rol.name,
        permissions: permisosDelRol(fila.rol),
        totpEnabled: user.totpEnabled,
        mustChangePassword: user.tempPasswordExpiresAt !== null,
      },
      token,
      expiresAt,
    };
  }

  /** Credenciales vistas válidas hace poco, por su resumen (ver `credencialVigente`). */
  private readonly vigentes = new Map<string, number>();

  /**
   * Si un token de conductor o una cookie de sesión existen y siguen vivos,
   * para el límite de tasa (03/12/2026): solo una credencial de verdad tiene
   * cupo propio. Antes cualquier valor inventado abría un cubo nuevo y así se
   * esquivaba el tope por IP. Una consulta por índice, sin efectos; las
   * válidas se recuerdan un minuto para no duplicar consultas en cada
   * posición. La guarda de cada ruta sigue decidiendo lo demás.
   */
  async credencialVigente(tipo: 'token' | 'sesion' | 'clave', valor: string): Promise<boolean> {
    const clave = `${tipo}:${sha256Hex(valor)}`;
    const ahora = Date.now();
    const hasta = this.vigentes.get(clave);
    if (hasta && hasta > ahora) return true;
    const filas =
      // De una clave de API llega solo el prefijo: el secreto se comprueba
      // con Argon2 en la guarda, y eso no va en cada petición.
      tipo === 'clave'
        ? await this.db.execute(
            sql`select 1 from api_keys where prefix = ${valor} and revoked_at is null and (expires_at is null or expires_at > now()) limit 1`,
          )
        : tipo === 'token'
        ? await this.db.execute(
            sql`select 1 from driver_devices where refresh_token_hash = ${sha256Hex(valor)} and revoked_at is null
                union all
                select 1 from clientes_app where token_hash = ${sha256Hex(valor)} and cerrado_en is null limit 1`,
          )
        : await this.db.execute(
            sql`select 1 from sessions where token_hash = ${sha256Hex(valor)} and revoked_at is null and expires_at > now() limit 1`,
          );
    if (!filas.rows.length) return false;
    if (this.vigentes.size > 5000) this.vigentes.clear();
    this.vigentes.set(clave, ahora + 60_000);
    return true;
  }

  async resolveSession(token: string): Promise<UserPrincipal | null> {
    const [row] = await this.db
      .select({
        userId: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        roleName: roles.name,
        rolePermissions: roles.permissions,
        active: users.active,
        totpEnabled: users.totpEnabled,
        tempPasswordExpiresAt: users.tempPasswordExpiresAt,
        expiresAt: sessions.expiresAt,
        revokedAt: sessions.revokedAt,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .innerJoin(roles, eq(roles.key, users.role))
      .where(eq(sessions.tokenHash, sha256Hex(token)))
      .limit(1);

    if (!row || !row.active || row.revokedAt || row.expiresAt <= new Date()) return null;
    return {
      kind: 'user',
      id: row.userId,
      name: row.name,
      email: row.email,
      role: row.role,
      roleName: row.roleName,
      permissions: permisosDelRol({ key: row.role, permissions: row.rolePermissions }),
      totpEnabled: row.totpEnabled,
      mustChangePassword: row.tempPasswordExpiresAt !== null,
    };
  }

  /** Cierra esa sesión y devuelve de quién era. */
  async logout(token: string): Promise<string | null> {
    const [cerrada] = await this.db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(eq(sessions.tokenHash, sha256Hex(token)))
      .returning({ userId: sessions.userId });
    return cerrada?.userId ?? null;
  }

  /* ------------------------------------------------- segundo factor --- */

  /**
   * Arranca el alta: genera el secreto y lo guarda cifrado, todavía inactivo.
   *
   * Se devuelve en claro una sola vez, que es cuando el teléfono lo escanea.
   * Queda inactivo a propósito: si se activara aquí, un QR mal escaneado
   * dejaría al operador fuera de su propio panel sin forma de volver.
   */
  async startTotpEnrollment(userId: string): Promise<{ secret: string; uri: string }> {
    const env = loadEnv();
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError('NOT_FOUND', 'El usuario no existe');

    if (user.totpEnabled) {
      throw new AppError('FORBIDDEN', 'El segundo factor ya está activo en esta cuenta');
    }

    const secret = generateTotpSecret();
    await this.db
      .update(users)
      .set({ totpSecretEncrypted: encryptColumn(env.ENCRYPTION_KEY, secret) })
      .where(eq(users.id, userId));

    return { secret, uri: otpauthUri(user.email, secret) };
  }

  /**
   * Confirma el alta con un código del teléfono y entrega los de respaldo.
   *
   * Los códigos se devuelven una sola vez: en la base solo queda su hash, así
   * que no hay forma de volver a enseñarlos. Es incómodo a propósito.
   */
  async activateTotp(userId: string, code: string): Promise<string[]> {
    const env = loadEnv();
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError('NOT_FOUND', 'El usuario no existe');

    if (user.totpEnabled) {
      throw new AppError('FORBIDDEN', 'El segundo factor ya está activo en esta cuenta');
    }
    if (!user.totpSecretEncrypted) {
      throw new AppError('TOTP_SETUP_REQUIRED', 'Primero hay que generar el secreto');
    }

    const secret = base32Decode(decryptColumn(env.ENCRYPTION_KEY, user.totpSecretEncrypted));
    const check = verifyTotp(secret, code);
    if (!check.valid) {
      throw new AppError('TOTP_INVALID', 'El código no coincide: revise la hora del teléfono');
    }

    const codes = Array.from({ length: 10 }, () => recoveryCode());
    const hashed = await Promise.all(codes.map((plain) => hashSecret(plain)));

    await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ totpEnabled: true, totpLastCounter: check.counter ?? null })
        .where(eq(users.id, userId));

      // Un alta nueva invalida los códigos de la anterior: si no, un repuesto
      // de hace meses seguiría abriendo la puerta.
      await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
      await tx.insert(userRecoveryCodes).values(
        hashed.map((codeHash) => ({ id: uuidv7(), userId, codeHash })),
      );
    });

    this.logger.log({ userId }, 'Segundo factor activado');
    return codes;
  }

  /**
   * Comprueba el código del acceso: primero TOTP, y si no, uno de respaldo.
   *
   * Los de respaldo se recorren uno a uno porque Argon2 lleva su propia sal y
   * no se puede buscar por hash. Son diez verificaciones de unos 40 ms en el
   * peor caso, y solo en el camino de «perdí el teléfono», que es raro.
   */
  private async checkSecondFactor(
    user: typeof users.$inferSelect,
    presented: string,
  ): Promise<{ ok: boolean; counter?: number; recoveryCodeId?: string }> {
    const env = loadEnv();
    const code = presented.trim();

    if (/^\d{6}$/.test(code) && user.totpSecretEncrypted) {
      const secret = base32Decode(decryptColumn(env.ENCRYPTION_KEY, user.totpSecretEncrypted));
      const check = verifyTotp(secret, code, { lastCounter: user.totpLastCounter });
      if (check.valid) return { ok: true, counter: check.counter };
      // Sin return: un código de respaldo también puede tener seis dígitos si
      // alguien escribe solo una mitad, y no cuesta nada seguir mirando.
    }

    const pendientes = await this.db
      .select({ id: userRecoveryCodes.id, codeHash: userRecoveryCodes.codeHash })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, user.id), isNull(userRecoveryCodes.usedAt)));

    for (const candidate of pendientes) {
      if (await verifySecret(candidate.codeHash, code)) {
        return { ok: true, recoveryCodeId: candidate.id };
      }
    }

    return { ok: false };
  }

  /**
   * Confirma con el teléfono un cambio que da poder: el rol de alguien, o los
   * permisos de un rol.
   *
   * La sesión abierta no basta. En una oficina el computador de un
   * administrador puede quedarse sin vigilancia, y sin esto cualquiera que
   * pasara por delante se haría administrador en dos clics.
   *
   * Va dentro de la transacción del cambio: si el cambio falla después, el
   * código no se gasta. Solo vale el de la aplicación, no los de respaldo:
   * esos son para entrar cuando se pierde el teléfono. Y como seis dígitos
   * se adivinan probando, cinco fallos seguidos cierran todas sus sesiones.
   */
  async confirmarConSegundoFactor(
    tx: Database,
    userId: string,
    presented: string | undefined,
    opciones: { contarFalloDespues?: boolean } = {},
  ): Promise<void> {
    if (!presented?.trim()) {
      throw new AppError(
        'SECOND_FACTOR_REQUIRED',
        'Escriba el código de su aplicación de autenticación para confirmar el cambio',
      );
    }

    const [user] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user?.totpEnabled || !user.totpSecretEncrypted) {
      throw new AppError('SECOND_FACTOR_REQUIRED', 'Active el segundo factor antes de cambiar permisos');
    }

    const env = loadEnv();
    const secret = base32Decode(decryptColumn(env.ENCRYPTION_KEY, user.totpSecretEncrypted));
    const check = verifyTotp(secret, presented, { lastCounter: user.totpLastCounter });

    // Quemar el intervalo con una condición, no leyendo y escribiendo: dos
    // peticiones a la vez con el mismo código las dos verían «vale», pero
    // solo una encuentra el contador todavía por debajo.
    const quemado =
      check.valid && check.counter != null
        ? await tx
            .update(users)
            .set({ totpLastCounter: check.counter, failedAttempts: 0 })
            .where(
              and(
                eq(users.id, userId),
                or(isNull(users.totpLastCounter), lt(users.totpLastCounter, check.counter)),
              ),
            )
            .returning({ id: users.id })
        : [];
    if (quemado.length) {
      await this.redis.del(claveDeConfirmacion(userId));
      return;
    }

    /*
     * Quien llama tiene la transacción abierta y, a veces, el cerrojo de la
     * bitácora (03/12/2026). Pedir otra conexión aquí, con el pool lleno de
     * transacciones esperando ese cerrojo, dejaba todo trabado. Con
     * `contarFalloDespues`, quien llama suma el fallo con
     * `contarCodigoFallido` después de cerrar la transacción.
     */
    if (opciones.contarFalloDespues) throw new CodigoDeConfirmacionFallido();

    // Fuera de la transacción: el fallo tiene que contar aunque esta se deshaga.
    await this.contarCodigoFallido(userId);
  }

  /** Hace algo que confirma con código dentro de su transacción; el fallo se cuenta con ella ya cerrada. */
  async conCodigo<T>(userId: string, tarea: () => Promise<T>): Promise<T> {
    try {
      return await tarea();
    } catch (error) {
      if (error instanceof CodigoDeConfirmacionFallido) await this.contarCodigoFallido(userId);
      throw error;
    }
  }

  /**
   * Cuenta un código de confirmación fallido y lanza el error que toca. A los
   * cinco seguidos cierra todas las sesiones del usuario.
   */
  async contarCodigoFallido(userId: string): Promise<never> {
    const intentos = await this.sumarFalloConSesion(userId);

    if (intentos >= INTENTOS_DE_USUARIO) {
      await this.cerrarSesionesPorIntentos(userId);
      this.logger.warn({ userId }, 'Cinco códigos fallidos al confirmar un cambio: sesiones cerradas');
      throw new AppError('UNAUTHORIZED', 'Demasiados códigos incorrectos: se cerró la sesión por seguridad');
    }

    throw new AppError('SECOND_FACTOR_INVALID', 'Código incorrecto o ya usado: espere el siguiente');
  }

  /** Cierra todo lo suyo y no deja entrar en quince minutos: quien falla con la sesión abierta puede no ser su dueño. */
  private async cerrarSesionesPorIntentos(userId: string): Promise<void> {
    await this.db
      .update(users)
      .set({ lockedUntil: sql`now() + make_interval(mins => ${MINUTOS_DE_BLOQUEO})` })
      .where(eq(users.id, userId));
    await this.db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
    this.alCerrarSesiones?.(userId);
  }

  /** Cuántos repuestos le quedan al operador, para avisarle cuando se acaban. */
  async recoveryCodesLeft(userId: string): Promise<number> {
    const rows = await this.db
      .select({ id: userRecoveryCodes.id })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt)));
    return rows.length;
  }

  /**
   * El propio usuario cambia su contraseña (§8.1).
   *
   * Pide la actual, y eso no es burocracia: sin ello, cualquiera que se
   * siente ante una sesión abierta podría cambiarla y dejar fuera a su dueño.
   * Es la diferencia entre una sesión secuestrada durante doce horas y una
   * cuenta perdida.
   *
   * Cierra las demás sesiones de esa persona pero NO la actual: cerrarla
   * sería expulsarla justo después de hacer lo correcto.
   */
  async changeOwnPassword(
    userId: string,
    actual: string,
    nueva: string,
    tokenActual: string | undefined,
    ip?: string,
  ): Promise<void> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new AppError('NOT_FOUND', 'El usuario no existe');

    /*
     * Cuenta como intento fallido: con una sesión robada no se puede probar la
     * contraseña sin tope. El intento se cuenta antes de verificar, y pasado
     * el tope no se prueba nada (03/12/2026).
     */
    const intentos = await this.sumarFalloConSesion(user.id);
    if (intentos > INTENTOS_DE_USUARIO) {
      throw new AppError('UNAUTHORIZED', `Demasiados intentos fallidos. Espere ${MINUTOS_DE_BLOQUEO} minutos y vuelva a intentarlo.`);
    }

    if (!(await verifySecret(user.passwordHash, actual))) {
      // Al llegar al bloqueo se cierran sus sesiones, como al fallar el código
      // de confirmación: la sesión que prueba contraseñas puede ser robada.
      if (intentos >= INTENTOS_DE_USUARIO) {
        await this.cerrarSesionesPorIntentos(user.id);
        this.logger.warn({ userId: user.id }, 'Cinco contraseñas actuales fallidas: sesiones cerradas');
        throw new AppError('UNAUTHORIZED', 'Demasiados intentos fallidos: se cerró la sesión por seguridad');
      }
      throw new AppError('UNAUTHORIZED', 'La contraseña actual no es correcta');
    }
    // Correcta: la cuenta vuelve a cero.
    await this.redis.del(claveDeConfirmacion(user.id));

    if (await verifySecret(user.passwordHash, nueva)) {
      throw new AppError('VALIDATION_FAILED', 'La contraseña nueva tiene que ser distinta de la actual');
    }

    // La misma política que juzga el panel: si divergieran, el operador
    // escribiría algo válido a sus ojos y el servidor lo rechazaría sin
    // explicar por qué.
    const veredicto = evaluatePassword(nueva, { email: user.email, name: user.name });
    if (!veredicto.ok) {
      throw new AppError('VALIDATION_FAILED', veredicto.problemas.join(' '));
    }

    const hashNuevo = await hashSecret(nueva);
    const hashSesionActual = tokenActual ? sha256Hex(tokenActual) : null;

    await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        // Elegida por su dueño: deja de ser temporal.
        .set({ passwordHash: hashNuevo, failedAttempts: 0, lockedUntil: null, tempPasswordExpiresAt: null })
        .where(eq(users.id, userId));

      await tx
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(sessions.userId, userId),
            isNull(sessions.revokedAt),
            ...(hashSesionActual ? [ne(sessions.tokenHash, hashSesionActual)] : []),
          ),
        );

      await this.audit.record(
        {
          actorId: user.id,
          actorName: user.name,
          role: user.role,
          action: user.tempPasswordExpiresAt
            ? 'Cambió su contraseña temporal por una propia'
            : 'Cambió su propia contraseña',
          entity: 'users',
          entityId: user.email,
          ip,
        },
        tx as unknown as Database,
      );
    });

    this.logger.log({ userId }, 'Contraseña cambiada por su dueño');
  }

}

/**
 * Código de respaldo: dos grupos de cinco, con el alfabeto de base32.
 *
 * Sin `0`, `1` ni `8`, porque esto se imprime o se copia a mano y confundir
 * un cero con una O cuando ya perdiste el teléfono sería el peor momento.
 * Cincuenta bits de entropía: no se adivina.
 */
function recoveryCode(): string {
  const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = randomBytes(10);
  const chars = [...bytes].map((byte) => alfabeto[byte % alfabeto.length]);
  return `${chars.slice(0, 5).join('')}-${chars.slice(5).join('')}`;
}
