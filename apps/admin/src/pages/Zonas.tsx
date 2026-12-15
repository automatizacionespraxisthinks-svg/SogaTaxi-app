import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { motion } from 'motion/react';
import { MapPin, Plus } from 'lucide-react';
import type { Place } from '@tax/shared';
import { Button, Card, EmptyState, Input, StatusPill, Tabs } from '@tax/ui';
import { usePlaces, usePuede } from '../api/queries';
import { paraBuscar } from '../api/texto';
import { useLive } from '../live/store';
import { FormularioLugar, FormularioZona } from '../components/FormulariosCatalogo';
import { DespachoPorTurnos } from '../components/zonas/Turnos';
import { Colas, useColas } from '../components/zonas/Colas';
import { ZonasDeEstadistica } from '../components/zonas/ZonasDeEstadistica';
import { Direcciones, useDireccionesPorRevisar } from '../components/zonas/Direcciones';

type Tab = 'despacho' | 'colas' | 'zonas' | 'lugares' | 'direcciones';

/**
 * Despacho y zonas (reorganizada el 29/11/2026), por pestañas:
 *
 *  - Colas (etapa 2, 11/12/2026): quién está enturnado en cada barrio.
 *  - Despacho, la principal: al lado, los turnos del barrio y la cercanía,
 *    que deciden a quién se le ofrece cada carrera. Es lo que se modifica.
 *  - Zonas de estadística: los barrios y las veredas. No deciden a quién se
 *    le avisa; dicen dónde hay más movimiento.
 *  - Lugares: los sitios que los clientes nombran sin dirección («la
 *    terminal»), con las palabras con que el asistente los reconoce.
 *
 * Cambiar el despacho o las zonas pide «Gestionar zonas y despacho»; los
 * lugares, «Gestionar lugares». Sin ellos se ve todo pero no se toca.
 */
export function Zonas() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = (['despacho', 'colas', 'zonas', 'lugares', 'direcciones'] as const).find((t) => t === params.get('ver')) ?? 'despacho';
  const zoneCount = useLive((s) => s.zones.length);
  const places = usePlaces();
  const porRevisar = useDireccionesPorRevisar();
  const colas = useColas();
  const puede = usePuede();
  const zonasEditables = puede('zonas.gestionar');
  const lugaresEditables = puede('lugares.gestionar');

  const [zonaNueva, setZonaNueva] = useState(false);
  const [lugarAbierto, setLugarAbierto] = useState<Place | 'nuevo' | null>(null);

  return (
    <div className="space-y-4 p-3 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          value={tab}
          onChange={(t: Tab) => setParams(t === 'despacho' ? {} : { ver: t }, { replace: true })}
          options={[
            { value: 'despacho', label: 'Despacho' },
            { value: 'colas', label: 'Colas', count: colas.data?.activos ? colas.data.enturnados : undefined },
            { value: 'zonas', label: 'Zonas de estadística', count: zoneCount },
            { value: 'lugares', label: 'Lugares', count: places.data?.length },
            { value: 'direcciones', label: 'Direcciones', count: porRevisar.data?.length },
          ]}
        />
        {tab === 'lugares' && lugaresEditables ? (
          <Button variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setLugarAbierto('nuevo')}>
            Nuevo lugar
          </Button>
        ) : null}
      </div>

      {tab === 'despacho' ? <DespachoPorTurnos editable={zonasEditables} /> : null}
      {tab === 'colas' ? <Colas /> : null}
      {tab === 'zonas' ? (
        <ZonasDeEstadistica editable={zonasEditables} verCifras={puede('reportes.ver')} onNueva={() => setZonaNueva(true)} />
      ) : null}
      {tab === 'lugares' ? (
        <Lugares
          places={places.data ?? []}
          cargando={places.isLoading}
          onReintentar={places.isError && !places.data ? () => void places.refetch() : undefined}
          onAbrir={lugaresEditables ? (lugar) => setLugarAbierto(lugar) : undefined}
          onNuevo={lugaresEditables ? () => setLugarAbierto('nuevo') : undefined}
        />
      ) : null}

      {tab === 'direcciones' ? <Direcciones /> : null}

      <FormularioZona open={zonaNueva} onClose={() => setZonaNueva(false)} />
      <FormularioLugar
        open={lugarAbierto !== null}
        onClose={() => setLugarAbierto(null)}
        lugar={lugarAbierto && lugarAbierto !== 'nuevo' ? lugarAbierto : undefined}
        lugares={places.data ?? []}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ lugares */

