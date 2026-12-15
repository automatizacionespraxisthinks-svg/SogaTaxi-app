import type { Map as MapLibreMap } from 'maplibre-gl';
import type { Driver, RideStatus } from '@tax/shared';
import { token } from './style';
import { variableDelTaxi } from './taxis';

/*
 * Los taxis como carros vistos desde arriba en los mapas del panel
 * (14/12/2026, dibujo aprobado): el mismo carro de la app del conductor,
 * amarillo, con el borde y el letrero del color de su estado. El dibujo se
 * copió de `apps/driver/src/mapa/MapaDeTaxis.ts`: si se cambia uno, cambiar
 * el otro.
 */

/** El amarillo de la carrocería, el mismo de la app del conductor. */
const AMARILLO_TAXI = '#F7C600';

/** Los colores de estado que puede tener un taxi en el mapa (ver `taxis.ts`). */
const VARIABLES_DE_ESTADO = [
  '--estado-disponible',
  '--estado-en-camino',
  '--estado-en-lugar',
  '--estado-en-curso',
  '--estado-buscando',
  '--estado-pausa',
  '--line-strong',
] as const;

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

/** El nombre de la imagen del carro de un taxi, según su estado y el de su carrera. */
export const imagenDelCarro = (status: Driver['status'], carrera?: RideStatus) => `carro${variableDelTaxi(status, carrera)}`;

/** Monta en el mapa un carro por color de estado. Las imágenes se pierden con el estilo: llamar al montar las capas. */
export function ponerCarros(mapa: MapLibreMap): void {
  for (const variable of VARIABLES_DE_ESTADO) {
    const nombre = `carro${variable}`;
    if (mapa.hasImage(nombre)) continue;
    const color = token(variable, '#6B7280');
    mapa.addImage(nombre, dibujarCarro(AMARILLO_TAXI, color, color), { pixelRatio: NITIDEZ });
  }
}

/** El tamaño del carro según el acercamiento: de lejos chico para que no se tapen. */
export const TAMANO_DEL_CARRO = ['interpolate', ['linear'], ['zoom'], 11, 0.36, 13, 0.55, 15, 0.78, 17, 1.05] as const;

/*
 * El rumbo de cada taxi (hacia dónde apunta la trompa). Desde el 14/12/2026
 * lo manda el servidor (ver `siguienteRumbo` en la API); el cálculo de aquí
 * queda solo por si llega un conductor sin ese dato.
 */
const TRAMO_PARA_RUMBO_M = 15;
const rumbos = new Map<string, { lat: number; lng: number; rumbo: number }>();

/**
 * Hacia dónde apunta el taxi, en grados desde el norte. Manda el del servidor
 * (14/12/2026): lo mide desde que el taxi se mueve, no desde que se abrió el
 * panel, y no voltea el carro por un salto del GPS. Sin él (API de antes),
 * se calcula aquí; 0 si aún no se ha movido.
 */
export function rumboDe(id: string, p: { lat: number; lng: number }, delServidor?: number | null): number {
  if (delServidor != null && Number.isFinite(delServidor)) {
    rumbos.set(id, { lat: p.lat, lng: p.lng, rumbo: delServidor });
    return delServidor;
  }
  // Nulo: el servidor aún no lo sabe (no se ha movido). Adivinarlo aquí lo voltearía con un salto del GPS.
  if (delServidor === null) return rumbos.get(id)?.rumbo ?? 0;
  const antes = rumbos.get(id);
  if (!antes) {
    rumbos.set(id, { lat: p.lat, lng: p.lng, rumbo: 0 });
    return 0;
  }
  const rad = Math.PI / 180;
  const dy = (p.lat - antes.lat) * 111_320;
  const dx = (p.lng - antes.lng) * 111_320 * Math.cos(p.lat * rad);
  if (Math.hypot(dx, dy) < TRAMO_PARA_RUMBO_M) return antes.rumbo;
  const rumbo = (Math.atan2(dx, dy) / rad + 360) % 360;
  rumbos.set(id, { lat: p.lat, lng: p.lng, rumbo });
  return rumbo;
}

/*
 * La píldora del número del móvil, debajo del carro: blanca en SDF, el mapa
 * la pinta del color del estado y la estira al ancho del número.
 */
export const ICONO_PILDORA = 'pildora-del-movil';
const PILDORA = { ancho: 48, alto: 32, radio: 16 } as const;

export function ponerPildora(mapa: MapLibreMap): void {
  if (mapa.hasImage(ICONO_PILDORA)) return;
  const lienzo = document.createElement('canvas');
  lienzo.width = PILDORA.ancho;
  lienzo.height = PILDORA.alto;
  const c = lienzo.getContext('2d')!;
  c.fillStyle = '#ffffff';
  c.beginPath();
  c.roundRect(1, 1, PILDORA.ancho - 2, PILDORA.alto - 2, PILDORA.radio - 1);
  c.fill();
  const r = PILDORA.radio;
  mapa.addImage(ICONO_PILDORA, c.getImageData(0, 0, PILDORA.ancho, PILDORA.alto), {
    pixelRatio: 2,
    sdf: true,
    stretchX: [[r, PILDORA.ancho - r]],
    stretchY: [[r - 2, PILDORA.alto - r + 2]],
    content: [r - 6, 4, PILDORA.ancho - r + 6, PILDORA.alto - 4],
  });
}
