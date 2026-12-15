import { useEffect, useRef } from 'react';
import { GeoJSONSource, LngLatBounds, Map as MapLibreMap, Marker, NavigationControl } from 'maplibre-gl';
import type { Feature, FeatureCollection } from 'geojson';
import { cn } from '@tax/ui';
import { CENTRO_DEL_MAPA, MAPA_EN_ESPANOL, TILES_URL, buildStyle, readPalette, registerPmtiles, token } from '../map/style';
import type { PuntoDelRecorrido, TipoConLinea, TipoDeTramo } from '../api/recorridos';
import 'maplibre-gl/dist/maplibre-gl.css';

const VACIO: FeatureCollection = { type: 'FeatureCollection', features: [] };

const COLOR: Record<TipoConLinea, string> = {
  libre: '--estado-disponible',
  parada: '--estado-disponible',
  en_camino: '--estado-en-camino',
  en_lugar: '--estado-en-lugar',
  en_curso: '--estado-en-curso',
  ocupado: '--estado-en-curso',
  pausa: '--estado-pausa',
};

export interface MarcaDelMapa {
  lat: number;
  lng: number;
  /** Una o dos letras dentro del círculo. */
  letra: string;
  /** Nombre de una variable de color (`--estado-en-camino`). */
  color: string;
  /** Más pequeña y sin letra grande: una parada, no un hito. */
  menor?: boolean;
  /** Texto corto al lado de la marca: la hora. */
  rotulo?: string;
}

/** Un rato del recorrido, en segundos desde 1970. */
export interface RatoDelRecorrido {
  desde: number;
  hasta: number;
}

/*
 * El taxi de la reproducción (02/12/2026): un elemento de la página y no una
 * capa del mapa, porque se mueve varias veces por segundo y así no hay que
 * volver a cargar ninguna fuente. Va en amarillo de marca, que no es color
 * de ningún estado.
 */
function elementoDelTaxi(): HTMLDivElement {
  const el = document.createElement('div');
  el.setAttribute('aria-label', 'Taxi');
  el.style.cssText =
    'display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:9999px;' +
    'background:var(--brand);color:var(--on-brand);border:2px solid var(--ink);box-shadow:0 1px 4px var(--c-overlay, transparent);pointer-events:none;';
  el.innerHTML =
    '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/>' +
    '<circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/></svg>';
  return el;
}

/**
 * El mapa de un recorrido (02/12/2026): la línea por donde pasó, del color de
 * lo que iba haciendo, y sus marcas.
 *
 * Donde no hubo señal no se dibuja recorrido: se une lo último que se supo
 * con donde reapareció con una raya gris punteada, que no es por donde pasó.
 *
 * En el rastreo la línea va gruesa (`gruesa`) y con los colores que diga
 * quien lo usa (`colores`); `resaltado` engruesa un rato —un servicio dentro
 * del turno— y acerca el mapa a él, y `taxi` es el marcador que mueve la
 * reproducción.
 */
