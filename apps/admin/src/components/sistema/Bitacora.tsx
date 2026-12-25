import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Fingerprint, Search, X } from 'lucide-react';
import { formatDateTime, formatRelative, hoyLocal, rangoDePeriodo } from '@tax/shared';
import { Button, Card, EmptyState, Input, Segmented, Skeleton, cn } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { plazoEnPalabras, useAuditVerification, usePlazos, type AuditEntry } from '../../api/queries';

/**
 * Bitácora (29/11/2026): quién hizo qué y cuándo, con filtros.
 *
 * Antes eran las últimas 50 filas y nada más: para saber quién había
 * suspendido a un conductor la semana pasada había que tener suerte. Ahora
 * se filtra por persona, por sobre qué fue, por fecha y por texto.
 *
 * Es de solo lectura: la bitácora no se edita ni se borra desde ningún lado.
 */

type Periodo = 'hoy' | '7d' | '30d' | 'todo';

/** Cómo se llama cada cosa para la oficina, no para la base de datos. */
const SOBRE: Record<string, string> = {
  rides: 'Carreras',
  drivers: 'Conductores',
  vehicles: 'Vehículos',
  users: 'Usuarios',
  roles: 'Roles y permisos',
  zones: 'Zonas',
  places: 'Lugares',
  customers: 'Clientes',
  dispatch_settings: 'Despacho',
  fleet_rules: 'Reglas de la flota',
  document_types: 'Documentos que se exigen',
  document_exceptions: 'Excepciones de documentos',
  document_import_batches: 'Cargas desde Excel',
  driver_devices: 'Celulares de conductores',
  driver_positions: 'Posiciones',
  campos_extra: 'Campos adicionales',
  direcciones_fijadas: 'Direcciones guardadas',
  direcciones_con_problemas: 'Direcciones por revisar',
  driver_messages: 'Mensajes',
  driver_shifts: 'Turnos de trabajo',
  emergencias: 'Emergencias',
  report_exports: 'Descargas',
  ride_photos: 'Fotos del lugar',
  turnos: 'Colas de turnos',
  waha_sessions: 'Líneas de WhatsApp',
};
const sobre = (entidad: string) => SOBRE[entidad] ?? entidad;

const selector =
  'h-9 cursor-pointer rounded-md border border-line bg-surface px-2.5 text-base text-ink transition-colors duration-150 hover:border-line-strong';

