import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { generarExcel } from './exports.xlsx';
import { generarPdf } from './exports.pdf';

/**
 * Arma el archivo de una exportación en un hilo aparte (24/12/2026).
 *
 * Un Excel de tres meses —37.500 carreras— tenía al proceso diez segundos sin
 * atender a nadie: ni a quien aceptaba una carrera ni las ubicaciones. En su
 * hilo tarda lo mismo, pero el despacho sigue; y si se queda sin memoria, cae
 * el hilo y no la API.
 */
export type PedidoDeArchivo =
  | { formato: 'pdf'; periodo: Parameters<typeof generarPdf>[0]; opciones: Parameters<typeof generarPdf>[1] }
  | { formato: 'xlsx'; periodo: Parameters<typeof generarExcel>[0]; opciones: Parameters<typeof generarExcel>[1] };

const MARCA = 'sogataxi:exportacion';
const MEMORIA_MB = 1_024;
const TOPE_MS = 5 * 60_000;

const armar = (p: PedidoDeArchivo): Promise<Buffer> =>
  p.formato === 'pdf' ? generarPdf(p.periodo, p.opciones) : generarExcel(p.periodo, p.opciones);

export async function armarArchivo(pedido: PedidoDeArchivo): Promise<Buffer> {
  const archivo = join(__dirname, 'exports.hilo.js');
  // En las pruebas se corre desde el código sin compilar: ahí se arma aquí mismo.
  if (!existsSync(archivo)) return armar(pedido);

  const hilo = new Worker(archivo, {
    workerData: { marca: MARCA, pedido },
    resourceLimits: { maxOldGenerationSizeMb: MEMORIA_MB },
  });
  let reloj: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Buffer>((listo, fallo) => {
      reloj = setTimeout(() => fallo(new Error('El archivo tardó demasiado: pida un periodo más corto')), TOPE_MS);
      hilo.once('message', (r: { bytes?: Uint8Array; error?: string }) =>
        r.bytes ? listo(Buffer.from(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength)) : fallo(new Error(r.error ?? 'No se pudo armar el archivo')),
      );
      hilo.once('error', (error: Error & { code?: string }) =>
        fallo(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new Error('Son demasiadas carreras para un solo archivo: pida un periodo más corto') : error),
      );
      hilo.once('exit', () => fallo(new Error('El archivo no se terminó de armar')));
    });
  } finally {
    clearTimeout(reloj);
    await hilo.terminate();
  }
}

/* Lo que corre dentro del hilo. */
const datos = workerData as { marca?: string; pedido?: PedidoDeArchivo } | null;
if (!isMainThread && parentPort && datos?.marca === MARCA && datos.pedido) {
  const salida = parentPort;
  armar(datos.pedido)
    .then((contenido) => salida.postMessage({ bytes: new Uint8Array(contenido) }))
    .catch((error: unknown) => salida.postMessage({ error: error instanceof Error ? error.message : String(error) }));
}
