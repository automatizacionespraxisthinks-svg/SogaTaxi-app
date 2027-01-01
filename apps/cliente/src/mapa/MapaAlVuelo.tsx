import { useEffect, useState, type ComponentProps } from 'react';
import { PMTiles } from 'pmtiles';
// Con la aplicación y no con el motor: si fallaba solo este archivo, al reintentar no se volvía a pedir.
import 'maplibre-gl/dist/maplibre-gl.css';
import type { MapaDelViaje as Viaje, MapaParaEscoger as Escoger } from './Mapa';

/*
 * El motor del mapa pesa más que todo lo demás junto, y va aparte
 * (31/12/2026): con él adentro, un celular modesto con 4G no mostraba nada en
 * tres segundos, ni siquiera los botones. Se pide apenas abre la aplicación,
 * sin esperar a que haga falta.
 */

type Motor = typeof import('./Mapa');

declare const __VERSION_DE_MAPLIBRE__: string;

let motor: Motor | null = null;
let bajando: Promise<Motor> | null = null;

const espera = (ms: number) => new Promise((listo) => window.setTimeout(listo, ms));

/** El índice del archivo del mapa: MapLibre lo encuentra ya leído. La dirección, igual que `TILES_URL`. */
const nuevoArchivo = () => new PMTiles('/tiles/sogamoso.pmtiles');
let archivo = nuevoArchivo();
export const archivoDelMapa = () => archivo;

/** Si la lectura falla, ese archivo se queda con la falla guardada: se empieza con otro. */
function leerIndice(): Promise<unknown> {
  return archivo.getHeader().catch((e: unknown) => {
    archivo = nuevoArchivo();
    throw e;
  });
}

async function bajar(): Promise<Motor> {
  for (let intento = 1; ; intento++) {
    try {
      const [m] = await Promise.all([import('./Mapa'), leerIndice()]);
      return m;
    } catch (e) {
      if (intento === 4) throw e;
      await espera(intento * 1500);
    }
  }
}

function pedirMotor(): Promise<Motor> {
  bajando ??= bajar().then(
    (m) => (motor = m),
    (e: unknown) => {
      bajando = null;
      throw e;
    },
  );
  return bajando;
}

/** Todo lo que el mapa pediría uno por uno, a la vez. */
export function adelantarMapa(): void {
  void pedirMotor().catch(() => undefined);
  // Sin las letras no pinta ni las calles. Quedan guardadas un año.
  void fetch('/fonts/Noto%20Sans%20Regular/0-255.pbf')
    .then((r) => r.blob())
    .catch(() => undefined);
  // Su segundo programa. En las siguientes aperturas ya está guardado (`sw.ts`).
  if (import.meta.env.PROD && !navigator.serviceWorker?.controller) {
    void fetch(`/assets/maplibre-gl-worker.mjs?v=${__VERSION_DE_MAPLIBRE__}`)
      .then((r) => r.blob())
      .catch(() => undefined);
  }
}

let avisar: () => void;
/** Se cumple cuando el primer mapa terminó de dibujarse. */
export const mapaDibujado = new Promise<void>((listo) => (avisar = listo));
export const alDibujarElMapa = () => avisar();

function useMotor(): { listo: Motor | null; falla: boolean } {
  const [listo, setListo] = useState(motor);
  const [falla, setFalla] = useState(false);
  useEffect(() => {
    if (listo) return;
    let vivo = true;
    let otra = 0;
    // Sin señal se dice, y se sigue intentando: cuando vuelve, el mapa abre solo.
    const intentar = () =>
      void pedirMotor().then(
        (m) => vivo && setListo(m),
        () => {
          if (!vivo) return;
          setFalla(true);
          otra = window.setTimeout(intentar, 5000);
        },
      );
    intentar();
    return () => {
      vivo = false;
      window.clearTimeout(otra);
    };
  }, [listo]);
  return { listo, falla };
}

export function MapaParaEscoger(props: ComponentProps<typeof Escoger>) {
  const { listo, falla } = useMotor();
  if (listo) return <listo.MapaParaEscoger {...props} />;
  return <div className="mapa">{falla && <p className="sin-mapa">El mapa no abrió. Escriba la dirección abajo.</p>}</div>;
}

export function MapaDelViaje(props: ComponentProps<typeof Viaje>) {
  const { listo, falla } = useMotor();
  if (listo) return <listo.MapaDelViaje {...props} />;
  return (
    <div className="mapa">
      {falla && <p className="sin-mapa">El mapa no abrió.</p>}
      {props.children}
    </div>
  );
}
