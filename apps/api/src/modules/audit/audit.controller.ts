import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { and, desc, eq, gte, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { DB, type Database } from '../../db/db.module';
import { auditLog } from '../../db/schema';
import { zodBody } from '../../common/zod.pipe';
import { contiene, patronDeBusqueda } from '../../common/buscar';
import { RequierePermiso, SessionGuard } from '../identity/guards';
import { AuditService } from './audit.service';

const fecha = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  // Que exista: «2027-02-30» llegaba a Postgres y respondía un error 500.
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Esa fecha no existe');
const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  /** Quién lo hizo, tal como quedó escrito en la bitácora. */
  actor: z.string().trim().max(120).optional(),
  /** Sobre qué: `rides`, `drivers`, `users`… */
  entity: z.string().trim().max(60).optional(),
  /** Texto suelto: busca en la acción, en quién y en sobre qué. */
  q: z.string().trim().max(80).optional(),
  /** Días completos en hora de Colombia. */
  desde: fecha.optional(),
  hasta: fecha.optional(),
});

/** Lectura de la bitácora: solo administradores (§4.1, §8.1). */
@Controller('v1/audit')
@UseGuards(SessionGuard)
@RequierePermiso('auditoria.ver')
export class AuditController {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  @Get()
  list(@Query(zodBody(listSchema)) query: z.infer<typeof listSchema>) {
    const condiciones: SQL[] = [];
    if (query.actor) condiciones.push(eq(auditLog.actorName, query.actor));
    if (query.entity) condiciones.push(eq(auditLog.entity, query.entity));
    if (query.q) {
      // `%` y `_` escritos por la persona se buscan tal cual, no como comodines.
      const texto = patronDeBusqueda(query.q);
      condiciones.push(or(contiene(auditLog.action, texto), contiene(auditLog.actorName, texto), contiene(auditLog.entityId, texto))!);
    }
    if (query.desde) condiciones.push(gte(auditLog.at, sql`(${query.desde}::date::timestamp at time zone 'America/Bogota')`));
    if (query.hasta) condiciones.push(lt(auditLog.at, sql`((${query.hasta}::date + 1)::timestamp at time zone 'America/Bogota')`));
    return this.db
      .select()
      .from(auditLog)
      .where(condiciones.length ? and(...condiciones) : undefined)
      .orderBy(desc(auditLog.seq))
      .limit(query.limit);
  }

  /** Con qué se puede filtrar: quiénes han hecho algo y sobre qué. */
  @Get('filtros')
  async filtros() {
    const [actores, entidades] = await Promise.all([
      this.db.execute<{ nombre: string; veces: number }>(sql`
        select actor_name as nombre, count(*)::int as veces
          from audit_log
         where at > now() - interval '90 days'
           -- Los conductores son cientos y llenarían la lista: se buscan por texto.
           and role <> 'conductor'
         group by actor_name
         order by count(*) desc
         limit 60
      `),
      this.db.execute<{ entidad: string }>(sql`select distinct entity as entidad from audit_log order by 1`),
    ]);
    return { actores: actores.rows.map((a) => a.nombre), entidades: entidades.rows.map((e) => e.entidad) };
  }

  /**
   * Recorre la cadena y dice si alguien la tocó. Es lo que convierte la
   * bitácora en evidencia: sin esta comprobación, el hash encadenado es
   * decoración.
   */
  @Get('verify')
  verify() {
    return this.audit.verifyChain();
  }
}
