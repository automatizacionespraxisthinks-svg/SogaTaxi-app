import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { DireccionLeida, Point } from '@tax/shared';
import { municipioDelPueblo, quedaEnElCasco, type PuebloConocido } from '../../db/municipios-vecinos';
import { DireccionesDane, type DatosDelDane, type UbicadaPorElDane } from './direcciones-dane';

/**
 * Las direcciones del DANE cargadas del archivo (11/12/2026). El archivo lo
 * genera `pnpm --filter @tax/tiles build:dane` y va en `apps/api/datos/`,
 * que la imagen de la API incluye.
 *
 * Como el callejero: se carga justo después de arrancar, sin esperarlo, y si
 * el archivo falta o está dañado la API sigue sin esta fuente y lo deja
 * dicho en el registro.
 */
@Injectable()
export class DireccionesDaneService implements OnModuleInit {
  private readonly logger = new Logger(DireccionesDaneService.name);
  private dane: DireccionesDane | null | undefined;
  private readonly deLosPueblos = new Map<PuebloConocido, DireccionesDane>();

  onModuleInit(): void {
    setImmediate(() => this.cargar());
  }

  /** Desde `dist/modules/pricing` o `src/modules/pricing`, la carpeta `datos` de la API. */
  static readonly ARCHIVO = join(__dirname, '..', '..', '..', 'datos', 'direcciones-dane-sogamoso.json');

  ubicar(leida: DireccionLeida, enElBarrio?: (p: Point) => boolean): UbicadaPorElDane | null {
    const dane = this.cargar();
    if (!dane) return null;
    try {
      return dane.ubicar(leida, enElBarrio);
    } catch (error) {
      // Un fallo de esta fuente no puede impedir ubicar la dirección con las demás.
      this.logger.error({ error }, 'Las direcciones del DANE fallaron al ubicar una dirección');
      return null;
    }
  }

  /** Las de los municipios cercanos (15/12/2026), de la misma fuente oficial. */
  static readonly VECINOS = join(__dirname, '..', '..', '..', 'datos', 'direcciones-dane-vecinos.json');

  /** Lo mismo en un pueblo cercano: solo con las direcciones de su casco, y cargado la primera vez que alguien lo nombra. */
  ubicarEn(pueblo: PuebloConocido, leida: DireccionLeida): UbicadaPorElDane | null {
    try {
      let dane = this.deLosPueblos.get(pueblo);
      if (!dane) {
        const { municipios } = JSON.parse(readFileSync(DireccionesDaneService.VECINOS, 'utf8')) as { municipios: Record<string, DatosDelDane['vias']> };
        dane = new DireccionesDane({ vias: municipios[municipioDelPueblo(pueblo)] ?? {} }, (p) => quedaEnElCasco(p, pueblo));
        this.deLosPueblos.set(pueblo, dane);
      }
      return dane.ubicar(leida);
    } catch (error) {
      this.logger.error({ error, pueblo }, 'Las direcciones del DANE fallaron al ubicar una dirección de un pueblo cercano');
      return null;
    }
  }

  private cargar(): DireccionesDane | null {
    if (this.dane !== undefined) return this.dane;
    try {
      const inicio = Date.now();
      const datos = JSON.parse(readFileSync(DireccionesDaneService.ARCHIVO, 'utf8')) as DatosDelDane;
      this.dane = new DireccionesDane(datos);
      this.logger.log(
        { direcciones: this.dane.tamano, version: datos.version ?? null, ms: Date.now() - inicio },
        'Direcciones del DANE cargadas: las placas que conoce se ubican sin calcular',
      );
    } catch (error) {
      this.dane = null;
      this.logger.error({ error, archivo: DireccionesDaneService.ARCHIVO }, 'No se pudieron cargar las direcciones del DANE: se ubica solo con el callejero y Google');
    }
    return this.dane;
  }
}
