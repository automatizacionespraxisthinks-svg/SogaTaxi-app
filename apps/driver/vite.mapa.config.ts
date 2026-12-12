import { cpSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { copiarWorkerDeMapLibre } from './maplibre.vite';

/**
 * El paquete del mapa de taxis para la aplicación de Android (12/12/2026):
 * `pnpm --filter @tax/driver build:mapa-android`. Deja `mapa.html`, su
 * código, las teselas de Sogamoso y las letras en los archivos de la
 * aplicación (`app/src/main/assets/mapa`), que los sirve a su WebView sin
 * pedir nada a internet. Hay que volver a correrlo si cambia `src/mapa`.
 */
const resolvePath = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const SALIDA = resolvePath('../conductor-android/app/src/main/assets/mapa');

function copiarTeselasYLetras(): Plugin {
  return {
    name: 'teselas-y-letras',
    apply: 'build',
    closeBundle() {
      cpSync(resolvePath('./public/tiles'), `${SALIDA}/tiles`, { recursive: true });
      cpSync(resolvePath('./public/fonts'), `${SALIDA}/fonts`, { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [copiarWorkerDeMapLibre(), copiarTeselasYLetras()],
  resolve: {
    alias: {
      '@tax/shared': resolvePath('../../packages/shared/src/index.ts'),
    },
  },
  publicDir: false,
  build: {
    outDir: SALIDA,
    emptyOutDir: true,
    rollupOptions: { input: resolvePath('./mapa.html') },
  },
});
