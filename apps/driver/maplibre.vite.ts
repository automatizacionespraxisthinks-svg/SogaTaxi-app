import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { transformWithEsbuild, type Plugin } from 'vite';

/*
 * El mismo complemento del panel (`apps/admin/vite.config.ts`), para el mapa
 * de taxis de la aplicación del conductor (12/12/2026). Lo usan la PWA y el
 * paquete del mapa que va dentro de la aplicación de Android.
 */

const resolvePath = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * Copia el worker de MapLibre junto al paquete compilado.
 *
 * MapLibre v6 resuelve su worker EN TIEMPO DE EJECUCIÓN, como hermano de su
 * propio módulo:
 *
 *   const n = new URL('./maplibre-gl-worker.mjs', import.meta.url);
 *
 * Es una cadena construida al vuelo, así que Vite no puede detectarla y nunca
 * emite ese archivo. En desarrollo no se nota —`optimizeDeps.exclude` sirve
 * MapLibre desde `node_modules`, donde el hermano existe— pero compilado el
 * bundle vive en `/assets/` y pide `/assets/maplibre-gl-worker.mjs`, que no
 * está: la petición cae en el `index.html` del SPA, llega como `text/html` y
 * el navegador la rechaza por tipo MIME.
 *
 * El síntoma es un mapa en blanco con los controles intactos y un único
 * «Worker failed to load» en la consola, sin que falle ninguna tesela.
 *
 * Si algún día MapLibre cambia el nombre del archivo, esto rompe la
 * compilación en vez de publicar un mapa vacío: es la diferencia entre
 * enterarse al compilar o en producción.
 */
const NOMBRE_WORKER = 'assets/maplibre-gl-worker.mjs';

/** Con `navegadores`, además lo traduce para los que no entienden el original. */
export function copiarWorkerDeMapLibre(navegadores?: string[]): Plugin {
  return {
    name: 'maplibre-worker',
    apply: 'build',
    async generateBundle() {
      /*
       * Se busca por ruta y no con `require.resolve('maplibre-gl')`: el
       * paquete declara `exports` sin entrada CommonJS, así que resolverlo
       * por nombre falla. Con pnpm, `node_modules/maplibre-gl` es un enlace
       * al almacén y la ruta funciona igual.
       */
      const candidatos = [
        resolvePath('./node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs'),
        resolvePath('../../node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs'),
      ];

      let contenido: Buffer | undefined;
      for (const origen of candidatos) {
        try {
          contenido = readFileSync(origen);
          break;
        } catch {
          // Se prueba la siguiente ubicación.
        }
      }

      if (!contenido) {
        throw new Error(
          'No se encontró maplibre-gl-worker.mjs en ninguna de estas rutas:\n  ' +
            candidatos.join('\n  ') +
            '\nSin él el mapa compila pero sale en blanco; revisa si la versión cambió el nombre.',
        );
      }

      this.emitFile({
        type: 'asset',
        // Nombre exacto y sin hash: es el que MapLibre pide por su cuenta.
        fileName: NOMBRE_WORKER,
        source: navegadores
          ? (await transformWithEsbuild(contenido.toString('utf8'), 'worker.mjs', { target: navegadores, minify: true, sourcemap: false })).code
          : contenido,
      });
    },

    /*
     * Comprobación de que el nombre sigue siendo el que MapLibre pide.
     *
     * Emitir el archivo no basta: si una versión futura cambia el nombre,
     * este plugin publicaría el viejo, MapLibre pediría el nuevo y el mapa
     * volvería a salir vacío sin que nadie se entere hasta producción. Se
     * busca la cadena en el paquete compilado; si no aparece, se rompe la
     * compilación, que es cuando cuesta barato.
     */
    writeBundle(_opciones, paquete) {
      const codigo = Object.values(paquete)
        .filter((salida) => salida.type === 'chunk')
        .map((salida) => (salida as { code: string }).code)
        .join('');

      if (!codigo.includes(NOMBRE_WORKER.replace('assets/', ''))) {
        throw new Error(
          'El paquete compilado ya no menciona ' +
            NOMBRE_WORKER.replace('assets/', '') +
            '. Probablemente MapLibre cambió el nombre de su worker: ' +
            'actualiza NOMBRE_WORKER o el mapa saldrá en blanco en producción.',
        );
      }
    },
  };
}
