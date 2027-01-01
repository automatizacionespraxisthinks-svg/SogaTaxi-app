import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isValidLogin, normalizeLogin } from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { loadEnv } from '../../config/env';
import {
  IdentityService,
  INTENTOS_DE_USUARIO,
  INTENTOS_POR_CELULAR,
  MENSAJE_ACCESO_CONDUCTOR,
  MENSAJE_ACCESO_OFICINA,
  MINUTOS_DE_BLOQUEO,
  claveDeAcceso,
} from './identity.service';
import { contar } from '../../redis/contar';
import { REDIS } from '../../redis/redis.module';
import { normalizarCodigoDeAcceso } from '@tax/shared';
import { AppError } from '../../common/problem';
import { AuditService } from '../audit/audit.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { AllowWithTemporaryPassword, AllowWithoutTotp, SESSION_COOKIE, SessionGuard } from './guards';

const driverLoginSchema = z.object({
  /**
   * La cédula (02/12/2026). El nombre del campo se conserva de cuando era el
   * código del conductor, que todavía sirve para quien no tiene la cédula
   * cargada.
   */
  code: z.string().trim().min(1).max(40),
  /**
   * El código de acceso de seis caracteres. Aquí no se juzga su forma: uno
   * mal escrito (o un PIN viejo de cuatro dígitos) responde lo mismo que uno
   * equivocado, y cuenta como intento.
   */
  pin: z.string().min(1).max(20).transform(normalizarCodigoDeAcceso),
  device: z.string().min(1).max(120).default('Dispositivo del conductor'),
  /**
   * Identificador que la aplicación se genera y guarda la primera vez, para
   * que volver a entrar desde el mismo celular no cree otro dispositivo.
   * Opcional: una versión antigua de la PWA no lo manda.
   */
  install: z.string().min(8).max(64).optional(),
  /** El número de versión de la app Android. La PWA no lo manda. */
  appVersion: z.coerce.number().int().min(1).max(1_000_000).optional(),
});

const userLoginSchema = z.object({
  /** El usuario de acceso: un correo o un nombre de usuario. */
  email: z
    .string()
    .transform(normalizeLogin)
    .refine(isValidLogin, 'Usuario o correo no válido'),
  password: z.string().min(8),
  /**
   * El código del segundo factor. Un solo campo para los seis dígitos del
   * teléfono y para un código de respaldo (`ABCDE-FGHIJ`), porque el operador
   * escribe en la misma casilla lo que tenga a mano.
   */
  totp: z.string().trim().min(6).max(20).optional(),
});

const cambioClaveSchema = z.object({
  currentPassword: z.string().min(1, 'Escriba su contraseña actual'),
  // El largo mínimo real lo juzga la política compartida; aquí solo se corta
  // lo absurdo antes de gastar un Argon2 en ello.
  newPassword: z.string().min(1).max(200),
});

const totpActivateSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Son seis dígitos'),
});

/**
 * Códigos malos de conductores desde una misma red en quince minutos
 * (31/12/2026). Por minuto caben más entradas que antes, porque media flota
 * sale por la misma dirección; probando claves caben menos: 240 por hora, no 1200.
 */
const FALLOS_POR_RED = 60;