export function MapaDeRecorrido({
  puntos,
  tramos,
  marcas,
  colores,
  gruesa = false,
  resaltado = null,
  taxi = null,
  className,
}: {
  puntos: PuntoDelRecorrido[];
  /** Qué iba haciendo en cada rato; lo que no caiga en ninguno se pinta libre. */
  tramos: { tipo: TipoDeTramo; desde: string; hasta: string }[];
  marcas: MarcaDelMapa[];
  /** Variable de color por tipo de tramo, para no usar la de cada estado. */
  colores?: Partial<Record<TipoConLinea, string>>;
  gruesa?: boolean;
  resaltado?: RatoDelRecorrido | null;
  taxi?: { lat: number; lng: number } | null;
  className?: string;
}) {
  const contenedor = useRef<HTMLDivElement>(null);
  const mapa = useRef<MapLibreMap>(undefined);
  const datos = useRef<{ linea: FeatureCollection; marcas: FeatureCollection; resaltado: FeatureCollection }>({ linea: VACIO, marcas: VACIO, resaltado: VACIO });
  const marcador = useRef<Marker>(undefined);
  const habiaResaltado = useRef(false);
  /** Lo último que se encuadró: al cambiar el tamaño se vuelve a encuadrar. */
  const encuadrado = useRef<[number, number][]>([]);
  // El grosor se fija al crear el mapa: quien lo usa no lo cambia después.
  const ancho = gruesa ? 6 : 4;

  useEffect(() => {
    if (!contenedor.current || mapa.current) return;
    registerPmtiles();
    const paleta = readPalette();
    const instancia = new MapLibreMap({
      locale: MAPA_EN_ESPANOL,
      container: contenedor.current,
      style: buildStyle(TILES_URL, paleta),
      center: CENTRO_DEL_MAPA,
      zoom: 12.6,
      pitch: 0,
      dragRotate: false,
      attributionControl: { compact: true },
    });
    instancia.addControl(new NavigationControl({ showCompass: false }), 'top-right');
    instancia.on('load', () => {
      instancia.addSource('linea', { type: 'geojson', data: datos.current.linea });
      instancia.addSource('marcas', { type: 'geojson', data: datos.current.marcas });
      instancia.addSource('resaltado', { type: 'geojson', data: datos.current.resaltado });
      instancia.addLayer({
        id: 'linea-borde',
        type: 'line',
        source: 'linea',
        filter: ['!', ['get', 'hueco']],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': paleta.surface, 'line-width': ancho + 3 },
      });
      instancia.addLayer({
        id: 'linea',
        type: 'line',
        source: 'linea',
        filter: ['!', ['get', 'hueco']],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': ancho },
      });
      instancia.addLayer({
        id: 'linea-hueco',
        type: 'line',
        source: 'linea',
        filter: ['get', 'hueco'],
        paint: { 'line-color': token('--estado-pausa'), 'line-width': 2, 'line-dasharray': [1, 2.5], 'line-opacity': 0.8 },
      });
      instancia.addLayer({
        id: 'resaltado-borde',
        type: 'line',
        source: 'resaltado',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': paleta.surface, 'line-width': ancho + 7 },
      });
      instancia.addLayer({
        id: 'resaltado',
        type: 'line',
        source: 'resaltado',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': token('--estado-en-curso'), 'line-width': ancho + 3 },
      });
      instancia.addLayer({
        id: 'marcas',
        type: 'circle',
        source: 'marcas',
        paint: {
          'circle-radius': ['case', ['get', 'menor'], 8, 12],
          'circle-color': ['get', 'color'],
          'circle-stroke-color': paleta.surface,
          'circle-stroke-width': 2.5,
        },
      });
      instancia.addLayer({
        id: 'marcas-letra',
        type: 'symbol',
        source: 'marcas',
        layout: {
          'text-field': ['get', 'letra'],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['case', ['get', 'menor'], 10, 13],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': paleta.surface },
      });
      // La hora de cada marca, al lado que quede libre.
      instancia.addLayer({
        id: 'marcas-rotulo',
        type: 'symbol',
        source: 'marcas',
        filter: ['has', 'rotulo'],
        layout: {
          'text-field': ['get', 'rotulo'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 12.5,
          'text-variable-anchor': ['top', 'bottom', 'left', 'right'],
          'text-radial-offset': 1.25,
          'text-justify': 'auto',
        },
        paint: { 'text-color': paleta.ink, 'text-halo-color': paleta.surface, 'text-halo-width': 2 },
      });
    });
    mapa.current = instancia;
    return () => {
      instancia.remove();
      mapa.current = undefined;
      marcador.current = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Ajusta el mapa a unos puntos `[lng, lat]`. */
  const encuadrar = (coords: [number, number][], animar = true) => {
    const instancia = mapa.current;
    if (!instancia || coords.length === 0) return;
    encuadrado.current = coords;
    const marco = new LngLatBounds(coords[0]!, coords[0]!);
    coords.forEach((p) => marco.extend(p));
    // Con la línea gruesa van rótulos: se deja sitio para ellos y para los botones de acercar.
    instancia.fitBounds(marco, { padding: gruesa ? { top: 64, bottom: 64, left: 72, right: 88 } : 45, maxZoom: 16, duration: animar ? 400 : 0 });
  };
  const todoElRecorrido = (): [number, number][] => [
    ...puntos.map((p) => [p[1], p[0]] as [number, number]),
    ...marcas.map((m) => [m.lng, m.lat] as [number, number]),
  ];
  /** Las fuentes existen desde que carga el estilo; antes, se espera. */
  const cuandoCargue = (hacer: () => void) => {
    const instancia = mapa.current;
    if (!instancia) return;
    /*
     * No se pregunta `isStyleLoaded()`: dice que no mientras baja cualquier
     * tesela, y «load» solo suena una vez. Un cambio que llegara en ese rato
     * se quedaba esperando para siempre y el mapa seguía con lo anterior.
     */
    if (instancia.getSource('linea')) hacer();
    else void instancia.once('load', hacer);
  };

  useEffect(() => {
    const cortes = tramos.map((t) => ({ tipo: t.tipo, desde: Date.parse(t.desde) / 1000, hasta: Date.parse(t.hasta) / 1000 }));
    const tipoEn = (seg: number): TipoDeTramo => cortes.find((c) => seg >= c.desde && seg < c.hasta)?.tipo ?? 'libre';

    // Un trozo de línea por cada rato seguido del mismo tipo.
    const trozos: Feature[] = [];
    let actual: { tipo: TipoDeTramo; coords: [number, number][] } | null = null;
    for (let i = 1; i < puntos.length; i += 1) {
      const a = puntos[i - 1]!;
      const b = puntos[i]!;
      const tipo = tipoEn((a[2] + b[2]) / 2);
      // Entre un turno y el siguiente no hay camino que dibujar: el taxi no estaba trabajando.
      if (tipo === 'fuera') {
        actual = null;
        continue;
      }
      if (!actual || actual.tipo !== tipo) {
        actual = { tipo, coords: [[a[1], a[0]]] };
        trozos.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: actual.coords },
          properties: tipo === 'hueco' ? { hueco: true } : { hueco: false, color: token(colores?.[tipo] ?? COLOR[tipo]) },
        });
      }
      actual.coords.push([b[1], b[0]]);
    }
    datos.current.linea = { type: 'FeatureCollection', features: trozos };
    datos.current.marcas = {
      type: 'FeatureCollection',
      features: marcas.map((m) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [m.lng, m.lat] },
        properties: { letra: m.letra, color: token(m.color), menor: Boolean(m.menor), ...(m.rotulo ? { rotulo: m.rotulo } : {}) },
      })),
    };

    cuandoCargue(() => {
      const instancia = mapa.current;
      if (!instancia) return;
      (instancia.getSource('linea') as GeoJSONSource | undefined)?.setData(datos.current.linea);
      (instancia.getSource('marcas') as GeoJSONSource | undefined)?.setData(datos.current.marcas);
      // Con un rato resaltado, el encuadre es de ese rato: lo pone el efecto de abajo.
      if (!habiaResaltado.current) encuadrar(todoElRecorrido());
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [puntos, tramos, marcas, colores]);

  // El rato resaltado: sus puntos, sin los ratos sin señal que le caigan dentro.
  useEffect(() => {
    const huecos = tramos
      .filter((t) => t.tipo === 'hueco')
      .map((t) => ({ desde: Date.parse(t.desde) / 1000, hasta: Date.parse(t.hasta) / 1000 }));
    const trozos: [number, number][][] = [];
    let actual: [number, number][] | null = null;
    if (resaltado) {
      for (let i = 1; i < puntos.length; i += 1) {
        const a = puntos[i - 1]!;
        const b = puntos[i]!;
        const medio = (a[2] + b[2]) / 2;
        const dentro = medio >= resaltado.desde && medio <= resaltado.hasta && !huecos.some((h) => medio >= h.desde && medio < h.hasta);
        if (!dentro) {
          actual = null;
          continue;
        }
        if (!actual) {
          actual = [[a[1], a[0]]];
          trozos.push(actual);
        }
        actual.push([b[1], b[0]]);
      }
    }
    datos.current.resaltado = {
      type: 'FeatureCollection',
      features: trozos.map((coordinates) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: {} })),
    };
    const habia = habiaResaltado.current;
    habiaResaltado.current = trozos.length > 0;
    cuandoCargue(() => {
      (mapa.current?.getSource('resaltado') as GeoJSONSource | undefined)?.setData(datos.current.resaltado);
      if (trozos.length > 0) encuadrar(trozos.flat());
      else if (habia) encuadrar(todoElRecorrido());
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [puntos, tramos, resaltado]);

  /*
   * Si cambia el tamaño —la ventana, o el panel que lo contiene—, el mapa se
   * vuelve a encuadrar en lo que mostraba (03/12/2026). Antes se quedaba con
   * el encuadre del tamaño anterior y el recorrido salía cortado.
   */
  useEffect(() => {
    const caja = contenedor.current;
    if (!caja || typeof ResizeObserver === 'undefined') return;
    let ancho = caja.clientWidth;
    let alto = caja.clientHeight;
    let espera: number | undefined;
    const observador = new ResizeObserver(() => {
      if (caja.clientWidth === ancho && caja.clientHeight === alto) return;
      ancho = caja.clientWidth;
      alto = caja.clientHeight;
      window.clearTimeout(espera);
      espera = window.setTimeout(() => {
        mapa.current?.resize();
        if (encuadrado.current.length > 0) encuadrar(encuadrado.current, false);
      }, 150);
    });
    observador.observe(caja);
    return () => {
      observador.disconnect();
      window.clearTimeout(espera);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // El taxi de la reproducción.
  const taxiLat = taxi?.lat;
  const taxiLng = taxi?.lng;
  useEffect(() => {
    const instancia = mapa.current;
    if (!instancia) return;
    if (taxiLat === undefined || taxiLng === undefined) {
      marcador.current?.remove();
      marcador.current = undefined;
      return;
    }
    if (!marcador.current) {
      marcador.current = new Marker({ element: elementoDelTaxi() }).setLngLat([taxiLng, taxiLat]).addTo(instancia);
    } else {
      marcador.current.setLngLat([taxiLng, taxiLat]);
    }
  }, [taxiLat, taxiLng]);

  // El mapa le pone sus clases al contenedor: va en un div propio para que
  // un cambio de `className` no se las quite.
  return (
    <div className={cn('overflow-hidden rounded-lg border border-line', className)}>
      <div ref={contenedor} className="size-full" />
    </div>
  );
}
