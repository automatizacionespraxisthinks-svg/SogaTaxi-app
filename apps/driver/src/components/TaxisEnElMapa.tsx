import { useEffect, useRef, useState } from 'react';
import type { MapaDeTaxis as Datos } from '@tax/shared';
import { LocateFixed } from 'lucide-react';
import { api } from '../api/client';
import { COLOR_DEL_ESTADO, MapaDeTaxis } from '../mapa/MapaDeTaxis';
import { Encima } from './Turnos';

/** Cada cuánto se piden los taxis con el mapa abierto. */
const CADA_MS = 10_000;

const LEYENDA: [keyof typeof COLOR_DEL_ESTADO, string][] = [
  ['libre', 'Libre'],
  ['en_camino', 'En camino'],
  ['en_el_lugar', 'En el lugar'],
  ['en_curso', 'En carrera'],
];

/**
 * «Taxis conectados» (12/12/2026, dibujo `dibujo-mapa-taxis.html`): todos
 * los taxis con turno abierto, libres y ocupados, como carros en el mapa de
 * Sogamoso. Sin número de móvil. Solo pide datos mientras está abierto.
 */
export function TaxisEnElMapa({ onVolver }: { onVolver: () => void }) {
  const contenedor = useRef<HTMLDivElement>(null);
  const mapa = useRef<MapaDeTaxis | null>(null);
  const [cuenta, setCuenta] = useState<{ libres: number; ocupados: number } | null>(null);
  const [sinDatos, setSinDatos] = useState(false);

  useEffect(() => {
    if (!contenedor.current) return;
    const m = new MapaDeTaxis(contenedor.current);
    mapa.current = m;
    let vivo = true;
    const pedir = () =>
      api
        .get<Datos>('/v1/driver/mapa')
        .then((datos) => {
          if (!vivo) return;
          m.poner(datos);
          const libres = datos.taxis.filter((t) => t.estado === 'libre').length;
          setCuenta({ libres, ocupados: datos.taxis.length - libres });
          setSinDatos(false);
        })
        .catch(() => vivo && setSinDatos(true));
    void pedir();
    const id = window.setInterval(() => void pedir(), CADA_MS);
    return () => {
      vivo = false;
      window.clearInterval(id);
      m.destruir();
      mapa.current = null;
    };
  }, []);

  return (
    <Encima titulo="Taxis conectados" onVolver={onVolver}>
      <div className="border-b border-line bg-surface px-4 py-2 text-lg text-ink">
        {cuenta ? (
          <>
            <b className="text-xl" style={{ color: '#0B7A30' }}>
              {cuenta.libres} {cuenta.libres === 1 ? 'libre' : 'libres'}
            </b>{' '}
            · {cuenta.ocupados} {cuenta.ocupados === 1 ? 'ocupado' : 'ocupados'}
          </>
        ) : sinDatos ? (
          'Sin conexión: se vuelve a intentar sola.'
        ) : (
          'Buscando taxis…'
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        {/* Envuelto: la hoja de MapLibre le pone `position: relative` al contenedor y el alto se iba a cero. */}
        <div className="absolute inset-0">
          <div ref={contenedor} className="h-full w-full" />
        </div>
        <button
          type="button"
          aria-label="Centrar en mi taxi"
          onClick={() => mapa.current?.centrar()}
          className="absolute bottom-16 right-3 flex size-12 items-center justify-center rounded-full bg-surface text-ink shadow-md"
        >
          <LocateFixed className="size-6" />
        </button>
        <div className="absolute inset-x-0 bottom-0 flex flex-wrap gap-x-3 gap-y-1 bg-surface/90 px-3 py-2 text-caption text-ink">
          {LEYENDA.map(([estado, texto]) => (
            <span key={estado} className="inline-flex items-center gap-1.5">
              <span className="inline-block size-3 rounded-full" style={{ background: COLOR_DEL_ESTADO[estado] }} />
              {texto}
            </span>
          ))}
        </div>
      </div>
    </Encima>
  );
}
