import { Inject, Injectable, Logger } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { haversineKm, type Point } from '@tax/shared';
import { DB, type Database } from '../../db/db.module';
import { direccionesFijadas } from '../../db/schema';
import { AppError } from '../../common/problem';
import { AuditService } from '../audit/audit.service';
import { GeocodingService } from '../pricing/geocoding.service';
import { claveDeDireccion } from './direcciones-aprendidas';
import { CLAVE_MINIMA, DireccionesConProblemasService } from './direcciones-con-problemas';
import type { Actor } from './rides.service';

/**
 * Direcciones guardadas por la oficina (11/12/2026, estándar §8).
 *
 * La operadora marca dónde queda una dirección y desde ahí toda carrera que
 * la pida sale a ese punto, con nivel «verificada». Es lo primero que se
 * mira al ubicar una dirección escrita: va antes que lo aprendido de los
 * conductores, el DANE y el mapa de calles.
 *
 * Guardan todas las operadoras (decisión del 10/12/2026), y queda quién y
 * cuándo. Si el punto queda a más de 300 m de donde el DANE o el mapa ubican
 * esa dirección, se avisa antes de guardar, pero no se impide (estándar §5):
 * la operadora puede saber algo que las fuentes no.
 */

/** Más lejos que esto de las fuentes, se avisa antes de guardar. */
export const LEJOS_DE_LAS_FUENTES_M = 300;
const MAXIMO_EN_LA_LISTA = 1000;

export interface DireccionPorGuardar {
  /** La dirección como se escribe: «Calle 13 # 10-25», «Edificio Los Arrayanes». */
  texto: string;
  point: Point;
  nota?: string;
  /** La operadora ya vio el aviso de que queda lejos de las fuentes. */
  confirmado?: boolean;
}

@Injectable()
export class DireccionesFijadasService {
  private readonly logger = new Logger(DireccionesFijadasService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(GeocodingService) private readonly geocoding: GeocodingService,
    private readonly conProblemas: DireccionesConProblemasService,
  ) {}

  /** El punto guardado para lo escrito, o null. Un fallo aquí no impide ubicar con lo demás. */
  async buscar(texto: string): Promise<{ id: string; point: Point } | null> {
    try {
      const { clave } = claveDeDireccion(texto);
      if (clave.length < CLAVE_MINIMA) return null;
      const [fila] = await this.db
        .select({ id: direccionesFijadas.id, lat: direccionesFijadas.lat, lng: direccionesFijadas.lng })
        .from(direccionesFijadas)
        .where(eq(direccionesFijadas.clave, clave))
        .limit(1);
      return fila ? { id: fila.id, point: { lat: fila.lat, lng: fila.lng } } : null;
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudieron leer las direcciones guardadas por la oficina');
      return null;
    }
  }

  /** Las guardadas, las más recientes primero. */
  async listar() {
    const filas = await this.db.select().from(direccionesFijadas).orderBy(desc(direccionesFijadas.actualizadaEn)).limit(MAXIMO_EN_LA_LISTA);
    return filas.map(({ clave: _clave, lat, lng, ...f }) => ({ ...f, point: { lat, lng } }));
  }

