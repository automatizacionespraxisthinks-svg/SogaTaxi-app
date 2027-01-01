import { addProtocol, type StyleSpecification } from 'maplibre-gl';
import { PMTiles, Protocol, type RangeResponse, type Source } from 'pmtiles';

/*
 * El mapa base de Sogamoso para la aplicación del conductor (12/12/2026). Es
 * el mismo estilo del panel (`apps/admin/src/map/style.ts`) y las mismas
 * teselas propias, sin costo de Google. Los colores van escritos aquí: la
 * aplicación tiene un solo tema y el paquete de Android no trae las hojas de
 * estilo de la PWA.
 */

export interface MapPalette {
  land: string;
  surface: string;
  line: string;
  lineStrong: string;
  ink: string;
  inkMuted: string;
  water: string;
  green: string;
}

export const PALETA: MapPalette = {
  land: '#E6EDE0',
  surface: '#FFFFFF',
  line: '#DDDBD2',
  lineStrong: '#BDBAAE',
  ink: '#141414',
  inkMuted: '#545A60',
  water: '#9CC8EA',
  green: '#E1F2E6',
};

/** Grosor de vía por nivel de zoom: fino de lejos, legible de cerca. */
function roadWidth(base: number) {
  return [
    'interpolate',
    ['exponential', 1.5],
    ['zoom'],
    10,
    base * 0.4,
    14,
    base,
    17,
    base * 3.5,
  ];
}

const MAJOR = ['motorway', 'trunk', 'primary'];
const MEDIUM = ['secondary', 'tertiary'];

export function buildStyle(tilesUrl: string, palette: MapPalette): StyleSpecification {
  return {
    version: 8,
    name: 'SOGATAXI · Sogamoso',
    /*
     * Las tipografias se sirven desde `public/fonts`, no desde un CDN.
     *
     * El estilo apuntaba a `fonts.openmaptiles.org`, que hoy responde 200 con
     * una pagina HTML: MapLibre intenta leer ese HTML como protobuf, falla con
     * «Unimplemented type: 4» y dibuja cada letra con el canvas del navegador.
     * Se nota poco —las etiquetas salen igual, con otra letra— pero son 61
     * avisos por carga y una dependencia de un tercero caido.
     *
     * Hay dos rangos porque son los que piden los nombres de Sogamoso: 0-255 trae
     * el latino con acentos y enies, 256-511 el latino extendido. Si algun dia
     * aparece un nombre fuera de ahi, MapLibre lo dibujara localmente, que es
     * exactamente lo que pasa hoy con todos.
     */
    glyphs: '/fonts/{fontstack}/{range}.pbf',
    sources: {
      base: {
        type: 'vector',
        url: `pmtiles://${tilesUrl}`,
        // Obligatoria por la licencia ODbL de los datos (§9.4).
        attribution: '© OpenStreetMap',
      },
    },
    layers: [
      {
        id: 'fondo',
        type: 'background',
        paint: { 'background-color': palette.land },
      },

      {
        id: 'uso-suelo',
        type: 'fill',
        source: 'base',
        'source-layer': 'landuse',
        filter: ['any', ['has', 'landuse'], ['has', 'leisure']],
        paint: {
          'fill-color': [
            'case',
            ['in', ['get', 'landuse'], ['literal', ['forest', 'meadow', 'grass', 'farmland']]],
            palette.green,
            ['has', 'leisure'],
            palette.green,
            palette.surface,
          ],
          'fill-opacity': 0.55,
        },
      },

      {
        id: 'agua',
        type: 'fill',
        source: 'base',
        'source-layer': 'water',
        filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': palette.water },
      },
      {
        id: 'cauces',
        type: 'line',
        source: 'base',
        'source-layer': 'water',
        filter: ['==', ['geometry-type'], 'LineString'],
        paint: {
          'line-color': palette.water,
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 16, 3],
        },
      },

      /*
       * Las vías van en dos capas: primero el contorno y encima el relleno.
       * Es lo que hace que dos calles que se cruzan se lean como un cruce y
       * no como una mancha.
       */
      {
        id: 'vias-contorno',
        type: 'line',
        source: 'base',
        'source-layer': 'roads',
        filter: ['in', ['get', 'highway'], ['literal', [...MAJOR, ...MEDIUM]]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': palette.lineStrong,
          'line-width': roadWidth(3.4) as never,
        },
      },
      {
        id: 'vias-menores',
        type: 'line',
        source: 'base',
        'source-layer': 'roads',
        filter: ['!', ['in', ['get', 'highway'], ['literal', [...MAJOR, ...MEDIUM]]]],
        minzoom: 13,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        // Vías blancas sobre el terreno, también las menores.
        paint: {
          'line-color': palette.surface,
          'line-width': roadWidth(1.4) as never,
        },
      },
      {
        id: 'vias',
        type: 'line',
        source: 'base',
        'source-layer': 'roads',
        filter: ['in', ['get', 'highway'], ['literal', [...MAJOR, ...MEDIUM]]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': palette.surface,
          'line-width': roadWidth(2.2) as never,
        },
      },

      {
        id: 'edificios',
        type: 'fill',
        source: 'base',
        'source-layer': 'buildings',
        minzoom: 15,
        paint: { 'fill-color': palette.line, 'fill-opacity': 0.7 },
      },

      {
        id: 'nombres-via',
        type: 'symbol',
        source: 'base',
        'source-layer': 'roads',
        minzoom: 15,
        filter: ['has', 'name'],
        layout: {
          'symbol-placement': 'line',
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
        },
        paint: {
          'text-color': palette.inkMuted,
          'text-halo-color': palette.land,
          'text-halo-width': 1.2,
        },
      },
      {
        id: 'lugares',
        type: 'symbol',
        source: 'base',
        'source-layer': 'places',
        filter: ['has', 'name'],
        layout: {
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': [
            'interpolate',
            ['linear'],
            ['zoom'],
            10,
            ['case', ['==', ['get', 'place'], 'town'], 13, 10],
            15,
            ['case', ['==', ['get', 'place'], 'town'], 16, 12],
          ],
          'text-anchor': 'center',
          'text-max-width': 8,
        },
        paint: {
          'text-color': palette.ink,
          'text-halo-color': palette.land,
          'text-halo-width': 1.5,
        },
      },
    ],
  };
}

