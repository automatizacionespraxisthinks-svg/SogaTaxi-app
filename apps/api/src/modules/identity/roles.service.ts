import { Inject, Injectable, Logger } from '@nestjs/common';
import { asc, eq, sql } from 'drizzle-orm';
import {
  ROL_ADMINISTRADOR,
  cabeEn,
  claveDeRol,
  completarPermisos,
  esPermiso,
  permisosDelRol,
  type Permiso,
} from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { roles, users } from '../../db/schema';
import { AppError } from '../../common/problem';
import { AuditService } from '../audit/audit.service';
import { CodigoDeConfirmacionFallido, IdentityService } from './identity.service';

/** Quien hace el cambio, con lo que su rol le deja hacer. */
export interface ActorConPermisos {
  id: string;
  name: string;
  role: string;
  permissions: readonly string[];
  ip?: string;
}

export interface RolConPoder {
  key: string;
  name: string;
  permisos: Permiso[];
}

/** El rol y sus permisos efectivos, o NOT_FOUND. */
export async function rolConPoder(db: Database, key: string): Promise<RolConPoder> {
  const [rol] = await db.select().from(roles).where(eq(roles.key, key)).limit(1);
  if (!rol) throw new AppError('NOT_FOUND', `El rol «${key}» no existe`);
  return { key: rol.key, name: rol.name, permisos: permisosDelRol(rol) };
}

/**
 * Roles y sus permisos desde el panel (RBAC, §8.1).
 *
 * Tres reglas sostienen todo lo demás:
 *
 *  1. **Nadie da lo que no tiene.** Un rol se crea o se edita solo con
 *     permisos que tiene quien lo hace, y no se toca un rol que tenga más que
 *     él. Sin esto, cualquiera con «Gestionar roles» se haría administrador.
 *  2. **El administrador no se edita.** Tiene todos los permisos, también los
 *     que se agreguen después. Si se pudiera recortar, la empresa podría
 *     quedarse sin nadie capaz de arreglarlo desde el panel.
 *  3. **Cambiar permisos pide el código del teléfono**, aunque la sesión esté
 *     abierta (`confirmarConSegundoFactor`).
 *
 * Tampoco se edita el rol propio: quitarse permisos a uno mismo es la forma
 * más rápida de quedarse fuera.
 */
