import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Point } from '@tax/shared';
import type { PuebloConocido } from '../../db/municipios-vecinos';
import { quedaEnElCasco } from '../../db/municipios-vecinos';
import { Callejero, type DatosDelCallejero, type UbicadaPorElCallejero } from './callejero';

/**
 * El callejero de Sogamoso cargado del archivo (05/12/2026). El archivo lo
 * genera `pnpm --filter @tax/tiles build:callejero` a partir de
 * OpenStreetMap y va en `apps/api/datos/`, que la imagen de la API incluye.
 *
 * Se carga justo después de arrancar, sin esperarlo: son unos 200 ms que no
 * tienen por qué retrasar el arranque. Si el archivo falta o está dañado,
 * la API sigue como antes —todo a Google— y lo deja dicho en el registro.
 */
@Injectable()
export class CallejeroService implements OnModuleInit {
  private readonly logger = new Logger(CallejeroService.name);
  private callejero: Callejero | null | undefined;
  private readonly deLosPueblos = new Map<PuebloConocido, Callejero>();

  onModuleInit(): void {
    setImmediate(() => this.cargar());
  }

  /** Desde `dist/modules/pricing` o `src/modules/pricing`, la carpeta `datos` de la API. */
  static readonly ARCHIVO = join(__dirname, '..', '..', '..', 'datos', 'callejero-sogamoso.json');

  /** Ver `Callejero.ubicar`: `pistas` ayudan a escoger entre dos sitios posibles. */
  ubicar(texto: string, pistas: Point[] = []): UbicadaPorElCallejero | null {
    const callejero = this.cargar();
    if (!callejero) return null;
    try {
      return callejero.ubicar(texto, pistas);
    } catch (error) {
      // Un fallo del callejero no puede impedir ubicar la dirección con Google.
      this.logger.error({ error }, 'El callejero falló al ubicar una dirección');
      return null;
    }
  }

  /** Los barrios o sectores que nombra un texto (una referencia), como pistas. */
  lugaresEn(texto: string): Point[] {
    return this.cargar()?.lugaresEn(texto) ?? [];
  }

  /**
   * Lo mismo en un pueblo cercano (15/12/2026). La descarga del mapa alcanza
   * a Nobsa, Nazareth, Firavitoba, Tibasosa y Monguí: cada uno tiene su propia
   * «calle 5 con carrera 3», así que se carga aparte, solo con las vías de su
   * casco y solo la primera vez que alguien lo nombra.
   */
  ubicarEn(pueblo: PuebloConocido, texto: string): UbicadaPorElCallejero | null {
    try {
      let callejero = this.deLosPueblos.get(pueblo);
      if (!callejero) {
        const datos = JSON.parse(readFileSync(CallejeroService.ARCHIVO, 'utf8')) as DatosDelCallejero;
        callejero = new Callejero(datos, (p) => quedaEnElCasco(p, pueblo));
        this.deLosPueblos.set(pueblo, callejero);
      }
      return callejero.ubicar(texto);
    } catch (error) {
      this.logger.error({ error, pueblo }, 'El mapa de calles falló al ubicar una dirección de un pueblo cercano');
      return null;
    }
  }

  private cargar(): Callejero | null {
    if (this.callejero !== undefined) return this.callejero;
    try {
      const inicio = Date.now();
      const datos = JSON.parse(readFileSync(CallejeroService.ARCHIVO, 'utf8')) as DatosDelCallejero;
      this.callejero = new Callejero(datos);
      this.logger.log(
        { vias: this.callejero.tamano, datosDe: datos.datosDe ?? null, ms: Date.now() - inicio },
        'Callejero de Sogamoso cargado: las esquinas y placas se ubican sin Google cuando se puede',
      );
    } catch (error) {
      this.callejero = null;
      this.logger.error({ error, archivo: CallejeroService.ARCHIVO }, 'No se pudo cargar el callejero: todo se le pregunta a Google');
    }
    return this.callejero;
  }
}
