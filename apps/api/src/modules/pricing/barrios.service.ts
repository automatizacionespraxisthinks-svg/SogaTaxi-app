import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Point } from '@tax/shared';
import { Barrios, type BarrioDicho, type DatosDeBarrios } from './barrios';

/**
 * Los barrios cargados desde `datos/barrios-sogamoso.json` (11/12/2026). Si
 * el archivo falta o falla, todo sigue como si nadie nombrara barrios.
 */
@Injectable()
export class BarriosService implements OnModuleInit {
  private readonly logger = new Logger(BarriosService.name);
  private barrios: Barrios | null | undefined;

  /** Desde `dist/modules/pricing` o `src/modules/pricing`, la carpeta `datos` de la API. */
  static readonly ARCHIVO = join(__dirname, '..', '..', '..', 'datos', 'barrios-sogamoso.json');

  onModuleInit(): void {
    setImmediate(() => this.cargar());
  }

  nombrados(texto: string): BarrioDicho[] {
    return this.con((b) => b.nombrados(texto)) ?? [];
  }

  dentroDe(punto: Point, nombre: string): boolean {
    return this.con((b) => b.dentroDe(punto, nombre)) ?? false;
  }

  comprobar(punto: Point, dichos: BarrioDicho[]): ReturnType<Barrios['comprobar']> {
    return this.con((b) => b.comprobar(punto, dichos)) ?? { resultado: 'sin_barrio' };
  }

  centroDe(nombre: string): Point | null {
    return this.con((b) => b.centroDe(nombre)) ?? null;
  }

  delPlano(): string[] {
    return this.con((b) => b.delPlano()) ?? [];
  }

  barrioDe(punto: Point): string | null {
    return this.con((b) => b.barrioDe(punto)) ?? null;
  }

  private con<T>(hacer: (b: Barrios) => T): T | undefined {
    const barrios = this.cargar();
    if (!barrios) return undefined;
    try {
      return hacer(barrios);
    } catch (error) {
      this.logger.error({ error }, 'Los barrios fallaron al comprobar un punto');
      return undefined;
    }
  }

  private cargar(): Barrios | null {
    if (this.barrios !== undefined) return this.barrios;
    try {
      if (!existsSync(BarriosService.ARCHIVO)) {
        this.logger.warn({ archivo: BarriosService.ARCHIVO }, 'No están los límites de los barrios: los puntos no se comprueban contra el barrio');
        return (this.barrios = null);
      }
      this.barrios = new Barrios(JSON.parse(readFileSync(BarriosService.ARCHIVO, 'utf8')) as DatosDeBarrios);
      this.logger.log({ barrios: this.barrios.tamano }, 'Límites de los barrios cargados');
      return this.barrios;
    } catch (error) {
      this.logger.error({ error }, 'No se pudieron cargar los límites de los barrios');
      return (this.barrios = null);
    }
  }
}
