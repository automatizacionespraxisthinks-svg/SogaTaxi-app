import { ambitoDelTexto, type Point } from '@tax/shared';

/**
 * Conjuntos, negocios y sectores que ninguna otra fuente conoce (15/12/2026).
 *
 * De 26.430 carreras reales del programa anterior, unas 2.700 se pedían por un
 * nombre que no está en el catálogo de lugares, en el DANE ni en el mapa:
 * «Rincón del Cacique casa 23», «Asodea, primera entrada». Aquel programa
 * anotaba a veces el sitio junto a su dirección, y de ahí sale el punto.
 *
 * Por decisión de la oficina la lista solo trae lo comprobado: el sitio aparece
 * tres veces o más con la misma dirección precisa, o está en el mapa. Lo que
 * solo se deducía del centro de su barrio quedó fuera; la oficina lo busca y lo
 * guarda como lugar en el panel. También entran los que tienen el mismo nombre
 * en un mapa público, en el mismo barrio, y cuya dirección ubica el DANE: el
 * punto es el del DANE.
 *
 * Es el último recurso antes de salir sin ubicar, y siempre «aproximada»: no
 * reemplaza al lugar que guarde la oficina ni a lo que conozca Google, y la
 * dirección sigue entrando a la lista de la oficina para marcarla exacta.
 *
 * Clase pura, sin archivos: `SitiosPorSectorService` la carga.
 */
export interface DatosDeSitios {
  sitios: Array<{
    /** Las palabras que lo distinguen, sin «conjunto», «barrio», artículos ni números. */
    nombre: string;
    lat: number;
    lng: number;
    /** `direccion`: el sitio aparece con una dirección que sí se ubica. `sector`: el centro de su barrio. */
    por: 'direccion' | 'sector';
    /** Un barrio se llama igual: solo vale si dicen «conjunto», «torres», «urbanización»… */
    conjunto?: boolean;
    /** Una palabra que siempre señala ese sector («asodea»): vale en medio de cualquier texto, menos en uno de vereda. */
    palabra?: boolean;
    /** La palabra es el nombre de una vereda cercana («siatame»): vale también con «vereda» o «finca». */
    vereda?: boolean;
    /** El nombre va tal como se escribe, con artículos y números: «torres del norte», «el bosque 1». */
    frase?: boolean;
  }>;
}

export interface SitioDelSector {
  nombre: string;
  point: Point;
  por: 'direccion' | 'sector';
  /** Se reconoció por una palabra suelta que señala el sector, no por el nombre del sitio. */
  palabra: boolean;
}

/** Palabras que no distinguen un sitio de otro. */
const RUIDO = new Set(
  (
    'conjunto residencial conj res cr c r urbanizacion urb ubanizacion edificio edif multifamiliar multifamiliares barrio brr sector torre torres casa cs ' +
    'apto apartamento apt interior int bloque bl porteria la el los las de del y a al en frente esquina piso local sogamoso boyaca colombia parqueadero ' +
    'entrada salida por etapa manzana mz lote numero no sur norte'
  ).split(' '),
);
const ES_UN_CONJUNTO = /\b(?:conjunto|torres|urbaniz\w*|edificio|residencial|multifam\w*|conj|urb)\b/;
/** Después de una coma y una vía («…, Calle 31, Sogamoso») ya no sigue el nombre. */
const SIGUE_LA_VIA = /,\s*(?:carrera|calle|cra|cl|cll|kra|kr|karrera|diagonal|dg|transversal|tv|avenida|av)\.?\s*\d/i;

const plano = (texto: string) =>
  texto
    .toLowerCase()
    .replace(/ñ/g, '\0')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\0/g, 'ñ')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();

/** Lo que distingue a un sitio en un texto: «C.R. Altos del Zohar casa 4» → «altos zohar». */
export function nombreDelSitio(texto: string): string {
  return plano(texto.split(SIGUE_LA_VIA)[0]!)
    .split(' ')
    .filter((p) => p.length > 1 && !RUIDO.has(p) && !/\d/.test(p))
    .join(' ');
}

export class SitiosPorSector {
  private readonly sitios: DatosDeSitios['sitios'];

  constructor(datos: DatosDeSitios) {
    // Los más precisos primero: con dirección, y los de nombre más largo.
    this.sitios = [...datos.sitios].sort(
      (a, b) => Number(Boolean(b.frase)) - Number(Boolean(a.frase)) || Number(Boolean(a.palabra)) - Number(Boolean(b.palabra)) || b.nombre.split(' ').length - a.nombre.split(' ').length || Number(b.por === 'direccion') - Number(a.por === 'direccion'),
    );
  }

  get tamano(): number {
    return this.sitios.length;
  }

  /**
   * El sitio que nombra un texto, o null. Un nombre de una sola palabra
   * («Pasadena») solo vale si es todo lo que dice el texto, para no
   * encontrarlo en medio de otra cosa, y sin número detrás: «Bosque 2» no
   * es «El Bosque». Las `palabra` sí valen siempre.
   */
  buscar(texto: string): SitioDelSector | null {
    const nombre = nombreDelSitio(texto);
    const frase = ` ${plano(texto.split(SIGUE_LA_VIA)[0]!)} `;
    const t = ` ${nombre} `;
    const escrito = plano(texto);
    const dicenConjunto = ES_UN_CONJUNTO.test(escrito);
    // «Finca La Sierra, vereda Morcá» no es el conjunto La Sierra.
    const rural = ambitoDelTexto(texto) === 'rural';
    const s = this.sitios.find((x) => {
      if (x.palabra && rural && !x.vereda) return false;
      if (x.conjunto && !dicenConjunto) return false;
      if (x.frase) return !rural && frase.includes(` ${x.nombre} `);
      if (nombre.length < 4) return false;
      return x.palabra || x.nombre.includes(' ') ? t.includes(` ${x.nombre} `) : nombre === x.nombre && (x.conjunto || !new RegExp(`\\b${x.nombre} \\d`).test(escrito));
    });
    return s ? { nombre: s.nombre, point: { lat: s.lat, lng: s.lng }, por: s.por, palabra: Boolean(s.palabra) } : null;
  }
}
