import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { SitiosPorSector, type DatosDeSitios, type SitioDelSector } from './sitios-por-sector';

/** Los sitios de `datos/sitios-por-sector.json` (15/12/2026). Si el archivo falta o falla, todo sigue sin ellos. */
@Injectable()
export class SitiosPorSectorService implements OnModuleInit {
  private readonly logger = new Logger(SitiosPorSectorService.name);
  private sitios: SitiosPorSector | null | undefined;

  static readonly ARCHIVO = join(__dirname, '..', '..', '..', 'datos', 'sitios-por-sector.json');

  onModuleInit(): void {
    setImmediate(() => this.cargar());
  }

  buscar(texto: string): SitioDelSector | null {
    try {
      return this.cargar()?.buscar(texto) ?? null;
    } catch (error) {
      this.logger.error({ error }, 'Los sitios por sector fallaron al buscar un texto');
      return null;
    }
  }

  private cargar(): SitiosPorSector | null {
    if (this.sitios !== undefined) return this.sitios;
    try {
      if (!existsSync(SitiosPorSectorService.ARCHIVO)) {
        this.logger.warn({ archivo: SitiosPorSectorService.ARCHIVO }, 'No está la lista de sitios por sector');
        return (this.sitios = null);
      }
      this.sitios = new SitiosPorSector(JSON.parse(readFileSync(SitiosPorSectorService.ARCHIVO, 'utf8')) as DatosDeSitios);
      this.logger.log({ sitios: this.sitios.tamano }, 'Sitios por sector cargados');
      return this.sitios;
    } catch (error) {
      this.logger.error({ error }, 'No se pudo cargar la lista de sitios por sector');
      return (this.sitios = null);
    }
  }
}