function Lugares({
  places,
  cargando,
  onReintentar,
  onAbrir,
  onNuevo,
}: {
  places: Place[];
  cargando: boolean;
  /** Con él, no se pudo leer el catálogo: no es que esté vacío. */
  onReintentar?: () => void;
  /** Sin él, el catálogo es de solo lectura. */
  onAbrir?: (lugar: Place) => void;
  onNuevo?: () => void;
}) {
  const [query, setQuery] = useState('');

  if (cargando) return <p className="text-base text-ink-muted">Cargando los lugares…</p>;
  if (onReintentar) {
    return (
      <Card>
        <EmptyState title="No se pudieron cargar los lugares" description="Revise la conexión." action={<Button onClick={onReintentar}>Reintentar</Button>} />
      </Card>
    );
  }

  if (places.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={<MapPin className="size-4" />}
          title="Catálogo vacío"
          description="Agregue los sitios que los clientes nombran sin dirección: la terminal, el parque, los hoteles. El asistente los reconoce por sus palabras clave."
          action={
            onNuevo ? (
              <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={onNuevo}>
                Agregar el primero
              </Button>
            ) : undefined
          }
        />
      </Card>
    );
  }

  const buscada = paraBuscar(query);
  const rows = places
    .filter(
      (place) =>
        !buscada ||
        paraBuscar(place.name).includes(buscada) ||
        place.aliases.some((alias) => paraBuscar(alias).includes(buscada)),
    )
    .sort((a, b) => b.uses - a.uses);

  const max = Math.max(1, ...places.map((p) => p.uses));

  return (
    <Card flush className="overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div>
          <h2 className="text-base font-semibold text-ink">Catálogo de lugares</h2>
          <p className="text-micro text-ink-muted">
            Cuando el cliente no manda ubicación ni dirección, el asistente busca aquí el lugar que nombró.
            {onAbrir ? ' Toque uno para editarlo.' : ''}
          </p>
        </div>
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar lugar o palabra clave…"
          className="w-60"
          aria-label="Buscar lugar"
        />
      </div>

      <ul>
        {rows.map((place) => (
          <li key={place.id} className="border-b border-line last:border-0">
            <button
              type="button"
              disabled={!onAbrir}
              onClick={() => onAbrir?.(place)}
              className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors duration-150 ease-[var(--ease-standard)] enabled:hover:bg-surface-sunk"
            >
              <MapPin className="size-3.5 shrink-0 text-ink-muted" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-base text-ink">{place.name}</p>
                <p className="truncate text-micro text-ink-muted">
                  {place.aliases.length > 0 ? `También: ${place.aliases.join(', ')}` : 'Sin palabras clave: solo por su nombre'}
                </p>
              </div>
              <StatusPill tone={place.kind === 'rural' || place.kind === 'vereda' ? 'positive' : 'info'} dot={false}>
                {place.kind === 'rural' || place.kind === 'vereda' ? 'vereda' : 'urbano'}
              </StatusPill>
              {/* Barra de uso: magnitud en una sola rampa, sin ejes ni leyenda. */}
              <div className="hidden w-28 items-center gap-2 sm:flex" title="Veces que reconoció un pedido">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunk">
                  <motion.div
                    initial={{ width: 0 }}
                    animate={{ width: `${(place.uses / max) * 100}%` }}
                    transition={{ duration: 0.56, ease: [0.05, 0.7, 0.1, 1] }}
                    className="h-full rounded-full bg-[var(--c-series-1)]"
                  />
                </div>
                <span className="tnum w-8 text-right text-micro text-ink-muted">{place.uses}</span>
              </div>
            </button>
          </li>
        ))}
        {rows.length === 0 ? (
          <li className="px-4 py-6 text-center text-caption text-ink-muted">Ningún lugar coincide con «{query}».</li>
        ) : null}
      </ul>
    </Card>
  );
}