export function Bitacora() {
  const [periodo, setPeriodo] = useState<Periodo>('7d');
  const [actor, setActor] = useState('');
  const [entidad, setEntidad] = useState('');
  const [texto, setTexto] = useState('');
  const [buscado, setBuscado] = useState('');
  const [limite, setLimite] = useState(100);

  // Se espera a que deje de escribir para preguntar.
  useEffect(() => {
    const espera = window.setTimeout(() => setBuscado(texto.trim()), 300);
    return () => window.clearTimeout(espera);
  }, [texto]);
  // Otro filtro, otra lista: se vuelve a las primeras cien.
  useEffect(() => setLimite(100), [periodo, actor, entidad, buscado]);

  const consulta = new URLSearchParams({ limit: String(limite) });
  if (periodo !== 'todo') {
    const rango = rangoDePeriodo(periodo, hoyLocal());
    consulta.set('desde', rango.desde);
    consulta.set('hasta', rango.hasta);
  }
  if (actor) consulta.set('actor', actor);
  if (entidad) consulta.set('entity', entidad);
  if (buscado) consulta.set('q', buscado);

  const filas = useQuery({
    queryKey: ['audit', consulta.toString()],
    queryFn: () => api.get<AuditEntry[]>(`/v1/audit?${consulta.toString()}`),
    staleTime: 30_000,
    retry: false,
    placeholderData: keepPreviousData,
  });
  const filtros = useQuery({
    queryKey: ['audit-filtros'],
    queryFn: () => api.get<{ actores: string[]; entidades: string[] }>('/v1/audit/filtros'),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const verificacion = useAuditVerification();
  const plazos = usePlazos();

  if (filas.isError && !filas.data) {
    const sinPermiso = filas.error instanceof ApiError && filas.error.status === 403;
    return (
      <Card>
        <EmptyState
          icon={<Fingerprint className="size-4" />}
          title="No se pudo leer la bitácora"
          description={sinPermiso ? 'Le quitaron el permiso «Ver la auditoría»: ya no la puede ver.' : 'Revise la conexión y vuelva a intentarlo.'}
          action={
            sinPermiso ? undefined : (
              <Button size="sm" loading={filas.isFetching} onClick={() => void filas.refetch()}>
                Reintentar
              </Button>
            )
          }
        />
      </Card>
    );
  }

  const lista = filas.data ?? [];
  const hayFiltros = actor !== '' || entidad !== '' || texto !== '' || periodo !== '7d';
  const limpiar = () => {
    setActor('');
    setEntidad('');
    setTexto('');
    setPeriodo('7d');
  };

  return (
    <div className="space-y-3">
      <Card className="flex flex-wrap items-center gap-2">
        <Segmented
          ink
          value={periodo}
          onChange={(p: Periodo) => setPeriodo(p)}
          options={[
            { value: 'hoy', label: 'Hoy' },
            { value: '7d', label: '7 días' },
            { value: '30d', label: '30 días' },
            { value: 'todo', label: 'Todo' },
          ]}
        />
        <select value={actor} onChange={(e) => setActor(e.target.value)} aria-label="Quién lo hizo" className={selector}>
          <option value="">Cualquier persona</option>
          {(filtros.data?.actores ?? []).map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <select value={entidad} onChange={(e) => setEntidad(e.target.value)} aria-label="Sobre qué" className={selector}>
          <option value="">Sobre cualquier cosa</option>
          {(filtros.data?.entidades ?? [])
            .map((e) => ({ clave: e, nombre: sobre(e) }))
            .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'))
            .map((e) => (
              <option key={e.clave} value={e.clave}>
                {e.nombre}
              </option>
            ))}
        </select>
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
          <Input
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            placeholder="Buscar: «suspendió», una placa, el código de una carrera…"
            className="pl-8"
            aria-label="Buscar en la bitácora"
          />
        </div>
        {hayFiltros ? (
          <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={limpiar}>
            Quitar filtros
          </Button>
        ) : null}
      </Card>

      <Card flush className="overflow-hidden">
        {filas.isLoading ? (
          <Skeleton className="m-4 h-64" />
        ) : lista.length === 0 ? (
          <EmptyState icon={<Fingerprint className="size-4" />} title="Nada con esos filtros" description="Pruebe con un periodo más largo o quite algún filtro." />
        ) : (
          <div className={cn('overflow-x-auto transition-opacity duration-150', filas.isPlaceholderData && 'opacity-60')}>
            <table className="w-full min-w-[56rem] text-left">
              <thead>
                <tr className="border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.06em] text-ink-muted">
                  <th className="py-2.5 pl-4 pr-3 font-medium">Cuándo</th>
                  <th className="px-3 py-2.5 font-medium">Quién</th>
                  <th className="px-3 py-2.5 font-medium">Qué hizo</th>
                  <th className="px-3 py-2.5 font-medium">Sobre qué</th>
                  <th className="py-2.5 pl-3 pr-4 text-right font-medium">Desde</th>
                </tr>
              </thead>
              <tbody>
                {lista.map((fila) => (
                  <tr key={fila.seq} className="border-b border-line last:border-b-0 hover:bg-surface-sunk">
                    <td className="whitespace-nowrap py-2.5 pl-4 pr-3">
                      <p className="text-base tnum text-ink">{formatDateTime(fila.at)}</p>
                      <p className="text-micro text-ink-muted">{formatRelative(fila.at)}</p>
                    </td>
                    <td className="px-3 py-2.5">
                      <button
                        type="button"
                        onClick={() => setActor(fila.actorName)}
                        title="Ver solo lo que hizo esta persona"
                        className="text-left text-base font-medium text-ink underline-offset-2 hover:underline"
                      >
                        {fila.actorName}
                      </button>
                      <p className="text-micro text-ink-muted">{fila.role}</p>
                    </td>
                    <td className="px-3 py-2.5 text-base text-ink">{fila.action}</td>
                    <td className="px-3 py-2.5">
                      <p className="text-base text-ink-secondary">{sobre(fila.entity)}</p>
                      {fila.entityId ? <p className="font-mono text-micro text-ink-muted">{fila.entityId}</p> : null}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pl-3 pr-4 text-right font-mono text-micro text-ink-muted" title={`Fila ${fila.seq} · huella ${fila.hash.slice(0, 12)}…`}>
                      {fila.ip ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {lista.length >= limite && limite < 500 ? (
          <div className="border-t border-line px-4 py-2.5 text-center">
            <Button size="sm" loading={filas.isFetching} onClick={() => setLimite((l) => Math.min(500, l + 200))}>
              Mostrar más
            </Button>
          </div>
        ) : lista.length >= 500 ? (
          <p className="border-t border-line px-4 py-2.5 text-center text-caption text-ink-muted">
            Se muestran las 500 más recientes. Para ver las anteriores, filtre por persona, por tema o busque un texto.
          </p>
        ) : null}
      </Card>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-ink-muted">
        <span className="flex items-center gap-1.5">
          <Fingerprint className="size-3.5" />
          {verificacion.data ? (
            verificacion.data.ok && verificacion.data.sinClave ? (
              <strong className="text-danger">
                La cadena está completa, pero {verificacion.data.sinClave.cuantas} filas (de la {verificacion.data.sinClave.desdeSeq} a la{' '}
                {verificacion.data.sinClave.hastaSeq}) no llevan la firma de la aplicación. Es normal solo si en esos días se volvió a una versión anterior.
              </strong>
            ) : verificacion.data.ok ? (
              <span className="font-medium text-ink">Nadie ha alterado la bitácora: la cadena está completa.</span>
            ) : (
              <strong className="text-danger">La cadena se rompe en la fila {verificacion.data.brokenAtSeq}: alguien la tocó.</strong>
            )
          ) : verificacion.isError ? (
            'No se pudo comprobar la cadena: revise la conexión.'
          ) : (
            'Comprobando que nadie la haya alterado…'
          )}
        </span>
        <span>
          {lista.length} {lista.length === 1 ? 'fila' : 'filas'} a la vista · no se puede editar ni borrar
        </span>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { label: 'Fotos del lugar', value: plazos.data ? `Se borran a los ${plazos.data.fotosDias} días` : '—' },
          { label: 'Recorrido GPS', value: plazos.data ? `Se borra a los ${plazoEnPalabras(plazos.data.posicionesDias)}` : '—' },
          { label: 'Conversaciones', value: 'Las guarda Chatwoot' },
          { label: 'Carreras y bitácora', value: 'Se conservan' },
        ].map((item) => (
          <div key={item.label} className="rounded-md border border-line bg-surface px-3 py-2.5">
            <p className="text-micro uppercase tracking-[0.06em] text-ink-muted">{item.label}</p>
            <p className="mt-0.5 text-base font-medium text-ink">{item.value}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
