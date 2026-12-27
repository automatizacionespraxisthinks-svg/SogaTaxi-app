import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ExceptionFilter,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { API_ERROR_CODES } from '@tax/shared';
import { isUniqueViolation } from './pg-errors';

/**
 * Errores en formato RFC 9457 (`application/problem+json`).
 *
 * El agente de n8n no lee el texto: ramifica por `code`, que es estable y
 * versionado junto al contrato (§7.1). Añadir un código es compatible; cambiar
 * el significado de uno existente no lo es.
 */

/** Códigos del contrato con n8n más los internos de la API. */
export const ERROR_CODES = {
  ...API_ERROR_CODES,

  VALIDATION_FAILED: 'El cuerpo de la petición no cumple el esquema',
  NOT_FOUND: 'El recurso no existe',
  UNAUTHORIZED: 'Credenciales ausentes o inválidas',
  FORBIDDEN: 'Sin permiso para esta operación',
  RATE_LIMITED: 'Demasiadas peticiones',
  IDEMPOTENCY_MISMATCH: 'La misma clave de idempotencia con una petición distinta',
  IDEMPOTENCY_IN_PROGRESS: 'La misma petición todavía se está procesando',

  /* Zonas y lugares creados desde el panel. */
  ZONE_OVERLAP: 'La zona se monta sobre otra',
  NAME_TAKEN: 'Ya existe otro con ese nombre',
  KEYWORD_TAKEN: 'Esa palabra clave ya es de otro lugar',
  /* Direcciones guardadas por la oficina: el panel avisa y deja confirmar. */
  FAR_FROM_SOURCES: 'El punto queda lejos de donde las fuentes ubican esa dirección',

  /*
   * Segundo factor (§8.1). Son tres situaciones distintas y el panel tiene
   * que ramificar por ellas: pedir el código, decir que no sirvió, o llevar
   * al alta. Que `TOTP_REQUIRED` revele que la contraseña era correcta es
   * inherente a cualquier segundo factor: justamente el punto es que la
   * contraseña sola ya no basta.
   */
  TOTP_REQUIRED: 'Falta el código del segundo factor',
  TOTP_INVALID: 'Código del segundo factor incorrecto o ya usado',
  TOTP_SETUP_REQUIRED: 'Hay que activar el segundo factor antes de usar el panel',

  /*
   * Contraseña temporal (§8.1): la que genera otra persona al crear o
   * reiniciar una cuenta. El panel ramifica por estos dos: uno lleva al
   * cambio obligatorio, el otro dice que hay que pedir otra.
   */
  PASSWORD_CHANGE_REQUIRED: 'Hay que cambiar la contraseña temporal antes de usar el panel',
  TEMP_PASSWORD_EXPIRED: 'La contraseña temporal caducó',

  LOGIN_TAKEN: 'Ya existe una cuenta con ese usuario',
  OPERATOR_LIMIT_REACHED: 'Se alcanzó el máximo de operadores activos',

  /*
   * Confirmar con el segundo factor un cambio que da poder (roles y
   * permisos). No son 401 a propósito: la sesión sigue siendo buena, y un
   * 401 haría que el panel volviera al acceso por un código mal escrito.
   */
  SECOND_FACTOR_REQUIRED: 'Confirme con el código de su aplicación de autenticación',
  SECOND_FACTOR_INVALID: 'Código incorrecto o ya usado',
  ROLE_IN_USE: 'El rol tiene usuarios',
  LAST_ADMIN: 'Tiene que quedar al menos un administrador activo',

  INVALID_TRANSITION: 'La máquina de estados no permite ese cambio',
  RIDE_ALREADY_TAKEN: 'Otro conductor aceptó la carrera primero',
  OFFER_NOT_VALID: 'La oferta venció o fue revocada',
  DRIVER_BUSY: 'El conductor ya tiene una carrera activa',
  DRIVER_OFF_SHIFT: 'El conductor no tiene un turno abierto',
  CANNOT_QUEUE: 'No se puede enturnar ahora',
  /* La PWA ramifica por este: muestra hasta cuándo, no «PIN incorrecto». */
  DRIVER_SUSPENDED: 'El conductor está suspendido',
  /* Licencia, SOAT o técnico-mecánica vencidos, con el bloqueo activado. */
  DOCUMENTS_EXPIRED: 'Hay documentos vencidos',
  DRIVER_NO_ELECTRONIC_PAYMENT: 'El conductor no recibe pagos electrónicos',
  /* El móvil no está entre los que la oficina le permite manejar. */
  VEHICLE_NOT_ALLOWED: 'Ese vehículo no está entre tus vehículos permitidos',
  RIDE_TOO_SHORT: 'Todavía no ha pasado el tiempo mínimo para finalizar',
  /* El nombre de WhatsApp no sirve y el agente no preguntó el nombre (21/11/2026). */
  MISSING_CUSTOMER_NAME: 'Falta el nombre del cliente',
  /* La dirección no se pudo ubicar y todavía hay que preguntarle al cliente (11/12/2026). */
  PICKUP_NOT_LOCATED: 'No se pudo ubicar la recogida: hay que preguntarle al cliente',

  /* La oficina bloqueó ese celular en la aplicación del cliente (15/12/2026). */
  CUSTOMER_BLOCKED: 'Este celular no puede pedir por la aplicación',
  /* Canceló muchos taxis seguidos: no puede pedir por unas horas (27/12/2026). */
  CUSTOMER_SUSPENDED: 'Suspendido por unas horas en la aplicación',

  INTERNAL: 'Error interno',
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

const STATUS_BY_CODE: Record<ErrorCode, HttpStatus> = {
  MISSING_LOCATION: HttpStatus.UNPROCESSABLE_ENTITY,
  MISSING_CUSTOMER_NAME: HttpStatus.UNPROCESSABLE_ENTITY,
  PICKUP_NOT_LOCATED: HttpStatus.UNPROCESSABLE_ENTITY,
  OUT_OF_COVERAGE: HttpStatus.UNPROCESSABLE_ENTITY,
  RIDE_ALREADY_ACTIVE: HttpStatus.CONFLICT,
  MAX_ACTIVE_RIDES: HttpStatus.CONFLICT,

  VALIDATION_FAILED: HttpStatus.BAD_REQUEST,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  UNAUTHORIZED: HttpStatus.UNAUTHORIZED,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  RATE_LIMITED: HttpStatus.TOO_MANY_REQUESTS,
  IDEMPOTENCY_MISMATCH: HttpStatus.CONFLICT,
  IDEMPOTENCY_IN_PROGRESS: HttpStatus.CONFLICT,

  ZONE_OVERLAP: HttpStatus.CONFLICT,
  NAME_TAKEN: HttpStatus.CONFLICT,
  KEYWORD_TAKEN: HttpStatus.CONFLICT,
  FAR_FROM_SOURCES: HttpStatus.CONFLICT,

  TOTP_REQUIRED: HttpStatus.UNAUTHORIZED,
  TOTP_INVALID: HttpStatus.UNAUTHORIZED,
  TOTP_SETUP_REQUIRED: HttpStatus.FORBIDDEN,

  PASSWORD_CHANGE_REQUIRED: HttpStatus.FORBIDDEN,
  TEMP_PASSWORD_EXPIRED: HttpStatus.UNAUTHORIZED,

  LOGIN_TAKEN: HttpStatus.CONFLICT,
  OPERATOR_LIMIT_REACHED: HttpStatus.CONFLICT,
  SECOND_FACTOR_REQUIRED: HttpStatus.FORBIDDEN,
  SECOND_FACTOR_INVALID: HttpStatus.FORBIDDEN,
  ROLE_IN_USE: HttpStatus.CONFLICT,
  LAST_ADMIN: HttpStatus.CONFLICT,

  INVALID_TRANSITION: HttpStatus.CONFLICT,
  RIDE_ALREADY_TAKEN: HttpStatus.CONFLICT,
  OFFER_NOT_VALID: HttpStatus.GONE,
  DRIVER_BUSY: HttpStatus.CONFLICT,
  DRIVER_OFF_SHIFT: HttpStatus.CONFLICT,
  CANNOT_QUEUE: HttpStatus.CONFLICT,
  DRIVER_SUSPENDED: HttpStatus.FORBIDDEN,
  DOCUMENTS_EXPIRED: HttpStatus.FORBIDDEN,
  DRIVER_NO_ELECTRONIC_PAYMENT: HttpStatus.CONFLICT,
  VEHICLE_NOT_ALLOWED: HttpStatus.FORBIDDEN,
  CUSTOMER_BLOCKED: HttpStatus.FORBIDDEN,
  CUSTOMER_SUSPENDED: HttpStatus.FORBIDDEN,
  RIDE_TOO_SHORT: HttpStatus.CONFLICT,

  INTERNAL: HttpStatus.INTERNAL_SERVER_ERROR,
};

/** Códigos genéricos para las excepciones que no nacen como `AppError`. */
const CODE_BY_STATUS: Partial<Record<number, ErrorCode>> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'RIDE_ALREADY_ACTIVE',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  code: ErrorCode;
  detail?: string;
  instance?: string;
  /** Campos que fallaron la validación, cuando aplica. */
  errors?: { path: string; message: string }[];
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: HttpStatus;
  readonly errors?: { path: string; message: string }[];

  constructor(
    code: ErrorCode,
    detail?: string,
    errors?: { path: string; message: string }[],
  ) {
    super(detail ?? ERROR_CODES[code]);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.errors = errors;
  }

  toProblem(instance?: string): ProblemDocument {
    return {
      // URN y no URL (RFC 9457 lo permite): no hay página de errores
      // publicada, y la de antes apuntaba al dominio de Tax Turístico.
      type: `urn:sogataxi:error:${this.code.toLowerCase()}`,
      title: ERROR_CODES[this.code],
      status: this.status,
      code: this.code,
      detail: this.message === ERROR_CODES[this.code] ? undefined : this.message,
      instance,
      errors: this.errors,
    };
  }
}

