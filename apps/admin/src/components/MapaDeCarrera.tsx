import { useEffect, useRef } from 'react';
import { GeoJSONSource, LngLatBounds, Map as MapLibreMap, NavigationControl } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import type { Driver, Point, Zone } from '@tax/shared';
import { haversineKm } from '@tax/shared';
import { cn } from '@tax/ui';
import { CENTRO_DEL_MAPA, MAPA_EN_ESPANOL, TILES_URL, buildStyle, readPalette, registerPmtiles, token } from '../map/style';
import { colorDelTaxi, rotulo } from '../map/taxis';
import { ICONO_PILDORA, imagenDelCarro, ponerCarros, ponerPildora, rumboDe } from '../map/carro';
import 'maplibre-gl/dist/maplibre-gl.css';

const VACIO: FeatureCollection = { type: 'FeatureCollection', features: [] };
/** Sin zonas: la misma lista siempre, para no volver a dibujar en cada render. */
const SIN_ZONAS: Zone[] = [];
type Capa = 'zonas' | 'taxis' | 'punto' | 'linea';

const anillo = (puntos: Point[]) => [...puntos.map((p) => [p.lng, p.lat]), [puntos[0]!.lng, puntos[0]!.lat]];

/** Cuántos taxis disponibles se meten en el encuadre junto al punto. */
const TAXIS_EN_EL_ENCUADRE = 6;

/**
 * El mapa de «Nueva carrera» (27/11/2026).
 *
 * Mientras la operadora escribe la dirección, el mapa va al sitio y se
 * encuadra solo para que quepan el punto y los taxis disponibles más
 * cercanos: de un vistazo sabe si hay carro en el sector antes de colgar.
 * Cuando un conductor acepta, ese taxi queda resaltado con una línea hasta
 * el cliente.
 *
 * Un clic en el mapa corrige el punto. Los taxis llevan los mismos colores
 * que en Operación.
 */
