import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { colorDeMarca, colorDeTema } from '../../packages/ui/marca.vite';
import { copiarWorkerDeMapLibre } from '../driver/maplibre.vite';

const ruta = (relativa: string) => fileURLToPath(new URL(relativa, import.meta.url));

/** La que MapLibre le pone a la dirección de su worker (`MapaAlVuelo.tsx`). */
const VERSION_DE_MAPLIBRE = (JSON.parse(readFileSync(ruta('./node_modules/maplibre-gl/package.json'), 'utf8')) as { version: string }).version;

/** iPhone 6s, 7 y SE no pasan de iOS 15, y ahí la página salía en blanco (27/12/2026). */
const NAVEGADORES = ['es2020', 'safari15'];

/**
 * El motor del mapa se empieza a bajar desde el HTML (31/12/2026), sin esperar
 * a que corra la aplicación: es un segundo menos la primera vez.
 */
function adelantarMotorDelMapa(): Plugin {
  return {
    name: 'adelantar-motor-del-mapa',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, { bundle }) {
        const motor = Object.values(bundle ?? {}).find((s) => s.type === 'chunk' && s.facadeModuleId?.endsWith('/src/mapa/Mapa.tsx'));
        if (!motor) throw new Error('No salió aparte el motor del mapa (`src/mapa/Mapa.tsx`): la primera apertura volvería a ser lenta.');
        return [{ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: `/${motor.fileName}` }, injectTo: 'head' }];
      },
    },
  };
}

/*
 * La aplicación del cliente (15/12/2026). Una sola, web e instalable, para
 * Android y iPhone. El mapa, la instalación y la vigilancia de versiones son
 * los de la aplicación del conductor (`@conductor`), sin copiarlos.
 */
export default defineConfig({
  define: { __VERSION_DE_MAPLIBRE__: JSON.stringify(VERSION_DE_MAPLIBRE) },
  plugins: [
    react(),
    tailwindcss(),
    copiarWorkerDeMapLibre(NAVEGADORES),
    adelantarMotorDelMapa(),
    colorDeTema('--ink'),
    VitePWA({
      // Escrito a mano para poder recibir los avisos con la aplicación cerrada.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      // Lo registra `main.tsx`, cuando ya no estorba.
      injectRegister: false,
      manifest: {
        name: 'SOGATAXI · Pida su taxi',
        short_name: 'SOGATAXI',
        description: 'Pida su taxi en Sogamoso y vea por dónde viene.',
        lang: 'es-CO',
        start_url: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: colorDeMarca('--bg'),
        theme_color: colorDeMarca('--ink'),
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      // Los íconos grandes (400 KB) son para instalar: guardarlos en la primera
      // apertura le quitaba la señal al mapa (31/12/2026).
      includeManifestIcons: false,
      injectManifest: {
        globPatterns: ['**/*.{js,mjs,css,html,woff2}', 'icon-192.png', 'badge-96.png'],
        // El worker del mapa no lleva hash en el nombre (27/12/2026): sin su
        // revisión, al actualizar MapLibre el celular se quedaba con el viejo.
        dontCacheBustURLsMatching: /^assets\/(?!maplibre-gl-worker)/,
      },
      devOptions: { enabled: true, type: 'module', navigateFallback: 'index.html' },
    }),
  ],
  resolve: {
    alias: {
      '@conductor': ruta('../driver/src'),
      '@tax/shared': ruta('../../packages/shared/src/index.ts'),
      '@tax/ui': ruta('../../packages/ui/src/index.ts'),
      '@': ruta('./src'),
    },
    dedupe: ['react', 'react-dom', 'motion', 'maplibre-gl', 'pmtiles'],
  },
  // Pre-empaquetado, MapLibre no encuentra su worker en desarrollo.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  server: { port: 5175 },
  build: { target: NAVEGADORES, sourcemap: false },
});
