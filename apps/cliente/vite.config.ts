import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { colorDeMarca, colorDeTema } from '../../packages/ui/marca.vite';
import { copiarWorkerDeMapLibre } from '../driver/maplibre.vite';

const ruta = (relativa: string) => fileURLToPath(new URL(relativa, import.meta.url));

/** iPhone 6s, 7 y SE no pasan de iOS 15, y ahí la página salía en blanco (27/12/2026). */
const NAVEGADORES = ['es2020', 'safari15'];

/*
 * La aplicación del cliente (15/12/2026). Una sola, web e instalable, para
 * Android y iPhone. El mapa, la instalación y la vigilancia de versiones son
 * los de la aplicación del conductor (`@conductor`), sin copiarlos.
 */
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    copiarWorkerDeMapLibre(NAVEGADORES),
    colorDeTema('--ink'),
    VitePWA({
      // Escrito a mano para poder recibir los avisos con la aplicación cerrada.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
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
      injectManifest: {
        globPatterns: ['**/*.{js,mjs,css,html,png,woff2}'],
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
