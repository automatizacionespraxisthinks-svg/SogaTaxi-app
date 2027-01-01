import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AttributionControl, LngLatBounds, Map as MapaBase, Marker } from 'maplibre-gl';
import type { Point, TaxiDelViaje } from '@tax/shared';
import { dibujarCarro } from '@conductor/mapa/MapaDeTaxis';
import { CENTRO_DEL_MAPA, PALETA, TILES_URL, buildStyle, registrarPmtiles } from '@conductor/mapa/estilo';
import { Locate } from 'lucide-react';
import { leer } from '../api/almacen';
import { alDibujarElMapa, archivoDelMapa } from './MapaAlVuelo';

/** El mismo mapa de Sogamoso del panel y de los conductores: propio, sin costo por consulta. */
function crearMapa(contenedor: HTMLElement, punto: Point | null): MapaBase {
  registrarPmtiles(false, archivoDelMapa());
  // Mientras se sabe dónde está, donde pidió la última vez: casi siempre es ahí
  // mismo, y no se baja el centro para después bajar su barrio (31/12/2026).
  const centro = punto ?? leer<{ punto: Point }[]>('recientes', [])[0]?.punto ?? null;
  const mapa = new MapaBase({
    container: contenedor,
    style: buildStyle(TILES_URL, PALETA),
    center: centro ? [centro.lng, centro.lat] : CENTRO_DEL_MAPA,
    zoom: centro ? 16.5 : 15,
    minZoom: 10,
    maxZoom: 18.5,
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    // Más nitidez no se nota y a un celular modesto le cuesta el doble dibujar.
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
  });
  mapa.touchZoomRotate.disableRotation();
  mapa.addControl(new AttributionControl({ compact: true }), 'top-left');
  mapa.once('idle', alDibujarElMapa);
  // En un celular el crédito abierto tapa media pantalla: empieza recogido.
  mapa.once('load', () => contenedor.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
  mapa.on('error', (e) => console.warn('[mapa]', String((e.error as Error | undefined)?.message ?? e.error)));
  return mapa;
}

function Pin() {
  return (
    <svg width="42" height="54" viewBox="-21 -50 42 54" aria-hidden>
      <path d="M0 0C-5 -12 -16 -17 -16 -30a16 16 0 0 1 32 0C16 -17 5 -12 0 0z" fill="#141414" stroke="#fff" strokeWidth="2.5" />
      <circle cy="-30" r="6" fill="#fff" />
    </svg>
  );
}

const SIN_MAPA = 'El mapa no abrió en este celular.';

/**
 * El mapa para escoger dónde lo recogen: el pin no se mueve, se mueve el mapa
 * por debajo. Solo avisa cuando lo movió la persona (`onMover`).
 */
export function MapaParaEscoger({
  punto,
  letrero,
  onMover,
  onUbicarme,
  ubicando,
}: {
  punto: Point | null;
  letrero: string;
  onMover: (punto: Point) => void;
  onUbicarme: () => void;
  ubicando: boolean;
}) {
  const caja = useRef<HTMLDivElement>(null);
  const mapa = useRef<MapaBase | null>(null);
  const mover = useRef(onMover);
  mover.current = onMover;
  const inicial = useRef(punto);
  const ubicado = useRef(punto !== null);
  const [falla, setFalla] = useState(false);

  useEffect(() => {
    let m: MapaBase;
    try {
      m = crearMapa(caja.current!, inicial.current);
    } catch {
      setFalla(true);
      return;
    }
    mapa.current = m;
    m.on('moveend', (e) => {
      // `originalEvent` solo viene si fue un gesto: los vuelos del propio programa no cuentan.
      if (!(e as { originalEvent?: unknown }).originalEvent) return;
      const c = m.getCenter();
      mover.current({ lat: c.lat, lng: c.lng });
    });
    return () => {
      mapa.current = null;
      m.remove();
    };
  }, []);

  const lat = punto?.lat;
  const lng = punto?.lng;
  useEffect(() => {
    const m = mapa.current;
    if (!m || lat === undefined || lng === undefined) return;
    const c = m.getCenter();
    if (Math.abs(c.lat - lat) < 1e-6 && Math.abs(c.lng - lng) < 1e-6) return;
    // La primera vez, de una: volar hasta allá baja todo lo que hay en el camino.
    m.easeTo({ center: [lng, lat], zoom: Math.max(m.getZoom(), 16.5), duration: ubicado.current ? 600 : 0 });
    ubicado.current = true;
  }, [lat, lng]);

  return (
    <div className="mapa">
      <div ref={caja} className="lienzo" />
      {falla ? (
        <p className="sin-mapa">{SIN_MAPA} Escriba la dirección abajo.</p>
      ) : (
        <div className="pin-fijo">
          <span>{letrero}</span>
          <Pin />
        </div>
      )}
      <button type="button" className={`redondo${ubicando ? ' girando' : ''}`} onClick={onUbicarme} aria-label="Usar mi ubicación">
        <Locate size={24} />
      </button>
    </div>
  );
}

const DESLIZ_MS = 1200;

function carro(): HTMLElement {
  const imagen = dibujarCarro('#F7C600', '#141414', '#141414');
  const lienzo = document.createElement('canvas');
  lienzo.width = imagen.width;
  lienzo.height = imagen.height;
  lienzo.getContext('2d')!.putImageData(imagen, 0, 0);
  lienzo.style.width = '28px';
  lienzo.style.height = `${(28 * imagen.height) / imagen.width}px`;
  return lienzo;
}

/** El giro más corto, para que el carro no dé la vuelta completa al pasar por el norte. */
const giro = (a: number, b: number) => ((b - a + 540) % 360) - 180;

/** El viaje en el mapa: dónde lo recogen y por dónde viene el taxi, que se desliza entre posiciones. */
export function MapaDelViaje({
  recogida,
  posicion,
  buscando = false,
  children,
}: {
  recogida: Point | null;
  posicion: TaxiDelViaje['posicion'];
  buscando?: boolean;
  children?: ReactNode;
}) {
  const caja = useRef<HTMLDivElement>(null);
  const pin = useRef<HTMLDivElement>(null);
  const mapa = useRef<MapaBase | null>(null);
  const taxi = useRef<{ marca: Marker; lat: number; lng: number; rumbo: number } | null>(null);
  const tocado = useRef(false);
  const [libre, setLibre] = useState(false);
  const [falla, setFalla] = useState(false);

  const encuadrar = (m: MapaBase, primera = false) => {
    if (posicion && recogida) {
      const cuadro = new LngLatBounds([posicion.lng, posicion.lat], [posicion.lng, posicion.lat]).extend([recogida.lng, recogida.lat]);
      // En un mapa bajito, márgenes fijos no dejan dónde poner los dos.
      const alto = m.getContainer().clientHeight;
      const padding = { top: Math.min(70, alto * 0.34), bottom: Math.min(60, alto * 0.24), left: 50, right: 50 };
      m.fitBounds(cuadro, { padding, maxZoom: 16.5, duration: primera ? 0 : 900 });
    } else {
      const c = posicion ?? recogida;
      if (c) m.easeTo({ center: [c.lng, c.lat], duration: primera ? 0 : 900 });
    }
  };

  const encuadre = useRef(encuadrar);
  encuadre.current = encuadrar;

  useEffect(() => {
    let m: MapaBase;
    try {
      m = crearMapa(caja.current!, recogida ?? posicion);
    } catch {
      setFalla(true);
      return;
    }
    mapa.current = m;
    const alTocar = () => {
      tocado.current = true;
      setLibre(true);
    };
    m.on('dragstart', alTocar);
    m.on('zoomstart', (e) => {
      if ((e as { originalEvent?: unknown }).originalEvent) alTocar();
    });
    // Al cambiar de etapa el panel de abajo cambia de alto (27/12/2026): con el
    // taxi quieto, el punto se quedaba medio tapado.
    m.on('resize', () => {
      if (!tocado.current) encuadre.current(m, true);
    });
    encuadrar(m, true);
    return () => {
      mapa.current = null;
      taxi.current = null;
      m.remove();
    };
    // Se crea una vez; lo que cambia después lo llevan los efectos de abajo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [rLat, rLng] = [recogida?.lat, recogida?.lng];
  useEffect(() => {
    const m = mapa.current;
    if (!m || !pin.current || rLat === undefined || rLng === undefined) return;
    // El nodo lo pinta React; MapLibre se lleva una copia para ponerla en su sitio.
    const nodo = pin.current.cloneNode(true) as HTMLElement;
    nodo.hidden = false;
    const marca = new Marker({ element: nodo, anchor: 'bottom' }).setLngLat([rLng, rLat]).addTo(m);
    return () => void marca.remove();
  }, [rLat, rLng, buscando]);

  const [pLat, pLng, rumbo] = [posicion?.lat, posicion?.lng, posicion?.rumbo ?? null];
  useEffect(() => {
    const m = mapa.current;
    if (!m) return;
    if (pLat === undefined || pLng === undefined) {
      taxi.current?.marca.remove();
      taxi.current = null;
      return;
    }
    if (!tocado.current) encuadrar(m);
    const t = taxi.current;
    if (!t) {
      const marca = new Marker({ element: carro(), rotationAlignment: 'map', rotation: rumbo ?? 0 }).setLngLat([pLng, pLat]).addTo(m);
      taxi.current = { marca, lat: pLat, lng: pLng, rumbo: rumbo ?? 0 };
      return;
    }
    const de = { ...t };
    const vuelta = rumbo === null ? 0 : giro(de.rumbo, rumbo);
    const inicio = performance.now();
    let cuadro = 0;
    const paso = (ahora: number) => {
      const k = Math.min(1, (ahora - inicio) / DESLIZ_MS);
      t.lat = de.lat + (pLat - de.lat) * k;
      t.lng = de.lng + (pLng - de.lng) * k;
      t.rumbo = de.rumbo + vuelta * k;
      t.marca.setLngLat([t.lng, t.lat]).setRotation(t.rumbo);
      if (k < 1) cuadro = requestAnimationFrame(paso);
    };
    cuadro = requestAnimationFrame(paso);
    return () => cancelAnimationFrame(cuadro);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pLat, pLng, rumbo, rLat, rLng]);

  return (
    <div className="mapa">
      <div ref={caja} className="lienzo" />
      <div ref={pin} hidden className={buscando ? 'pin-recogida buscando' : 'pin-recogida'}>
        <Pin />
      </div>
      {falla && <p className="sin-mapa">{SIN_MAPA}</p>}
      {children}
      {libre && (
        <button
          type="button"
          className="redondo"
          aria-label="Centrar el mapa"
          onClick={() => {
            tocado.current = false;
            setLibre(false);
            if (mapa.current) encuadrar(mapa.current);
          }}
        >
          <Locate size={24} />
        </button>
      )}
    </div>
  );
}
