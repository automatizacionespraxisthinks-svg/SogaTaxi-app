import { AttributionControl, LngLatBounds, Map as MapaBase, type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { EstadoEnElMapa, MapaDeTaxis as Datos } from '@tax/shared';
import { CENTRO_DEL_MAPA, PALETA, TILES_URL, buildStyle, registrarPmtiles } from './estilo';

/**
 * El mapa de taxis conectados (12/12/2026). Lo usan la PWA y, dentro de un
 * WebView, la aplicación de Android: aquí no hay React ni pedidos al
 * servidor, solo el mapa. Quien lo usa le pasa los datos con `poner`.
 *
 * Cada taxi es un carro amarillo visto desde arriba, girado hacia donde va.
 * Su estado va en el borde y en el letrero del techo, con los colores del
 * panel: verde libre, azul en camino, morado en el lugar, azul petróleo en
 * carrera (opción D, elegida el 12/12/2026). El propio va en negro con borde
 * amarillo y «TÚ» debajo. Entre una posición y la siguiente, cada carro se
 * desliza en un segundo: así el mapa se ve vivo aunque solo se pida cada 10 s.
 */

export const COLOR_DEL_ESTADO: Record<EstadoEnElMapa, string> = {
  libre: '#028E33',
  en_camino: '#1F5FD1',
  en_el_lugar: '#7B2FB5',
  en_curso: '#0A6C8C',
};

const TINTA = '#141414';
const AMARILLO = '#FBD31A';
/** La carrocería de los taxis: el amarillo de taxi, un poco más hondo que el de la marca. */
const AMARILLO_TAXI = '#F7C600';
const DESLIZ_MS = 1000;
const YO = '__yo__';

interface Punto {
  lat: number;
  lng: number;
  rumbo: number;
  estado: EstadoEnElMapa | 'yo';
}

/** Aclara (`t` > 0) u oscurece (`t` < 0) un color `#RRGGBB`. */
function matiz(hex: string, t: number): string {
  const n = parseInt(hex.slice(1), 16);
  const canal = (v: number) => Math.round(t >= 0 ? v + (255 - v) * t : v * (1 + t));
  return `rgb(${canal((n >> 16) & 255)},${canal((n >> 8) & 255)},${canal(n & 255)})`;
}

/** Resolución del dibujo: 3 píxeles por unidad, nítido en pantallas densas. */
const NITIDEZ = 3;

/**
 * Un sedán visto desde arriba, con la trompa al norte. Carrocería con volumen
 * (luz al centro, sombra a los costados), vidrios oscuros con reflejo,
 * espejos, luces delanteras y traseras, y el letrero de taxi en el techo.
 * `halo` es el borde que lo despega del mapa: blanco en los demás, amarillo
 * en el propio.
 */
export function dibujarCarro(color: string, halo: string, letrero: string, escala = 1): ImageData {
  const r = NITIDEZ * escala;
  const ancho = Math.round(32 * r);
  const alto = Math.round(58 * r);
  const lienzo = document.createElement('canvas');
  lienzo.width = ancho;
  lienzo.height = alto;
  const c = lienzo.getContext('2d')!;
  c.scale(r, r);
  c.translate(0, 1);

  const carroceria = () => {
    c.beginPath();
    c.moveTo(10, 5.5);
    c.quadraticCurveTo(16, 3.8, 22, 5.5);
    c.quadraticCurveTo(26.2, 6.6, 26.4, 12.5);
    c.lineTo(26.6, 41);
    c.quadraticCurveTo(26.4, 50.4, 21.6, 51.4);
    c.quadraticCurveTo(16, 52.4, 10.4, 51.4);
    c.quadraticCurveTo(5.6, 50.4, 5.4, 41);
    c.lineTo(5.6, 12.5);
    c.quadraticCurveTo(5.8, 6.6, 10, 5.5);
    c.closePath();
  };
  const vidrio = (y0: number, y1: number) => {
    const g = c.createLinearGradient(0, y0, 0, y1);
    g.addColorStop(0, '#2B3A45');
    g.addColorStop(1, '#141B21');
    return g;
  };

  // Sombra en el piso y borde que lo despega del mapa.
  carroceria();
  c.shadowColor = 'rgba(0,0,0,0.38)';
  c.shadowBlur = 3.5;
  c.shadowOffsetY = 1.2;
  c.lineWidth = 3.2;
  c.lineJoin = 'round';
  c.strokeStyle = halo;
  c.stroke();
  c.shadowColor = 'transparent';

  // Espejos, bajo la carrocería para que nazcan de ella.
  c.fillStyle = matiz(color, -0.35);
  for (const x of [4.3, 27.7]) {
    c.beginPath();
    c.ellipse(x, 17.2, 1.9, 1.05, 0, 0, Math.PI * 2);
    c.fill();
  }

  // Carrocería: más clara al centro, más oscura a los lados.
  const cuerpo = c.createLinearGradient(5.4, 0, 26.6, 0);
  cuerpo.addColorStop(0, matiz(color, -0.38));
  cuerpo.addColorStop(0.2, color);
  cuerpo.addColorStop(0.5, matiz(color, 0.2));
  cuerpo.addColorStop(0.8, color);
  cuerpo.addColorStop(1, matiz(color, -0.38));
  carroceria();
  c.fillStyle = cuerpo;
  c.fill();
  c.lineWidth = 0.5;
  c.strokeStyle = 'rgba(0,0,0,0.35)';
  c.stroke();

  // Líneas del capó.
  c.strokeStyle = 'rgba(0,0,0,0.12)';
  c.lineWidth = 0.5;
  for (const x of [12.4, 19.6]) {
    c.beginPath();
    c.moveTo(x, 7.2);
    c.quadraticCurveTo(x + (x < 16 ? -0.6 : 0.6), 11, x + (x < 16 ? -0.9 : 0.9), 14.2);
    c.stroke();
  }

  // Parabrisas.
  c.beginPath();
  c.moveTo(7.9, 15.4);
  c.quadraticCurveTo(16, 12.6, 24.1, 15.4);
  c.lineTo(22.5, 22);
  c.quadraticCurveTo(16, 21, 9.5, 22);
  c.closePath();
  c.fillStyle = vidrio(13, 22);
  c.fill();
  // Reflejo del parabrisas.
  c.beginPath();
  c.moveTo(10.6, 15.2);
  c.lineTo(13.4, 14.4);
  c.lineTo(11.6, 20.6);
  c.lineTo(10.2, 20.9);
  c.closePath();
  c.fillStyle = 'rgba(255,255,255,0.22)';
  c.fill();

  // Ventanas de los costados.
  c.fillStyle = vidrio(22, 36);
  for (const x of [7.3, 23.1]) {
    c.beginPath();
    c.roundRect(x, 23, 1.6, 12.4, 0.8);
    c.fill();
  }

  // Techo, con su brillo.
  const techo = c.createLinearGradient(9.6, 0, 22.4, 0);
  techo.addColorStop(0, matiz(color, -0.12));
  techo.addColorStop(0.5, matiz(color, 0.28));
  techo.addColorStop(1, matiz(color, -0.12));
  c.beginPath();
  c.roundRect(9.6, 22.3, 12.8, 13.6, 2.6);
  c.fillStyle = techo;
  c.fill();

  // Letrero de taxi en el techo.
  c.beginPath();
  c.roundRect(12.2, 27.1, 7.6, 3.6, 1.2);
  c.fillStyle = letrero;
  c.fill();
  c.lineWidth = 0.5;
  c.strokeStyle = 'rgba(0,0,0,0.45)';
  c.stroke();

  // Vidrio de atrás.
  c.beginPath();
  c.moveTo(9.5, 36.3);
  c.quadraticCurveTo(16, 37.2, 22.5, 36.3);
  c.lineTo(23.6, 41.6);
  c.quadraticCurveTo(16, 43.2, 8.4, 41.6);
  c.closePath();
  c.fillStyle = vidrio(36, 43);
  c.fill();

  // Luces delanteras y traseras.
  c.fillStyle = '#FFF7D1';
  for (const x of [7.6, 20.4]) {
    c.beginPath();
    c.roundRect(x, 6.2, 4, 1.9, 0.95);
    c.fill();
  }
  c.fillStyle = '#E3343B';
  for (const x of [7.4, 20.6]) {
    c.beginPath();
    c.roundRect(x, 49.1, 4, 1.6, 0.8);
    c.fill();
  }
  return c.getImageData(0, 0, ancho, alto);
}

/** El giro más corto de `a` a `b`, en grados. */
function girar(a: number, b: number, t: number): number {
  const d = ((b - a + 540) % 360) - 180;
  return (a + d * t + 360) % 360;
}

export class MapaDeTaxis {
  private readonly mapa: MapaBase;
  private listo = false;
  private pendiente: Datos | null = null;
  private mostrados = new Map<string, Punto>();
  private animacion = 0;
  private yoCentrado = false;
  private ultimoYo: { lat: number; lng: number } | null = null;

  /** `archivoEntero`: lo pide el WebView de Android (ver `registrarPmtiles`). */
  constructor(contenedor: HTMLElement, opciones: { archivoEntero?: boolean } = {}) {
    registrarPmtiles(opciones.archivoEntero === true);
    this.mapa = new MapaBase({
      container: contenedor,
      style: buildStyle(TILES_URL, PALETA),
      center: CENTRO_DEL_MAPA,
      zoom: 14,
      minZoom: 11,
      maxZoom: 18,
      // Arriba: abajo va la leyenda de colores.
      attributionControl: false,
      // Se mira y se mueve con el dedo; sin girar ni inclinar, que confunde.
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
    });
    this.mapa.touchZoomRotate.disableRotation();
    this.mapa.addControl(new AttributionControl({ compact: true }), 'top-right');
    // Que un fallo del mapa se lea en el registro (en Android, el del WebView), no «[object Object]».
    this.mapa.on('error', (e) => console.warn('[mapa]', String((e.error as Error | undefined)?.message ?? e.error)));
    this.mapa.on('load', () => {
      for (const [estado, color] of Object.entries(COLOR_DEL_ESTADO)) {
        this.mapa.addImage(`carro-${estado}`, dibujarCarro(AMARILLO_TAXI, color, color), { pixelRatio: NITIDEZ });
      }
      this.mapa.addImage('carro-yo', dibujarCarro('#2A2E33', AMARILLO, AMARILLO, 1.15), { pixelRatio: NITIDEZ });
      this.mapa.addSource('taxis', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      this.mapa.addLayer({
        id: 'taxis',
        type: 'symbol',
        source: 'taxis',
        filter: ['!=', ['get', 'estado'], 'yo'],
        layout: {
          'icon-image': ['concat', 'carro-', ['get', 'estado']],
          'icon-rotate': ['get', 'rumbo'],
          'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.5, 15, 0.78, 17, 1.05],
        },
      });
      this.mapa.addLayer({
        id: 'yo',
        type: 'symbol',
        source: 'taxis',
        filter: ['==', ['get', 'estado'], 'yo'],
        layout: {
          'icon-image': 'carro-yo',
          'icon-rotate': ['get', 'rumbo'],
          'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.6, 15, 0.9, 17, 1.15],
          'text-field': 'TÚ',
          'text-font': ['Noto Sans Regular'],
          'text-size': 13,
          'text-offset': [0, 2.4],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': AMARILLO, 'text-halo-color': TINTA, 'text-halo-width': 4 },
      });
      this.listo = true;
      if (this.pendiente) this.poner(this.pendiente);
    });
  }

  /** Los taxis nuevos: cada carro se desliza desde donde estaba. */
  poner(datos: Datos): void {
    if (!this.listo) {
      this.pendiente = datos;
      return;
    }
    this.pendiente = null;
    const destino = new Map<string, Punto>();
    for (const t of datos.taxis) {
      const antes = this.mostrados.get(t.id);
      destino.set(t.id, { lat: t.lat, lng: t.lng, rumbo: t.rumbo ?? antes?.rumbo ?? 0, estado: t.estado });
    }
    if (datos.yo) {
      const antes = this.mostrados.get(YO);
      destino.set(YO, { lat: datos.yo.lat, lng: datos.yo.lng, rumbo: datos.yo.rumbo ?? antes?.rumbo ?? 0, estado: 'yo' });
      this.ultimoYo = { lat: datos.yo.lat, lng: datos.yo.lng };
    }
    // La primera vez, que quepan todos: el propio y los demás.
    if (!this.yoCentrado && destino.size > 0) {
      this.yoCentrado = true;
      const caja = new LngLatBounds();
      for (const p of destino.values()) caja.extend([p.lng, p.lat]);
      this.mapa.fitBounds(caja, { padding: { top: 50, bottom: 90, left: 40, right: 40 }, maxZoom: 15, duration: 0 });
    }
    const desde = new Map(this.mostrados);
    cancelAnimationFrame(this.animacion);
    const inicio = performance.now();
    const paso = (ahora: number) => {
      const t = Math.min(1, (ahora - inicio) / DESLIZ_MS);
      const suave = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const actuales = new Map<string, Punto>();
      for (const [id, fin] of destino) {
        const ini = desde.get(id) ?? fin;
        actuales.set(id, {
          lat: ini.lat + (fin.lat - ini.lat) * suave,
          lng: ini.lng + (fin.lng - ini.lng) * suave,
          rumbo: girar(ini.rumbo, fin.rumbo, suave),
          estado: fin.estado,
        });
      }
      this.mostrados = actuales;
      this.pintar();
      if (t < 1) this.animacion = requestAnimationFrame(paso);
    };
    this.animacion = requestAnimationFrame(paso);
  }

  /** Vuelve a poner el propio taxi en el centro. */
  centrar(): void {
    if (this.ultimoYo) this.mapa.easeTo({ center: [this.ultimoYo.lng, this.ultimoYo.lat], zoom: Math.max(this.mapa.getZoom(), 15) });
  }

  destruir(): void {
    cancelAnimationFrame(this.animacion);
    this.mapa.remove();
  }

  private pintar(): void {
    const fuente = this.mapa.getSource<GeoJSONSource>('taxis');
    if (!fuente) return;
    fuente.setData({
      type: 'FeatureCollection',
      features: [...this.mostrados.entries()].map(([id, p]) => ({
        type: 'Feature',
        id: undefined,
        properties: { id, estado: p.estado, rumbo: p.rumbo },
        geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      })),
    });
  }
}