/** El archivo de teselas de Sogamoso. */
export const TILES_URL = '/tiles/sogamoso.pmtiles';

/** La plaza de Sogamoso: centro del mapa mientras no se sabe dónde está el taxi. */
export const CENTRO_DEL_MAPA: [number, number] = [-72.9279, 5.7148];

/**
 * El archivo de teselas leído de una vez y guardado en memoria (3,7 MB). Lo
 * usa la aplicación de Android: su WebView no acepta las respuestas por
 * trozos que la aplicación le sirve desde sus propios archivos, así que se
 * pide entero (una respuesta normal) y los trozos se toman de aquí.
 */
class ArchivoEntero implements Source {
  private readonly datos: Promise<ArrayBuffer>;

  constructor(private readonly url: string) {
    this.datos = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`No se pudo leer el mapa (${r.status})`);
      return r.arrayBuffer();
    });
  }

  getKey(): string {
    return this.url;
  }

  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const datos = await this.datos;
    return { data: datos.slice(offset, offset + length) };
  }
}

/** Una sola vez por página: registrar el protocolo dos veces lanza error. */
let protocoloRegistrado = false;

/**
 * `entero`: el archivo de una vez, para el WebView de Android; si no, por
 * trozos, como el panel. `abierto`: el que la aplicación del cliente ya
 * empezó a leer (31/12/2026).
 */
export function registrarPmtiles(entero = false, abierto?: PMTiles): void {
  if (protocoloRegistrado) return;
  const protocolo = new Protocol();
  if (entero) protocolo.add(new PMTiles(new ArchivoEntero(TILES_URL)));
  else if (abierto) protocolo.add(abierto);
  addProtocol('pmtiles', protocolo.tile);
  protocoloRegistrado = true;
}