@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeGateway,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Post('driver')
  async driverLogin(
    @Req() request: FastifyRequest,
    @Body(zodBody(driverLoginSchema)) body: z.infer<typeof driverLoginSchema>,
  ) {
    /*
     * Bloqueo por código y red (17/11/2026): cinco PIN malos desde la misma IP
     * pausan ese código 15 minutos SOLO desde esa IP. Antes el bloqueo era de
     * la cuenta entera, así que cualquiera podía dejar fuera a toda la flota
     * probando cinco PIN por código. El tope de la cuenta, más alto, sigue en
     * `IdentityService` para un ataque desde muchas redes.
     */
    const vigente = await this.identity.resumenDeLaClave('conductor', body.code);
    const clave = `acceso:conductor:${createHash('sha256').update(`${claveDeAcceso(body.code)}|${request.ip}|${vigente}`).digest('hex').slice(0, 32)}`;
    /*
     * El intento se reserva con INCR antes de verificar (03/12/2026). Antes se
     * leía el contador y se sumaba después del PIN: una ráfaga a la vez leía
     * toda «cero fallos» y probaba N PIN. Ahora cada petición se lleva su
     * número; la que pasa del tope devuelve el suyo y se rechaza, sin alargar
     * la pausa.
     */
    // INCR y caducidad en un solo paso: si el proceso cayera entre los dos,
    // la clave quedaba sin caducidad y ese celular bloqueado para siempre. La
    // caducidad se pone solo al crearla: los intentos no alargan la pausa.
    const intento = await contar(this.redis, clave, MINUTOS_DE_BLOQUEO * 60);
    if (intento > INTENTOS_POR_CELULAR) {
      await this.devolverIntento(clave);
      throw new AppError('UNAUTHORIZED', MENSAJE_ACCESO_CONDUCTOR);
    }
    // Se reserva antes, como el de arriba, y se devuelve si no fue un código malo.
    const red = `acceso:conductor:red:${createHash('sha256').update(request.ip).digest('hex').slice(0, 32)}`;
    if ((await contar(this.redis, red, MINUTOS_DE_BLOQUEO * 60)) > FALLOS_POR_RED) {
      await Promise.all([this.devolverIntento(clave), this.devolverIntento(red)]);
      throw new AppError('RATE_LIMITED', 'Demasiados intentos. Espera unos minutos y vuelve a probar.');
    }

    let acceso: Awaited<ReturnType<IdentityService['loginDriver']>>;
    try {
      acceso = await this.identity.loginDriver(body.code, body.pin, body.device, body.install, body.appVersion);
    } catch (error) {
      // Un PIN malo ya quedó contado. Cualquier otra cosa (suspendido, una
      // falla de la base) no es un intento fallido: se devuelve.
      if (!(error instanceof AppError && error.code === 'UNAUTHORIZED')) {
        await Promise.all([this.devolverIntento(clave), this.devolverIntento(red)]);
      }
      throw error;
    }
    await Promise.all([this.redis.del(clave), this.devolverIntento(red)]);
    const { driver, refreshToken, sesionesCerradas } = acceso;

    // Los celulares que este acceso dejó sin sesión se enteran ya.
    for (const cerrada of sesionesCerradas) {
      await this.realtime.cerrarSesionDe(cerrada.driverId, cerrada.deviceId, cerrada.motivo);
    }

    const propias = sesionesCerradas.filter((s) => s.driverId === driver.id).length;
    await this.audit.record({
      actorId: driver.id,
      actorName: driver.name,
      role: 'conductor',
      action: propias > 0 ? 'Entró en otro celular (el anterior quedó cerrado)' : 'Entró en un celular',
      entity: 'drivers',
      entityId: driver.code,
      after: { celular: body.device.slice(0, 120), cerradas: sesionesCerradas.length },
      ip: request.ip,
    });

    return { driver: { id: driver.id, code: driver.code, name: driver.name }, token: refreshToken };
  }

  @Post('session')
  async userLogin(
    @Body(zodBody(userLoginSchema)) body: z.infer<typeof userLoginSchema>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const env = loadEnv();
    /*
     * Cinco contraseñas malas desde la misma red pausan esa cuenta 15 minutos
     * SOLO desde esa red (24/12/2026), como el acceso del conductor. Antes el
     * tope era de la cuenta entera: cualquiera que supiera un usuario dejaba
     * a la oficina sin poder entrar. El de la cuenta sigue, más alto, en
     * `IdentityService`, para un ataque desde muchas redes.
     */
    const vigente = await this.identity.resumenDeLaClave('oficina', body.email);
    const clave = `acceso:oficina:${createHash('sha256').update(`${normalizeLogin(body.email)}|${request.ip}|${vigente}`).digest('hex').slice(0, 32)}`;
    const intento = await contar(this.redis, clave, MINUTOS_DE_BLOQUEO * 60);
    if (intento > INTENTOS_DE_USUARIO) {
      await this.devolverIntento(clave);
      throw new AppError('UNAUTHORIZED', MENSAJE_ACCESO_OFICINA);
    }
    let acceso: Awaited<ReturnType<IdentityService['loginUser']>>;
    try {
      acceso = await this.identity.loginUser(body.email, body.password, body.totp, request.ip, request.headers['user-agent']);
    } catch (error) {
      // Una contraseña o un código malos quedan contados; pedirle el segundo
      // factor, una clave temporal vencida o una falla de la base, no.
      if (!(error instanceof AppError && (error.code === 'UNAUTHORIZED' || error.code === 'TOTP_INVALID'))) {
        await this.devolverIntento(clave);
      }
      throw error;
    }
    await this.redis.del(clave);
    const { user, token, expiresAt } = acceso;

    void reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
    });

    return { user };
  }

  /**
   * Quién está en sesión. El panel la llama al arrancar para decidir si
   * muestra el acceso o la operación; devuelve 401 si no hay sesión, que es
   * exactamente lo que el cliente necesita distinguir.
   */
  @Get('me')
  @UseGuards(SessionGuard)
  @AllowWithoutTotp()
  @AllowWithTemporaryPassword()
  async me(@Req() request: FastifyRequest) {
    const user = request.user!;
    return {
      user,
      // Para avisar cuando quedan pocos repuestos, antes de que se acaben.
      recoveryCodesLeft: user.totpEnabled
        ? await this.identity.recoveryCodesLeft(user.id)
        : null,
    };
  }

  /**
   * El propio usuario cambia su contraseña.
   *
   * No es `/v1/admin/...` a propósito: cualquiera con sesión puede cambiar la
   * suya, administrador u operador. Lo que lo protege no es el rol, es tener
   * que escribir la actual.
   */
  @Post('password')
  @UseGuards(SessionGuard)
  // Es justo lo que tiene que hacer quien entra con una temporal, y antes de
  // tener segundo factor: ese orden lo impone el guardia.
  @AllowWithoutTotp()
  @AllowWithTemporaryPassword()
  @HttpCode(204)
  async changePassword(
    @Req() request: FastifyRequest,
    @Body(zodBody(cambioClaveSchema)) body: z.infer<typeof cambioClaveSchema>,
  ) {
    await this.identity.changeOwnPassword(
      request.user!.id,
      body.currentPassword,
      body.newPassword,
      request.cookies?.[SESSION_COOKIE],
      request.ip,
    ).finally(() => void this.realtime.revisarOficina(request.user!.id));
  }

  /* --------------------------------------------------- segundo factor --- */

  /**
   * Genera el secreto y devuelve el `otpauth://` que el panel pinta como QR.
   *
   * Hace falta sesión: para llegar aquí hay que haber pasado la contraseña.
   * Queda la grieta de que quien la tenga puede darse de alta él mismo antes
   * que el operador legítimo; por eso el alta se fuerza en el primer acceso,
   * cuando la cuenta se acaba de crear y nadie más la conoce.
   */
  @Post('totp/setup')
  @UseGuards(SessionGuard)
  @AllowWithoutTotp()
  setupTotp(@Req() request: FastifyRequest) {
    return this.identity.startTotpEnrollment(request.user!.id);
  }

  /** Confirma el alta con un código y entrega los de respaldo, una sola vez. */
  @Post('totp/activate')
  @UseGuards(SessionGuard)
  @AllowWithoutTotp()
  async activateTotp(
    @Req() request: FastifyRequest,
    @Body(zodBody(totpActivateSchema)) body: z.infer<typeof totpActivateSchema>,
  ) {
    const recoveryCodes = await this.identity.activateTotp(request.user!.id, body.code);
    return { recoveryCodes };
  }

  @Post('logout')
  @AllowWithoutTotp()
  async logout(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const token = request.cookies?.[SESSION_COOKIE];
    const deQuien = token ? await this.identity.logout(token) : null;
    if (deQuien) void this.realtime.revisarOficina(deQuien);
    void reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }

  /**
   * Devuelve un intento reservado, solo si la clave sigue viva: si caducó
   * entre el INCR y aquí, un DECR a secas la crearía en −1 y sin caducidad.
   */
  private async devolverIntento(clave: string): Promise<void> {
    await this.redis
      .eval("if redis.call('exists', KEYS[1]) == 1 then return redis.call('decr', KEYS[1]) end return 0", 1, clave)
      .catch(() => undefined);
  }
}
