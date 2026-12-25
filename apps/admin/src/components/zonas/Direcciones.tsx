import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GeoJSONSource, Map as MapLibreMap, NavigationControl } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import { MapPin } from 'lucide-react';
import type { Point } from '@tax/shared';
import { haversineKm } from '@tax/shared';
import { Banner, Button, Card, EmptyState, Input, Segmented, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { paraBuscar } from '../../api/texto';
import { CENTRO_DEL_MAPA, MAPA_EN_ESPANOL, TILES_URL, buildStyle, readPalette, registerPmtiles, token } from '../../map/style';
import 'maplibre-gl/dist/maplibre-gl.css';

/**
 * La pestaña «Direcciones» (pantalla 7, aprobada el 11/12/2026; estándar §6
 * y §8): las direcciones que dieron problema, por revisar, y las que la
 * oficina ya guardó.
 *
 * Ningún cliente está esperando por esta lista: la carrera ya salió con lo
 * que hubiera. Aquí la operadora deja el punto bien puesto para la próxima
 * vez. La usa toda la oficina con sesión, como dice la API.
 */

export interface DireccionPorRevisar {
  id: string;
  direccion: string;
  barrio: string | null;
  nivel: 'aproximada' | 'en_duda' | 'recogida_lejos';
  sugeridoPor: 'fuentes' | 'cliente' | 'conductor' | null;
  ubicadaComo: string | null;
  veces: number;
  conductoresLejos: number;
  /** Un conductor avisó desde la aplicación que estaba mal ubicada. */
  conductorAviso?: boolean;
  escrito: string | null;
  referencia: string | null;
  puntoSugerido: Point | null;
  puntoDelSistema: Point | null;
}

interface DireccionGuardada {
  id: string;
  direccion: string;
  barrio: string | null;
  nota: string | null;
  guardadaPorNombre: string;
  actualizadaEn: string;
  point: Point;
}

const POR_REVISAR = ['direcciones', 'por-revisar'] as const;
const GUARDADAS = ['direcciones', 'guardadas'] as const;

export function useDireccionesPorRevisar() {
  return useQuery({
    queryKey: POR_REVISAR,
    queryFn: () => api.get<DireccionPorRevisar[]>('/v1/admin/direcciones/por-revisar'),
    refetchInterval: 60_000,
  });
}

function useDireccionesGuardadas() {
  return useQuery({ queryKey: GUARDADAS, queryFn: () => api.get<DireccionGuardada[]>('/v1/admin/direcciones/guardadas') });
}

const veces = (n: number) => `${n} ${n === 1 ? 'vez' : 'veces'}`;

/** Por qué llegó a la lista, en pocas palabras y en una frase. */
function motivoDe(d: DireccionPorRevisar): { corto: string; largo: string } {
  if (d.conductorAviso && d.nivel === 'recogida_lejos') {
    return {
      corto: 'Conductor avisó',
      largo: 'Un conductor avisó desde la aplicación que estaba mal ubicada. El punto sugerido es donde recogió al cliente.',
    };
  }
  if (d.nivel === 'recogida_lejos') {
    return {
      corto: 'Recogida lejos del punto',
      largo: `${d.conductoresLejos} conductores recogieron lejos de donde decía el sistema.`,
    };
  }
  if (d.nivel === 'en_duda') return { corto: 'No se encontró', largo: 'El sistema no la encontró.' };
  if (/barrio/i.test(d.ubicadaComo ?? '')) {
    return { corto: 'Solo se supo el barrio', largo: `El sistema solo supo el barrio: ${d.ubicadaComo}.` };
  }
  return {
    corto: 'Punto aproximado',
    largo: d.ubicadaComo ? `El sistema la ubicó de forma aproximada: ${d.ubicadaComo}.` : 'El sistema la ubicó de forma aproximada.',
  };
}

const mensajeDe = (error: unknown) =>
  error instanceof ApiError ? error.message : 'No se pudo guardar. Revise la conexión y vuelva a intentarlo.';

const fecha = (iso: string) => new Date(iso).toLocaleDateString('es-CO', { day: 'numeric', month: 'short', timeZone: 'America/Bogota' });

export function Direcciones() {
  const [vista, setVista] = useState<'revisar' | 'guardadas'>('revisar');
  const [elegida, setElegida] = useState<string | null>(null);
  const [busqueda, setBusqueda] = useState('');
  const porRevisar = useDireccionesPorRevisar();
  const guardadas = useDireccionesGuardadas();

  const pendientes = porRevisar.data ?? [];
  const buscada = paraBuscar(busqueda);
  const fijadas = (guardadas.data ?? []).filter(
    (g) => !buscada || paraBuscar(g.direccion).includes(buscada) || paraBuscar(g.barrio ?? '').includes(buscada),
  );

  const pendiente = vista === 'revisar' ? (pendientes.find((d) => d.id === elegida) ?? pendientes[0]) : undefined;
  const fijada = vista === 'guardadas' ? (fijadas.find((d) => d.id === elegida) ?? fijadas[0]) : undefined;
  const idAbierta = pendiente?.id ?? fijada?.id;

  /*
   * La que está abierta queda elegida (15/12/2026): la lista se relee cada
   * minuto, y si otra pasaba al primer lugar el detalle saltaba a ella y se
   * perdía el punto que se estaba moviendo.
   */
  const abierta = vista === 'revisar' ? pendiente?.id : undefined;
  useEffect(() => {
    if (abierta) setElegida(abierta);
  }, [abierta]);

  const lista = vista === 'revisar' ? porRevisar : guardadas;

  return (
    <div className="space-y-3">
      <p className="text-caption text-ink-muted">
        Solo llegan las que dieron problema. Ningún cliente está esperando: se revisan cuando haya tiempo.
      </p>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <Card className="min-w-0 space-y-3 lg:self-start">
          <Segmented
            className="w-full"
            value={vista}
            onChange={(v) => {
              setVista(v);
              setElegida(null);
            }}
            options={[
              { value: 'revisar', label: 'Por revisar', count: pendientes.length },
              { value: 'guardadas', label: 'Guardadas', count: guardadas.data?.length },
            ]}
          />
          {vista === 'revisar' ? (
            <p className="text-micro text-ink-muted">Primero las más pedidas</p>
          ) : (
            <Input
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Buscar dirección o barrio"
              aria-label="Buscar dirección o barrio"
            />
          )}
          <ul className="space-y-1">
            {vista === 'revisar'
              ? pendientes.map((d) => (
                  <Fila
                    key={d.id}
                    activa={d.id === idAbierta}
                    onClick={() => setElegida(d.id)}
                    titulo={d.direccion}
                    detalle={motivoDe(d).corto}
                    derecha={veces(d.veces)}
                  />
                ))
              : fijadas.map((g) => (
                  <Fila
                    key={g.id}
                    activa={g.id === idAbierta}
                    onClick={() => setElegida(g.id)}
                    titulo={g.direccion}
                    detalle={[g.barrio, `${g.guardadaPorNombre}, ${fecha(g.actualizadaEn)}`].filter(Boolean).join(' · ')}
                  />
                ))}
          </ul>
          {vista === 'revisar' && pendientes.length === 0 && !porRevisar.isLoading ? (
            <p className="text-micro text-ink-muted">Nada por revisar.</p>
          ) : null}
          {vista === 'guardadas' && fijadas.length === 0 && !guardadas.isLoading ? (
            <p className="text-micro text-ink-muted">{buscada ? `Ninguna coincide con «${busqueda}».` : 'Nada guardado.'}</p>
          ) : null}
          {porRevisar.isError || guardadas.isError ? (
            <p className="text-micro text-[var(--t-critical-ink)]">No se pudo leer la lista. Revise la conexión.</p>
          ) : null}
        </Card>

        {pendiente ? (
          <DetallePorRevisar key={pendiente.id} direccion={pendiente} />
        ) : fijada ? (
          <DetalleGuardada key={fijada.id} direccion={fijada} />
        ) : (
          <Card>
            <EmptyState
              icon={<MapPin className="size-4" />}
              title={
                lista.isError
                  ? 'No se pudo leer la lista'
                  : lista.isLoading
                    ? 'Cargando…'
                    : vista === 'revisar'
                      ? 'Todo está revisado'
                      : 'No hay direcciones guardadas'
              }
              description={
                lista.isError ? 'Revise la conexión y vuelva a abrir esta pestaña.' : lista.isLoading ? undefined : 'Cuando una dirección dé problema, aparecerá aquí.'
              }
            />
          </Card>
        )}
      </div>
    </div>
  );
}

function Fila({
  activa,
  onClick,
  titulo,
  detalle,
  derecha,
}: {
  activa: boolean;
  onClick: () => void;
  titulo: string;
  detalle: string;
  derecha?: string;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        aria-current={activa}
        className={cn(
          'flex w-full items-start justify-between gap-3 rounded-md px-3 py-2 text-left transition-colors duration-150 ease-[var(--ease-standard)]',
          activa ? 'bg-[var(--brand-tint)]' : 'hover:bg-surface-sunk',
        )}
      >
        <span className="min-w-0">
          <span className={cn('block truncate text-base text-ink', activa && 'font-semibold')}>{titulo}</span>
          <span className="block truncate text-micro text-ink-muted">{detalle}</span>
        </span>
        {derecha ? <span className="tnum shrink-0 text-caption font-semibold text-ink">{derecha}</span> : null}
      </button>
    </li>
  );
}

/* --------------------------------------------------------------- detalles */

function DetallePorRevisar({ direccion: d }: { direccion: DireccionPorRevisar }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [punto, setPunto] = useState<Point | undefined>(d.puntoSugerido ?? undefined);
  const [movido, setMovido] = useState(false);
  const [nota, setNota] = useState('');
  const [ocupado, setOcupado] = useState<'guardar' | 'descartar' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lejos, setLejos] = useState<string | null>(null);
  const barrioDelPunto = useBarrioDe(d.barrio ? punto : undefined);
  const motivo = motivoDe(d);

  const refrescar = () => qc.invalidateQueries({ queryKey: ['direcciones'] });
  const restaurar = async () => {
    await api.post(`/v1/admin/direcciones/por-revisar/${d.id}/restaurar`);
    await refrescar();
  };
  const alDeshacer = (hacer: () => Promise<void>) => () => {
    hacer().catch((e) => toast.push({ tone: 'critical', title: 'No se pudo deshacer', description: mensajeDe(e) }));
  };

  const guardar = async (confirmado = false) => {
    if (!punto) return;
    setOcupado('guardar');
    setError(null);
    try {
      const guardada = await api.post<{ id: string; anterior?: { point: Point; nota: string | null } | null }>('/v1/admin/direcciones/guardadas', {
        problemaId: d.id,
        point: punto,
        nota: nota.trim() || undefined,
        confirmado: confirmado || undefined,
      });
      await refrescar();
      toast.push({
        tone: 'positive',
        title: 'Dirección guardada',
        description: `${d.direccion} se ubicará en ese punto desde el próximo pedido.`,
        action: {
          label: 'Deshacer',
          onClick: alDeshacer(async () => {
            // Si ya había una guardada, vuelve a como estaba; si era nueva, se quita (15/12/2026).
            if (guardada.anterior) {
              await api.patch(`/v1/admin/direcciones/guardadas/${guardada.id}`, {
                point: guardada.anterior.point,
                nota: guardada.anterior.nota ?? '',
                confirmado: true,
              });
            } else {
              await api.del(`/v1/admin/direcciones/guardadas/${guardada.id}`);
            }
            await restaurar();
          }),
        },
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'FAR_FROM_SOURCES') setLejos(e.message);
      else setError(mensajeDe(e));
    } finally {
      setOcupado(null);
    }
  };

  const descartar = async () => {
    setOcupado('descartar');
    setError(null);
    try {
      await api.post(`/v1/admin/direcciones/por-revisar/${d.id}/descartar`);
      await refrescar();
      toast.push({
        tone: 'info',
        title: 'Dirección descartada',
        description: `${d.direccion} salió de la lista sin guardarse.`,
        action: { label: 'Deshacer', onClick: alDeshacer(restaurar) },
      });
    } catch (e) {
      setError(mensajeDe(e));
    } finally {
      setOcupado(null);
    }
  };

  const etiquetaDelPunto = movido
    ? 'Punto que usted movió'
    : d.sugeridoPor === 'cliente'
      ? 'Donde el cliente compartió su ubicación'
      : d.sugeridoPor === 'conductor'
        ? 'Donde subió el cliente'
        : 'Donde la puso el sistema';

  return (
    <Card className="min-w-0 space-y-3">
      <div>
        <h2 className="text-lg font-semibold text-ink">{d.direccion}</h2>
        <p className="text-micro text-ink-muted">
          {[d.barrio ? `Barrio ${d.barrio}` : null, `Pedida ${veces(d.veces)}`].filter(Boolean).join(' · ')}
        </p>
      </div>
      <p className="text-base text-ink">{motivo.largo}</p>
      {d.escrito ? (
        <p className="rounded-md bg-surface-sunk px-3 py-2 text-base text-ink">
          <span className="block text-micro text-ink-muted">El cliente escribió:</span>«
          {[d.escrito, d.referencia].filter(Boolean).join(', ')}»
        </p>
      ) : null}

      <MapaDeDireccion
        punto={punto}
        sistema={d.puntoDelSistema ?? undefined}
        onMover={(p) => {
          setPunto(p);
          setMovido(true);
          setLejos(null);
        }}
      />
      <Leyenda sistema={Boolean(d.puntoDelSistema)} punto={punto ? etiquetaDelPunto : undefined} />
      <p className="text-base text-ink">
        {!punto ? (
          <strong className="font-semibold">Toque el mapa donde queda la dirección.</strong>
        ) : (
          <>
            {d.puntoDelSistema ? (
              <>
                Quedan a <strong className="font-semibold">{metros(punto, d.puntoDelSistema)}</strong> uno del otro.{' '}
              </>
            ) : null}
            <span className="text-micro text-ink-muted">Si el punto negro no es exacto, muévalo tocando el mapa.</span>
          </>
        )}
      </p>
      {d.barrio && barrioDelPunto && barrioDelPunto !== d.barrio ? (
        <Banner tone="warning">
          Este punto queda en otro barrio ({barrioDelPunto}). El cliente dijo {d.barrio}. Revise antes de guardar.
        </Banner>
      ) : null}
      {lejos ? (
        <Banner
          tone="warning"
          action={
            <Button size="sm" loading={ocupado === 'guardar'} onClick={() => guardar(true)}>
              Guardar de todos modos
            </Button>
          }
        >
          {lejos}
        </Banner>
      ) : null}

      <CampoDeNota valor={nota} onCambiar={setNota} />
      {error ? <p className="text-caption text-[var(--t-critical-ink)]">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={!punto || ocupado !== null} loading={ocupado === 'guardar'} onClick={() => guardar()}>
          Guardar ubicación
        </Button>
        <Button disabled={ocupado !== null} loading={ocupado === 'descartar'} onClick={descartar}>
          Descartar
        </Button>
      </div>
    </Card>
  );
}

function DetalleGuardada({ direccion: g }: { direccion: DireccionGuardada }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [punto, setPunto] = useState<Point>(g.point);
  const [nota, setNota] = useState(g.nota ?? '');
  const [ocupado, setOcupado] = useState<'guardar' | 'borrar' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lejos, setLejos] = useState<string | null>(null);
  const movido = punto.lat !== g.point.lat || punto.lng !== g.point.lng;
  const sinCambios = !movido && nota.trim() === (g.nota ?? '');

  const refrescar = () => qc.invalidateQueries({ queryKey: ['direcciones'] });

  const guardar = async (confirmado = false) => {
    setOcupado('guardar');
    setError(null);
    try {
      await api.patch(`/v1/admin/direcciones/guardadas/${g.id}`, { point: punto, nota: nota.trim(), confirmado: confirmado || undefined });
      await refrescar();
      toast.push({ tone: 'positive', title: 'Cambios guardados', description: `${g.direccion} quedó con el punto nuevo.` });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'FAR_FROM_SOURCES') setLejos(e.message);
      else setError(mensajeDe(e));
    } finally {
      setOcupado(null);
    }
  };

  const borrar = async () => {
    setOcupado('borrar');
    setError(null);
    try {
      await api.del(`/v1/admin/direcciones/guardadas/${g.id}`);
      await refrescar();
      toast.push({
        tone: 'info',
        title: 'Dirección borrada',
        description: `${g.direccion} vuelve a ubicarse con las fuentes del sistema.`,
        action: {
          label: 'Deshacer',
          onClick: () => {
            api
              .post('/v1/admin/direcciones/guardadas', { texto: g.direccion, point: g.point, nota: g.nota ?? undefined, confirmado: true })
              .then(refrescar)
              .catch((e) => toast.push({ tone: 'critical', title: 'No se pudo deshacer', description: mensajeDe(e) }));
          },
        },
      });
    } catch (e) {
      setError(mensajeDe(e));
    } finally {
      setOcupado(null);
    }
  };

  return (
    <Card className="min-w-0 space-y-3">
      <div>
        <h2 className="text-lg font-semibold text-ink">{g.direccion}</h2>
        <p className="text-micro text-ink-muted">
          {[g.barrio ? `Barrio ${g.barrio}` : null, `Guardada por: ${g.guardadaPorNombre}, ${fecha(g.actualizadaEn)}`]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
      <MapaDeDireccion
        punto={punto}
        onMover={(p) => {
          setPunto(p);
          setLejos(null);
        }}
      />
      <Leyenda sistema={false} punto={movido ? 'Punto que usted movió' : 'Donde está guardada'} />
      <p className="text-micro text-ink-muted">Para corregirla, mueva el punto negro tocando el mapa.</p>
      {lejos ? (
        <Banner
          tone="warning"
          action={
            <Button size="sm" loading={ocupado === 'guardar'} onClick={() => guardar(true)}>
              Guardar de todos modos
            </Button>
          }
        >
          {lejos}
        </Banner>
      ) : null}
      <CampoDeNota valor={nota} onCambiar={setNota} />
      {error ? <p className="text-caption text-[var(--t-critical-ink)]">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={sinCambios || ocupado !== null} loading={ocupado === 'guardar'} onClick={() => guardar()}>
          Guardar cambios
        </Button>
        <Button variant="danger" disabled={ocupado !== null} loading={ocupado === 'borrar'} onClick={borrar}>
          Borrar
        </Button>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ piezas */

const metros = (a: Point, b: Point) => {
  const m = haversineKm(a, b) * 1000;
  return m < 1000 ? `${Math.round(m / 10) * 10} metros` : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
};

function CampoDeNota({ valor, onCambiar }: { valor: string; onCambiar: (v: string) => void }) {
  return (
    <label className="block space-y-1">
      <span className="text-micro text-ink-muted">Indicación para el conductor (opcional)</span>
      <Input value={valor} maxLength={200} onChange={(e) => onCambiar(e.target.value)} placeholder="Portón verde, entrada por la carrera" />
    </label>
  );
}

function Leyenda({ sistema, punto }: { sistema: boolean; punto?: string }) {
  if (!sistema && !punto) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-ink">
      {sistema ? (
        <span className="flex items-center gap-1.5">
          <i className="size-3 rounded-full bg-[var(--muted)]" />
          Donde la puso el sistema
        </span>
      ) : null}
      {punto ? (
        <span className="flex items-center gap-1.5">
          <i className="size-3 rounded-full bg-[var(--ink)]" />
          {punto}
        </span>
      ) : null}
    </div>
  );
}

/** El barrio del plano donde cae el punto, para el aviso de «otro barrio». */
function useBarrioDe(punto: Point | undefined): string | null {
  const consulta = useQuery({
    queryKey: ['direcciones', 'barrio', punto?.lat, punto?.lng],
    enabled: Boolean(punto),
    staleTime: Infinity,
    queryFn: () => api.get<{ barrio: string | null }>(`/v1/admin/direcciones/barrio?lat=${punto!.lat}&lng=${punto!.lng}`),
  });
  return consulta.data?.barrio ?? null;
}

const VACIO: FeatureCollection = { type: 'FeatureCollection', features: [] };
const unPunto = (p?: Point): FeatureCollection =>
  p ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: {} }] } : VACIO;