export function MapaDeCarrera({
  punto,
  provisional,
  onMarcar,
  zonas = SIN_ZONAS,
  drivers,
  resaltado,
  seguirResaltado = true,
  margenAbajo,
  abarcarKm,
  relleno,
  elegida,
  className,
}: {
  /** Dónde irá el taxi: el punto marcado, o el que se dedujo de la dirección. */
  punto?: Point;
  /** El punto salió de la dirección y aún puede cambiar: se pinta más suave. */
  provisional?: boolean;
  /** Sin esto el mapa es solo para mirar (después de crear la carrera). */
  onMarcar?: (punto: Point) => void;
  /**
   * Las zonas que se dibujan. «Nueva carrera» no las manda (30/11/2026): ahí
   * solo importan la dirección y el taxi más cercano.
   */
  zonas?: Zone[];
  drivers: Driver[];
  /** El conductor que aceptó. */
  resaltado?: string | null;
  /**
   * Reencuadrar cuando cambia el resaltado (14/12/2026). En «Nueva carrera»
   * se resalta el taxi más cercano, que cambia con la flota; ahí el mapa se
   * encuadra solo al cambiar el punto, no cada vez que otro taxi queda más cerca.
   */
  seguirResaltado?: boolean;
  /**
   * Píxeles de abajo que tapa un cuadro puesto encima del mapa (14/12/2026):
   * el encuadre los deja libres y lo que cae ahí no cuenta como visto.
   */
  margenAbajo?: number;
  /**
   * Hasta cuántos kilómetros alrededor del punto tiene que verse (29/11/2026):
   * en «Despacho», el anillo de la última ronda.
   */
  abarcarKm?: number;
  /** Cuánto se rellena cada zona, de 0 a 1, por id: en «Zonas», su movimiento. */
  relleno?: Record<string, number>;
  /** La zona elegida: se dibuja con borde oscuro. */
  elegida?: string | null;
  className?: string;
}) {
  const contenedor = useRef<HTMLDivElement>(null);
  const mapa = useRef<MapLibreMap>(undefined);
  const alMarcar = useRef(onMarcar);
  alMarcar.current = onMarcar;
  const driversRef = useRef(drivers);
  driversRef.current = drivers;

  const ultimo = useRef<Record<Capa, FeatureCollection>>({ zonas: VACIO, taxis: VACIO, punto: VACIO, linea: VACIO });
  const publicar = (id: Capa, datos: FeatureCollection) => {
    ultimo.current[id] = datos;
    (mapa.current?.getSource(id) as GeoJSONSource | undefined)?.setData(datos);
  };

  useEffect(() => {
    if (!contenedor.current || mapa.current) return;
    registerPmtiles();
    const colores = readPalette();
    const instancia = new MapLibreMap({
      locale: MAPA_EN_ESPANOL,
      container: contenedor.current,
      style: buildStyle(TILES_URL, colores),
      center: punto ? [punto.lng, punto.lat] : CENTRO_DEL_MAPA,
      zoom: punto ? 15 : 12.6,
      pitch: 0,
      dragRotate: false,
      attributionControl: { compact: true },
    });
    instancia.addControl(new NavigationControl({ showCompass: false }), 'top-right');

    instancia.on('load', () => {
      ponerCarros(instancia);
      ponerPildora(instancia);
      for (const id of ['zonas', 'linea', 'taxis', 'punto'] as const) {
        instancia.addSource(id, { type: 'geojson', data: ultimo.current[id] });
      }
      // El relleno va debajo del borde; sin `opacidad` no se ve.
      instancia.addLayer({
        id: 'zonas-relleno',
        type: 'fill',
        source: 'zonas',
        paint: { 'fill-color': token('--brand-strong'), 'fill-opacity': ['coalesce', ['get', 'opacidad'], 0] },
      });
      instancia.addLayer({
        id: 'zonas-borde',
        type: 'line',
        source: 'zonas',
        paint: { 'line-color': ['get', 'color'], 'line-width': ['coalesce', ['get', 'ancho'], 1.5], 'line-opacity': 0.7 },
      });
      instancia.addLayer({
        id: 'linea',
        type: 'line',
        source: 'linea',
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': token('--map-en-carrera'), 'line-width': 3, 'line-dasharray': [1.5, 1.5] },
      });
      // El taxi que aceptó: un aro ancho debajo, para que se vea de inmediato.
      instancia.addLayer({
        id: 'taxis-resaltado',
        type: 'circle',
        source: 'taxis',
        filter: ['get', 'resaltado'],
        paint: {
          'circle-radius': 22,
          'circle-color': token('--map-en-carrera'),
          'circle-opacity': 0.22,
          'circle-stroke-color': token('--map-en-carrera'),
          'circle-stroke-width': 2.5,
        },
      });
      // Los taxis como carros (14/12/2026), apuntando hacia donde van.
      instancia.addLayer({
        id: 'taxis',
        type: 'symbol',
        source: 'taxis',
        layout: {
          'icon-image': ['get', 'carro'],
          'icon-rotate': ['get', 'rumbo'],
          'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          // El elegido, un poco más grande.
          'icon-size': [
            'interpolate',
            ['linear'],
            ['zoom'],
            11,
            ['case', ['get', 'resaltado'], 0.5, 0.36],
            15,
            ['case', ['get', 'resaltado'], 0.95, 0.78],
            17,
            ['case', ['get', 'resaltado'], 1.2, 1.05],
          ],
        },
        paint: { 'icon-opacity': ['case', ['get', 'vieja'], 0.45, 1] },
      });
      // El número del móvil debajo del carro, en una píldora del color de su estado.
      instancia.addLayer({
        id: 'taxis-rotulo',
        type: 'symbol',
        source: 'taxis',
        minzoom: 12.5,
        layout: {
          'icon-image': ICONO_PILDORA,
          'icon-text-fit': 'both',
          'icon-text-fit-padding': [1, 5, 1, 5],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'text-field': ['get', 'rotulo'],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['case', ['get', 'resaltado'], 14, 11.5],
          // Debajo del carro, que crece con el acercamiento.
          'text-offset': [0, 1.9],
          // Un taxi no pierde su número porque haya otro al lado.
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: {
          'icon-color': ['get', 'color'],
          'icon-halo-color': colores.surface,
          'icon-halo-width': 1.5,
          'icon-opacity': ['case', ['get', 'vieja'], 0.45, 1],
          'text-color': '#ffffff',
          // Baja con el carro al acercar, sin saltos: el desplazamiento de
          // pintura se mueve suave; el de layout, solo en zoom entero.
          'text-translate': ['interpolate', ['linear'], ['zoom'], 13, ['literal', [0, 0]], 15, ['literal', [0, 7]], 17, ['literal', [0, 16]]],
          'icon-translate': ['interpolate', ['linear'], ['zoom'], 13, ['literal', [0, 0]], 15, ['literal', [0, 7]], 17, ['literal', [0, 16]]],
          'text-translate-anchor': 'viewport',
          'icon-translate-anchor': 'viewport',
        },
      });
      // El cliente de la carrera que se está creando: negro (el rojo es solo de alertas).
      instancia.addLayer({
        id: 'punto-halo',
        type: 'circle',
        source: 'punto',
        paint: { 'circle-radius': 26, 'circle-color': token('--ink'), 'circle-opacity': 0.12 },
      });
      instancia.addLayer({
        id: 'punto',
        type: 'circle',
        source: 'punto',
        paint: {
          'circle-radius': 11,
          'circle-color': token('--ink'),
          'circle-opacity': ['case', ['get', 'provisional'], 0.75, 1],
          'circle-stroke-color': colores.surface,
          'circle-stroke-width': 3.5,
        },
      });
    });

    instancia.on('click', (evento) => alMarcar.current?.({ lat: evento.lngLat.lat, lng: evento.lngLat.lng }));
    // Cuándo tocó el mapa la operadora: mientras lo usa, no se le mueve solo.
    const tocar = () => {
      ultimoToque.current = Date.now();
    };
    // Mover el mouse encima también es usarlo (va a hacer clic).
    const lienzo = instancia.getContainer();
    const tipos = ['pointerdown', 'pointermove', 'wheel', 'touchstart'] as const;
    for (const tipo of tipos) lienzo.addEventListener(tipo, tocar, { capture: true, passive: true });
    mapa.current = instancia;
    return () => {
      for (const tipo of tipos) lienzo.removeEventListener(tipo, tocar, { capture: true });
      instancia.remove();
      mapa.current = undefined;
    };
    // El mapa se crea una vez; lo demás se actualiza con `setData`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Con mano de marcar solo cuando se puede marcar.
  useEffect(() => {
    const lienzo = mapa.current?.getCanvas();
    if (lienzo) lienzo.style.cursor = onMarcar ? 'crosshair' : '';
  }, [onMarcar]);

  useEffect(() => {
    publicar('zonas', {
      type: 'FeatureCollection',
      features: zonas
        .filter((z) => z.polygon.length > 2)
        .map((z) => ({
          type: 'Feature' as const,
          geometry: { type: 'Polygon' as const, coordinates: [anillo(z.polygon)] },
          properties: {
            color: z.id === elegida ? token('--ink') : token('--brand-strong'),
            ancho: z.id === elegida ? 2.5 : 1.5,
            opacidad: relleno ? (relleno[z.id] ?? 0) : 0,
          },
        })),
    });
  }, [zonas, relleno, elegida]);

  useEffect(() => {
    publicar('taxis', {
      type: 'FeatureCollection',
      features: drivers
        .filter((d) => d.position && d.status !== 'OFF_SHIFT')
        .map((d) => ({
          type: 'Feature' as const,
          geometry: { type: 'Point' as const, coordinates: [d.position!.lng, d.position!.lat] },
          properties: {
            rotulo: rotulo(d),
            color: colorDelTaxi(d.status),
            carro: imagenDelCarro(d.status),
            rumbo: rumboDe(d.id, d.position!, d.rumbo),
            vieja: (d.positionAgeSeconds ?? 0) > 60,
            resaltado: d.id === resaltado,
          },
        })),
    });

    const elegido = resaltado ? drivers.find((d) => d.id === resaltado) : undefined;
    publicar(
      'linea',
      punto && elegido?.position
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: {
                  type: 'LineString',
                  coordinates: [
                    [elegido.position.lng, elegido.position.lat],
                    [punto.lng, punto.lat],
                  ],
                },
                properties: {},
              },
            ],
          }
        : VACIO,
    );
  }, [drivers, resaltado, punto]);

  useEffect(() => {
    publicar(
      'punto',
      punto
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [punto.lng, punto.lat] },
                properties: { provisional: Boolean(provisional) },
              },
            ],
          }
        : VACIO,
    );
  }, [punto, provisional]);

  /*
   * El encuadre: el punto y los taxis que importan. Se recalcula cuando
   * cambia el punto o el taxi elegido, no con cada movimiento de la flota:
   * un mapa que se reacomoda solo cada dos segundos no se puede leer.
   */
  const hayElegido = Boolean(resaltado && drivers.some((d) => d.id === resaltado && d.position));
  const resaltadoRef = useRef(resaltado);
  const ultimoToque = useRef(0);
  resaltadoRef.current = resaltado;
  const puntoRef = useRef(punto);
  puntoRef.current = punto;
  // Sin seguirlo, el cambio de resaltado no reencuadra (salvo que quede
  // fuera de la vista, abajo); que aparezca o desaparezca uno sí.
  const resaltadoQueEncuadra = seguirResaltado ? resaltado : null;
  const encuadrar = (aunqueLoUse = true) => {
    const instancia = mapa.current;
    if (!instancia || !punto) return;
    // Lo que cambia solo (aparece o se va el más cercano) no mueve el mapa que la operadora está usando.
    if (!aunqueLoUse && Date.now() - ultimoToque.current < 8_000) return;
    const flota = driversRef.current;
    const actual = resaltadoRef.current;
    const elegido = actual ? flota.find((d) => d.id === actual) : undefined;

    const marco = new LngLatBounds([punto.lng, punto.lat], [punto.lng, punto.lat]);
    if (elegido?.position) marco.extend([elegido.position.lng, elegido.position.lat]);
    /*
     * Sin seguir el resaltado entran también los que están casi igual de
     * cerca que él: si el más cercano pasa a ser otro de ellos, ya se ve y el
     * mapa no va y viene. Solo esos, para no alejar el mapa de más.
     */
    const kmDelElegido = elegido?.position ? haversineKm(punto, elegido.position) : 0;
    const tope = elegido?.position ? Math.min(3, Math.max(0.4, kmDelElegido * 1.3)) : 3;
    if (!elegido?.position || !seguirResaltado) {
      flota
        .filter((d) => d.status === 'AVAILABLE' && d.position && (d.positionAgeSeconds ?? 0) <= 60)
        .map((d) => ({ d, km: haversineKm(punto, d.position!) }))
        // Más lejos de 3 km ya no es «el sector»: alejaría el mapa para nada.
        .filter((x) => x.km <= tope)
        .sort((a, b) => a.km - b.km)
        .slice(0, TAXIS_EN_EL_ENCUADRE)
        .forEach((x) => marco.extend([x.d.position!.lng, x.d.position!.lat]));
    }
    if (abarcarKm) {
      // Un grado de latitud son unos 111 km; el de longitud se achica con el coseno.
      const dLat = abarcarKm / 111;
      const dLng = abarcarKm / (111 * Math.cos((punto.lat * Math.PI) / 180));
      marco.extend([punto.lng - dLng, punto.lat - dLat]);
      marco.extend([punto.lng + dLng, punto.lat + dLat]);
    }
    const margen = abarcarKm ? 30 : 70;
    instancia.fitBounds(marco, {
      // Lo que tapa un cuadro encima del mapa, abajo, no cuenta como encuadrado.
      padding: margenAbajo ? { top: margen, left: margen, right: margen, bottom: margenAbajo + 30 } : margen,
      maxZoom: 16,
      duration: 500,
    });
  };
  const encuadrarRef = useRef(encuadrar);
  encuadrarRef.current = encuadrar;
  const encuadreAnterior = useRef('');
  const elegidoAnterior = useRef('');
  useEffect(() => {
    // Cambió el punto (o lo que abarca): se encuadra siempre. Si solo cambió el
    // taxi, se respeta el uso del mapa.
    const clave = `${punto?.lat},${punto?.lng},${abarcarKm}`;
    const cambioElPunto = clave !== encuadreAnterior.current;
    encuadreAnterior.current = clave;
    // También cuando llega la posición del taxi que ya va (`hayElegido`).
    const taxiAhora = `${resaltadoQueEncuadra}|${hayElegido}`;
    const cambioElTaxi = taxiAhora !== elegidoAnterior.current;
    elegidoAnterior.current = taxiAhora;
    encuadrar(cambioElPunto || (seguirResaltado && cambioElTaxi));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [punto?.lat, punto?.lng, resaltadoQueEncuadra, hayElegido, abarcarKm]);
  /*
   * Sin seguir el resaltado (14/12/2026): si pasa a ser otro taxi y ese no se
   * ve, se encuadra una vez, para que el cuadro no nombre un taxi fuera del
   * mapa. Si la operadora lo usó (mouse, rueda, toque) en los últimos 8 s no
   * se le mueve (le movería el clic): se vuelve a mirar cuando deje de usarlo.
   */
  useEffect(() => {
    if (seguirResaltado || !resaltado) return;
    let espera: number | undefined;
    const revisar = () => {
      const instancia = mapa.current;
      if (!instancia) return;
      // Mientras el mapa va hacia el punto, no se juzga si se ve: se mira al llegar.
      if (instancia.isMoving()) {
        espera = window.setTimeout(revisar, 300);
        return;
      }
      const falta = 8_000 - (Date.now() - ultimoToque.current);
      if (falta > 0) {
        espera = window.setTimeout(revisar, falta + 50);
        return;
      }
      // Lo de abajo lo tapa el cuadro del taxi más cercano: ahí no cuenta como visto.
      const lienzo = instancia.getContainer();
      const seVe = (p: { lat: number; lng: number }) => {
        const enPantalla = instancia.project([p.lng, p.lat]);
        return enPantalla.x >= 0 && enPantalla.x <= lienzo.clientWidth && enPantalla.y >= 0 && enPantalla.y <= lienzo.clientHeight - (margenAbajo ?? 0);
      };
      const elegido = driversRef.current.find((d) => d.id === resaltadoRef.current);
      // El cuadro creció después de encuadrar: el cliente tampoco puede quedar debajo.
      const elPunto = puntoRef.current;
      const visto = (!elegido?.position || seVe(elegido.position)) && (!elPunto || seVe(elPunto));
      // La versión de ahora: el punto pudo cambiar mientras se esperaba.
      if (!visto) encuadrarRef.current();
    };
    revisar();
    return () => window.clearTimeout(espera);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resaltado, margenAbajo]);

  return <div ref={contenedor} className={cn('overflow-hidden rounded-lg border border-line', className)} />;
}
