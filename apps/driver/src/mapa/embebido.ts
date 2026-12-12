import type { MapaDeTaxis as Datos } from '@tax/shared';
import { MapaDeTaxis } from './MapaDeTaxis';

/**
 * El mapa de taxis dentro de la aplicación de Android (12/12/2026). La
 * aplicación lo abre en un WebView desde sus propios archivos (`mapa.html`),
 * pide los datos al servidor con su sesión y se los pasa aquí:
 *
 *   window.mapaSogataxi.poner(json)   los taxis
 *   window.mapaSogataxi.centrar()     el botón de centrar
 */
const mapa = new MapaDeTaxis(document.getElementById('mapa')!, { archivoEntero: true });

declare global {
  interface Window {
    mapaSogataxi: { poner: (datos: Datos | string) => void; centrar: () => void };
  }
}

window.mapaSogataxi = {
  poner: (datos) => mapa.poner(typeof datos === 'string' ? (JSON.parse(datos) as Datos) : datos),
  centrar: () => mapa.centrar(),
};