@Injectable()
export class RolesService {
  private readonly logger = new Logger(RolesService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdentityService) private readonly identity: IdentityService,
  ) {}

  /** Los roles con cuántas personas los tienen, y qué puede hacer con ellos quien pregunta. */
  async list(actor: ActorConPermisos) {
    const filas = await this.db
      .select({
        key: roles.key,
        name: roles.name,
        description: roles.description,
        permissions: roles.permissions,
        system: roles.system,
        updatedAt: roles.updatedAt,
        usuarios: sql<number>`(select count(*)::int from users u where u.role = ${roles.key} and u.active)`,
        inactivos: sql<number>`(select count(*)::int from users u where u.role = ${roles.key} and not u.active)`,
      })
      .from(roles)
      // El administrador primero, luego el operador, luego los creados.
      .orderBy(sql`case ${roles.key} when ${ROL_ADMINISTRADOR} then 0 when 'operador' then 1 else 2 end`, asc(roles.name));

    return filas.map(({ permissions, inactivos, ...rol }) => {
      const permisos = permisosDelRol({ key: rol.key, permissions });
      const motivo = this.motivoParaNoEditar(rol.key, permisos, actor);
      return {
        ...rol,
        permissions: permisos,
        editable: motivo === null,
        motivoNoEditable: motivo,
        borrable: !rol.system && rol.usuarios + inactivos === 0,
      };
    });
  }

  async create(
    input: { name: string; description?: string; permissions: string[]; codigo?: string },
    actor: ActorConPermisos,
  ) {
    const key = claveDeRol(input.name);
    if (key.length < 3) throw new AppError('VALIDATION_FAILED', 'El nombre necesita al menos 3 letras o números');
    const permisos = this.validarPermisos(input.permissions, actor);

    await this.identity.conCodigo(actor.id, () => this.db.transaction(async (tx) => {
      const [existe] = await tx
        .select({ key: roles.key, name: roles.name })
        .from(roles)
        .where(sql`${roles.key} = ${key} or lower(${roles.name}) = lower(${input.name.trim()})`)
        .limit(1);
      if (existe) {
        // La clave sale del nombre con que nació (15/12/2026): si después lo
        // renombraron, en la lista no se ve ninguno con el nombre pedido.
        throw new AppError(
          'NAME_TAKEN',
          existe.name.toLowerCase() === input.name.trim().toLowerCase()
            ? `Ya existe un rol llamado «${existe.name}»`
            : `Ese nombre lo usó antes el rol «${existe.name}». Use otro.`,
        );
      }

      await this.identity.confirmarConSegundoFactor(tx as unknown as Database, actor.id, input.codigo, { contarFalloDespues: true });

      await tx.insert(roles).values({
        key,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        permissions: permisos,
      });

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Creó un rol',
          entity: 'roles',
          entityId: key,
          after: { nombre: input.name.trim(), permisos },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    }));

    this.logger.log({ key, actor: actor.name }, 'Rol creado');
    return { key };
  }

  /**
   * Cambia nombre, descripción o permisos. El código solo se pide si cambian
   * los permisos: renombrar no le da poder a nadie.
   */
  async update(
    key: string,
    input: { name?: string; description?: string; permissions?: string[]; codigo?: string },
    actor: ActorConPermisos,
  ) {
    try {
      await this.db.transaction(async (tx) => {
        await this.editar(tx as unknown as Database, key, input, actor, true);
      });
    } catch (error) {
      // Igual que en `actualizarPermisos`: el fallo se cuenta con la transacción ya cerrada.
      if (error instanceof CodigoDeConfirmacionFallido) await this.identity.contarCodigoFallido(actor.id);
      throw error;
    }
    this.logger.log({ key, actor: actor.name }, 'Rol editado');
  }

  /**
   * Los permisos de varios roles a la vez, con un solo código (03/12/2026).
   * La tabla de Roles del panel guarda todos sus cambios juntos, y el código
   * se gasta al primer uso: rol por rol, el segundo fallaba con «ya usado».
   * Todo o nada: si un rol no se puede cambiar, no cambia ninguno.
   */
  async actualizarPermisos(cambios: { key: string; permissions: string[] }[], codigo: string | undefined, actor: ActorConPermisos) {
    try {
      await this.db.transaction(async (tx) => {
        let alguno = false;
        for (const cambio of cambios) {
          if (await this.editar(tx as unknown as Database, cambio.key, { permissions: cambio.permissions }, actor, false)) alguno = true;
        }
        /*
         * El fallo se cuenta después de la transacción (03/12/2026): aquí ya
         * se tiene el cerrojo de la bitácora, y pedir otra conexión para
         * sumarlo, con el pool lleno de transacciones esperando ese cerrojo,
         * lo dejaba todo trabado.
         */
        if (alguno) {
          await this.identity.confirmarConSegundoFactor(tx as unknown as Database, actor.id, codigo, { contarFalloDespues: true });
        }
      });
    } catch (error) {
      if (error instanceof CodigoDeConfirmacionFallido) await this.identity.contarCodigoFallido(actor.id);
      throw error;
    }
    this.logger.log({ roles: cambios.map((c) => c.key), actor: actor.name }, 'Permisos de roles cambiados');
  }

  /** Aplica el cambio de un rol dentro de `tx`. Devuelve si cambiaron sus permisos. */
  private async editar(
    tx: Database,
    key: string,
    input: { name?: string; description?: string; permissions?: string[]; codigo?: string },
    actor: ActorConPermisos,
    pedirCodigo: boolean,
  ): Promise<boolean> {
    {
      const [rol] = await tx.select().from(roles).where(eq(roles.key, key)).for('update').limit(1);
      if (!rol) throw new AppError('NOT_FOUND', 'El rol no existe');

      const antes = permisosDelRol(rol);
      const motivo = this.motivoParaNoEditar(key, antes, actor);
      if (motivo) throw new AppError('FORBIDDEN', motivo);

      const nombre = input.name?.trim();
      if (nombre !== undefined && nombre !== rol.name) {
        if (rol.system) throw new AppError('FORBIDDEN', 'Los roles de base no se renombran');
        const [otro] = await tx
          .select({ key: roles.key })
          .from(roles)
          .where(sql`lower(${roles.name}) = lower(${nombre}) and ${roles.key} <> ${key}`)
          .limit(1);
        if (otro) throw new AppError('NAME_TAKEN', `Ya existe un rol llamado «${nombre}»`);
      }

      const despues = input.permissions ? this.validarPermisos(input.permissions, actor) : antes;
      const cambianPermisos = despues.join() !== antes.join();
      if (cambianPermisos && pedirCodigo) {
        await this.identity.confirmarConSegundoFactor(tx, actor.id, input.codigo, { contarFalloDespues: true });
      }

      await tx
        .update(roles)
        .set({
          ...(nombre !== undefined ? { name: nombre } : {}),
          ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
          permissions: despues,
          updatedAt: new Date(),
        })
        .where(eq(roles.key, key));

      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: cambianPermisos ? 'Cambió los permisos de un rol' : 'Editó un rol',
          entity: 'roles',
          entityId: key,
          before: { nombre: rol.name, permisos: antes },
          after: { nombre: nombre ?? rol.name, permisos: despues },
          ip: actor.ip,
        },
        tx,
      );
      return cambianPermisos;
    }
  }

  /** Solo los creados en el panel, y sin nadie que lo tenga, ni siquiera desactivado. */
  async remove(key: string, actor: ActorConPermisos): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [rol] = await tx.select().from(roles).where(eq(roles.key, key)).for('update').limit(1);
      if (!rol) throw new AppError('NOT_FOUND', 'El rol no existe');
      if (rol.system) throw new AppError('FORBIDDEN', 'Los roles de base no se borran');

      const [{ cuantos }] = await tx
        .select({ cuantos: sql<number>`count(*)::int` })
        .from(users)
        .where(eq(users.role, key));
      if (cuantos > 0) {
        throw new AppError(
          'ROLE_IN_USE',
          `${cuantos === 1 ? 'Una persona tiene' : `${cuantos} personas tienen`} este rol, contando a las desactivadas: cámbieles el rol antes de borrarlo`,
        );
      }

      await tx.delete(roles).where(eq(roles.key, key));
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role,
          action: 'Borró un rol',
          entity: 'roles',
          entityId: key,
          before: { nombre: rol.name, permisos: permisosDelRol(rol) },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
  }

  /** `null` si `actor` puede editar ese rol; si no, la razón en palabras. */
  private motivoParaNoEditar(key: string, permisos: readonly string[], actor: ActorConPermisos): string | null {
    if (key === ROL_ADMINISTRADOR) {
      return 'El administrador tiene todos los permisos y no se edita';
    }
    if (key === actor.role) return 'Es su propio rol: otra persona tiene que cambiarlo';
    if (!cabeEn(permisos, actor.permissions)) return 'Tiene permisos que su rol no tiene';
    return null;
  }

  /** Solo del catálogo, completos, y sin dar nada que el actor no tenga. */
  private validarPermisos(entrada: readonly string[], actor: ActorConPermisos): Permiso[] {
    const desconocido = entrada.find((p) => !esPermiso(p));
    if (desconocido) throw new AppError('VALIDATION_FAILED', `No existe el permiso «${desconocido}»`);

    const permisos = completarPermisos(entrada);
    if (!cabeEn(permisos, actor.permissions)) {
      throw new AppError('FORBIDDEN', 'No puede dar permisos que su rol no tiene');
    }
    return permisos;
  }
}