/** Lo que sigue a «params:» en el mensaje de un error de consulta de Drizzle: los valores. */
const PARAMETROS = /\nparams: [\s\S]*$/;

/**
 * Un error, listo para el registro sin datos personales (03/12/2026).
 *
 * Postgres pone los valores en `detail` («Key (email)=(ana@…) already
 * exists»), y Drizzle los pone en el mensaje, tras «params:». Se registra el
 * resto —tipo, mensaje, código, restricción, tabla, columna, pila— y la causa,
 * con la misma limpieza.
 */
export function errorParaRegistro(error: unknown, profundidad = 0): unknown {
  if (!(error instanceof Error) || profundidad > 3) return error instanceof Error ? { type: error.name } : error;
  const e = error as Error & Record<string, unknown>;
  const mensaje = e.message.replace(PARAMETROS, '\nparams: [omitidos]');
  const limpio: Record<string, unknown> = {
    type: e.name,
    message: mensaje,
    stack: e.stack?.replace(e.message, mensaje),
  };
  for (const campo of ['code', 'constraint', 'table', 'column', 'schema', 'routine', 'severity'] as const) {
    if (e[campo] !== undefined) limpio[campo] = e[campo];
  }
  if (e.cause !== undefined) limpio.cause = errorParaRegistro(e.cause, profundidad + 1);
  return limpio;
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Problem');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<{ url?: string; id?: string }>();
    const instance = request?.url;

    if (exception instanceof AppError) {
      const problem = exception.toProblem(instance);
      this.send(reply, problem);
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      this.send(reply, {
        type: 'about:blank',
        title: exception.message,
        status,
        code: CODE_BY_STATUS[status] ?? 'INTERNAL',
        instance,
      });
      return;
    }

    // Dos guardaron lo mismo a la vez y la base dejó pasar uno (24/12/2026): no
    // es un fallo del sistema, y volver a intentarlo lo resuelve.
    if (isUniqueViolation(exception)) {
      this.logger.warn({ err: errorParaRegistro(exception), instance: instance?.split('?')[0] }, 'Dos guardaron lo mismo a la vez');
      this.send(reply, new AppError('IDEMPOTENCY_IN_PROGRESS', 'Eso se acaba de guardar desde otro lado. Actualice y vuelva a intentarlo.').toProblem(instance));
      return;
    }

    // Lo inesperado se registra y se devuelve sin detalles: un error interno
    // no debe filtrar la forma de la base ni rutas del servidor. En el
    // registro, sin datos personales (03/12/2026): la ruta va sin la query
    // string, y del error de Postgres no van los valores (ver `errorParaRegistro`).
    this.logger.error(
      { err: errorParaRegistro(exception), instance: instance?.split('?')[0] },
      'Error no controlado',
    );
    this.send(reply, {
      type: 'about:blank',
      title: ERROR_CODES.INTERNAL,
      status: 500,
      code: 'INTERNAL',
      instance,
    });
  }

  private send(reply: FastifyReply, problem: ProblemDocument): void {
    void reply.status(problem.status).header('content-type', 'application/problem+json').send(problem);
  }
}
