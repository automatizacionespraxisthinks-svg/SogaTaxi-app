import { Link } from 'react-router';
import { LogIn, LogOut, TriangleAlert } from 'lucide-react';
import { CIERRE_DE_TURNO, cierreAjeno, formatTime, type CierreDeTurno, type NovedadDeTurno } from '@tax/shared';
import { Card, cn } from '@tax/ui';
import { useNovedadesDeTurno } from '../api/mensajes';
import { duracion } from '../api/recorridos';
import { usePuede } from '../api/queries';

/** «Móvil 37» si se conoce el número interno; si no, la placa. */
export const nombreDelMovil = (n: { movil: string | null; placa: string }) => (n.movil ? `Móvil ${n.movil}` : n.placa);

/** «cerró turno · lo cerró el conductor · 8 h 10 min». */
export function textoDelCierre(cierre: string | null, minutos: number | null): string {
  const motivo = cierre ? (CIERRE_DE_TURNO[cierre as CierreDeTurno] ?? cierre) : null;
  return ['cerró turno', motivo, minutos !== null ? duracion(minutos) : null].filter(Boolean).join(' · ');
}

/**
 * Inicios y cierres de turno de las últimas 24 horas (02/12/2026), en vivo.
 *
 * Salen de la base, no del socket: quien entra al panel después los ve
 * igual. Sin sonido. El cierre que no hizo el conductor —se cerró solo, lo
 * cerró la oficina, lo relevaron— va resaltado: es el que hay que atender.
 */
export function NovedadesDeTurno({ className }: { className?: string }) {
  const consulta = useNovedadesDeTurno();
  const novedades = consulta.data?.novedades ?? [];

  return (
    <Card flush className={cn('shrink-0 overflow-hidden', className)}>
      <div className="flex items-center justify-between gap-2 bg-ink px-3 py-1.5">
        <h2 className="text-micro font-semibold uppercase tracking-[0.07em] text-on-ink">Novedades de turno</h2>
        <span className="text-micro text-on-ink-muted">últimas 24 h</span>
      </div>
      {consulta.isError ? (
        <p className="px-3 py-2 text-caption text-ink-muted">No se pudieron cargar.</p>
      ) : novedades.length === 0 ? (
        <p className="px-3 py-2 text-caption text-ink-muted">{consulta.isLoading ? 'Cargando…' : 'Nadie ha abierto ni cerrado turno en las últimas 24 horas.'}</p>
      ) : (
        <ul className="max-h-64 divide-y divide-line overflow-y-auto">
          {novedades.map((n) => (
            <Novedad key={n.id} n={n} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function Novedad({ n }: { n: NovedadDeTurno }) {
  const ajeno = n.tipo === 'cierre' && cierreAjeno(n.cierre);
  // Sin permiso de ver Flota, el nombre va sin enlace a la ficha (03/12/2026).
  const verFicha = usePuede()('flota.ver');
  const claseNombre = cn('font-semibold', verFicha && 'hover:underline', ajeno ? 'text-[var(--tone-ink)]' : 'text-ink');
  return (
    <li className={cn('flex items-start gap-2 px-3 py-1.5 text-caption', ajeno && 'tone-warning bg-[var(--tone-bg)]')}>
      {n.tipo === 'inicio' ? (
        <LogIn className="mt-0.5 size-3.5 shrink-0 text-[var(--estado-disponible-ink)]" />
      ) : ajeno ? (
        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-[var(--tone-ink)]" />
      ) : (
        <LogOut className="mt-0.5 size-3.5 shrink-0 text-ink-muted" />
      )}
      <span className={cn('min-w-0 flex-1', ajeno ? 'text-[var(--tone-ink)]' : 'text-ink-secondary')}>
        {verFicha ? (
          <Link to={`/flota/conductor/${n.driverId}`} className={claseNombre} title={n.conductor}>
            {nombreDelMovil(n)}
          </Link>
        ) : (
          <span className={claseNombre} title={n.conductor}>
            {nombreDelMovil(n)}
          </span>
        )}{' '}
        {n.tipo === 'inicio' ? 'inició turno' : textoDelCierre(n.cierre, n.minutos)}
      </span>
      <span className={cn('tnum shrink-0', ajeno ? 'text-[var(--tone-ink)]' : 'text-ink-muted')}>{formatTime(n.at)}</span>
    </li>
  );
}
