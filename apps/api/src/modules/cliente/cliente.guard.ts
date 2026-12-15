import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { sha256Hex } from '../../common/crypto';
import { AppError } from '../../common/problem';
import { DB, type Database } from '../../db/db.module';
import { clientesApp } from '../../db/schema';

export interface ClientePrincipal {
  id: string;
  nombre: string;
  celular: string;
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
    request.cliente = { id: fila.id, nombre: fila.nombre, celular: fila.celular, bloqueado: fila.bloqueadoEn !== null };
    return true;
  }
}