/**
 * El mapa de una dirección: en gris donde la puso el sistema y en negro el
 * punto que se va a guardar. Un toque en el mapa mueve el negro.
 */
function MapaDeDireccion({ punto, sistema, onMover }: { punto?: Point; sistema?: Point; onMover: (p: Point) => void }) {
  const contenedor = useRef<HTMLDivElement>(null);
  const mapa = useRef<MapLibreMap>(undefined);
  const alMover = useRef(onMover);
  alMover.current = onMover;
  const ultimo = useRef({ punto: unPunto(punto), sistema: unPunto(sistema) });

  useEffect(() => {
    if (!contenedor.current || mapa.current) return;
    registerPmtiles();
    const centro = punto ?? sistema;
    const instancia = new MapLibreMap({
      locale: MAPA_EN_ESPANOL,
      container: contenedor.current,
      style: buildStyle(TILES_URL, readPalette()),
      center: centro ? [centro.lng, centro.lat] : CENTRO_DEL_MAPA,
      zoom: centro ? 16 : 12.5,
      pitch: 0,
      dragRotate: false,
      attributionControl: { compact: true },
    });
    instancia.addControl(new NavigationControl({ showCompass: false }), 'top-right');
    instancia.getCanvas().style.cursor = 'crosshair';
    instancia.on('load', () => {
      for (const id of ['sistema', 'punto'] as const) instancia.addSource(id, { type: 'geojson', data: ultimo.current[id] });
      instancia.addLayer({
        id: 'sistema',
        type: 'circle',
        source: 'sistema',
        paint: { 'circle-radius': 8, 'circle-color': token('--muted'), 'circle-stroke-color': token('--surface'), 'circle-stroke-width': 3 },
      });
      instancia.addLayer({
        id: 'punto',
        type: 'circle',
        source: 'punto',
        paint: { 'circle-radius': 10, 'circle-color': token('--ink'), 'circle-stroke-color': token('--surface'), 'circle-stroke-width': 3 },
      });
      instancia.addLayer({
        id: 'punto-centro',
        type: 'circle',
        source: 'punto',
        paint: { 'circle-radius': 4, 'circle-color': token('--brand') },
      });
      if (punto && sistema && haversineKm(punto, sistema) > 0.05) {
        instancia.fitBounds(
          [
            [Math.min(punto.lng, sistema.lng), Math.min(punto.lat, sistema.lat)],
            [Math.max(punto.lng, sistema.lng), Math.max(punto.lat, sistema.lat)],
          ],
          { padding: 70, maxZoom: 17, duration: 0 },
        );
      }
    });
    instancia.on('click', (e) => alMover.current({ lat: e.lngLat.lat, lng: e.lngLat.lng }));
    mapa.current = instancia;
    return () => {
      instancia.remove();
      mapa.current = undefined;
    };
    // El mapa se crea una vez; los puntos se actualizan con `setData`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    ultimo.current = { punto: unPunto(punto), sistema: unPunto(sistema) };
    for (const id of ['sistema', 'punto'] as const) {
      (mapa.current?.getSource(id) as GeoJSONSource | undefined)?.setData(ultimo.current[id]);
    }
  }, [punto, sistema]);

  return <div ref={contenedor} className="h-72 overflow-hidden rounded-lg border border-line" />;
}
