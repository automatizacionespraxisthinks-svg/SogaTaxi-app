import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { sha256Hex } from '../../common/crypto';
import { AppError } from '../../common/problem';
import { DB, type Database } from '../../db/db.module';
import { clientesApp } from '../../db/schema';

const UN_DIA_MS = 86_400_000;

export interface ClientePrincipal {
  id: string;
  nombre: string;
  celular: string;
  /** Este teléfono, el mismo aunque cierre sesión. */
  instalacion: string;
  bloqueado: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    cliente?: ClientePrincipal;
  }
}

/** La sesión de la aplicación del cliente: un token por celular, guardado solo como resumen. */
@Injectable()
export class ClienteGuard implements CanActivate {
  constructor(@Inject(DB) private readonly db: Database) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const token = /^Bearer (\S{20,200})$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new AppError('UNAUTHORIZED', 'Falta el registro');
    const [fila] = await this.db
      .select()
      .from(clientesApp)
      .where(and(eq(clientesApp.tokenHash, sha256Hex(token)), isNull(clientesApp.cerradoEn)))
      .limit(1);
    if (!fila) throw new AppError('UNAUTHORIZED', 'Regístrese de nuevo para pedir su taxi');
    if (!fila.vistoEn || Date.now() - fila.vistoEn.getTime() > UN_DIA_MS) {
      await this.db.update(clientesApp).set({ vistoEn: new Date() }).where(eq(clientesApp.id, fila.id)).catch(() => undefined);
    }
    request.cliente = { id: fila.id, nombre: fila.nombre, celular: fila.celular, instalacion: fila.instalacion, bloqueado: fila.bloqueadoEn !== null };
    return true;
  }
}