  /**
   * Guarda el punto de una dirección. Si esa dirección ya estaba guardada,
   * le corrige el punto: nunca hay dos filas para la misma.
   */
  async guardar(entrada: DireccionPorGuardar, actor: Actor) {
    const texto = entrada.texto.trim().replace(/\s+/g, ' ');
    const { clave, conNomenclatura } = claveDeDireccion(texto);
    if (clave.length < CLAVE_MINIMA) {
      throw new AppError('VALIDATION_FAILED', 'Eso no identifica un sitio: escriba la dirección completa o el nombre del lugar');
    }
    const { dentro, municipio } = await this.geocoding.cobertura(entrada.point);
    if (!dentro) {
      throw new AppError('OUT_OF_COVERAGE', municipio ? `El punto queda en ${municipio}, fuera del área de servicio` : 'El punto queda fuera del área de servicio');
    }
    if (!entrada.confirmado && conNomenclatura) {
      const metros = await this.metrosALasFuentes(texto, entrada.point);
      if (metros !== null && metros > LEJOS_DE_LAS_FUENTES_M) {
        throw new AppError(
          'FAR_FROM_SOURCES',
          `El punto queda a ${Math.round(metros)} m de donde el DANE y el mapa de calles ubican esa dirección. Si está segura, guárdela de todos modos.`,
        );
      }
    }

    const ahora = new Date();
    return this.db.transaction(async (tx) => {
      const [antes] = await tx.select().from(direccionesFijadas).where(eq(direccionesFijadas.clave, clave))
        .for('update')
        .limit(1);
      // Sin nota nueva se conserva la que había; vacía («») la borra.
      const nota = entrada.nota === undefined ? (antes?.nota ?? null) : entrada.nota.trim() || null;
      const valores = {
        lat: entrada.point.lat,
        lng: entrada.point.lng,
        nota,
        guardadaPorId: actor.id ?? null,
        guardadaPorNombre: actor.name,
        actualizadaEn: ahora,
      };
      const [fila] = antes
        ? await tx.update(direccionesFijadas).set(valores).where(eq(direccionesFijadas.id, antes.id)).returning()
        : await tx
            .insert(direccionesFijadas)
            .values({ id: uuidv7(), clave, direccion: conNomenclatura ? clave : texto, conNomenclatura, creadaEn: ahora, ...valores })
            .returning();
      await this.conProblemas.salioPorGuardada(clave, tx as unknown as Database);
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: antes ? 'Corrigió una dirección guardada' : 'Guardó una dirección',
          entity: 'direcciones_fijadas',
          entityId: fila!.direccion,
          before: antes ? { point: { lat: antes.lat, lng: antes.lng }, nota: antes.nota, guardadaPor: antes.guardadaPorNombre } : undefined,
          after: { point: entrada.point, nota },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
      const { clave: _clave, lat, lng, ...resto } = fila!;
      // Lo que había antes, para que «Deshacer» lo devuelva en vez de borrarla (15/12/2026).
      return { ...resto, point: { lat, lng }, anterior: antes ? { point: { lat: antes.lat, lng: antes.lng }, nota: antes.nota } : null };
    });
  }

  /** Mueve el punto de una guardada, o le cambia la nota. */
  async corregir(id: string, cambios: { point: Point; nota?: string; confirmado?: boolean }, actor: Actor) {
    const [fila] = await this.db.select().from(direccionesFijadas).where(eq(direccionesFijadas.id, id)).limit(1);
    if (!fila) throw new AppError('NOT_FOUND', 'Esa dirección ya no está guardada');
    return this.guardar({ texto: fila.direccion, point: cambios.point, nota: cambios.nota ?? fila.nota ?? undefined, confirmado: cambios.confirmado }, actor);
  }

  /** La quita: esa dirección vuelve a ubicarse con las fuentes. Queda en la bitácora. */
  async quitar(id: string, actor: Actor) {
    await this.db.transaction(async (tx) => {
      const [fila] = await tx.delete(direccionesFijadas).where(eq(direccionesFijadas.id, id)).returning();
      if (!fila) throw new AppError('NOT_FOUND', 'Esa dirección ya no está guardada');
      await this.audit.record(
        {
          actorId: actor.id,
          actorName: actor.name,
          role: actor.role ?? actor.kind,
          action: 'Quitó una dirección guardada',
          entity: 'direcciones_fijadas',
          entityId: fila.direccion,
          before: { point: { lat: fila.lat, lng: fila.lng }, nota: fila.nota, guardadaPor: fila.guardadaPorNombre },
          ip: actor.ip,
        },
        tx as unknown as Database,
      );
    });
    return { ok: true };
  }

  /** A cuántos metros queda el punto de donde las fuentes ubican la dirección; null si no la ubican. */
  private async metrosALasFuentes(texto: string, point: Point): Promise<number | null> {
    try {
      const { resuelta } = await this.geocoding.resolverConMotivo(texto);
      return resuelta ? haversineKm(resuelta.point, point) * 1000 : null;
    } catch {
      return null;
    }
  }
}
