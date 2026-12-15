import { Interruptor } from '../Interruptor';
import { useState } from 'react';
import { Lock, Plus, X } from 'lucide-react';
import { formatDateTime } from '@tax/shared';
import { Banner, Button, EmptyState, Input, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import {
  useExcepciones,
  useRefrescarDocumentos,
  useTipos,
  type Agenda,
  type Entidad,
  type Reglas,
  type TipoDeDocumento,
} from '../../api/documentos';

/**
 * Qué se exige (29/11/2026): la lista de documentos, cuáles avisan antes de
 * vencer y cuáles bloquean; con cuántos días se recuerda y a quién; y el
 * bloqueo general, con lo que haría hoy antes de prenderlo.
 */
export function QueSeExige({ agenda, editable }: { agenda: Agenda; editable: boolean }) {
  const toast = useToast();
  const refrescar = useRefrescarDocumentos();
  const tipos = useTipos();
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [plazo, setPlazo] = useState('');
  const [nuevo, setNuevo] = useState<{ nombre: string; entidad: Entidad } | null>(null);
  const reglas = agenda.reglas;

  const hacer = async (clave: string, accion: () => Promise<unknown>, hecho?: string): Promise<boolean> => {
    setOcupado(clave);
    try {
      await accion();
      await refrescar();
      if (hecho) toast.push({ tone: 'positive', title: hecho });
      return true;
    } catch (causa) {
      toast.push({ tone: 'critical', title: 'No se pudo cambiar', description: causa instanceof ApiError ? causa.message : undefined });
      return false;
    } finally {
      setOcupado(null);
    }
  };
  const cambiarTipo = (t: TipoDeDocumento, cambios: Partial<Pick<TipoDeDocumento, 'avisa' | 'bloquea' | 'activo'>>) =>
    hacer(t.id, () => api.patch(`/v1/admin/documentos/tipos/${t.id}`, cambios));
  const cambiarReglas = (cambios: Partial<Reglas>, hecho?: string) => hacer('reglas', () => api.put('/v1/admin/documentos/reglas', cambios), hecho);

  const prenderBloqueo = () => {
    const r = agenda.resumen;
    if (
      !reglas.bloqueo &&
      !window.confirm(
        `Al activarlo, ${r.noPuedenTrabajar} ${r.noPuedenTrabajar === 1 ? 'conductor no podrá' : 'conductores no podrán'} abrir turno y ${r.vehiculosBloqueados} ${r.vehiculosBloqueados === 1 ? 'carro queda' : 'carros quedan'} bloqueados hasta que se actualicen sus fechas.\n\n¿Activar el bloqueo?`,
      )
    ) {
      return;
    }
    void cambiarReglas({ bloqueo: !reglas.bloqueo }, reglas.bloqueo ? 'Bloqueo desactivado' : 'Bloqueo activado');
  };

  const activos = (tipos.data ?? []).filter((t) => t.activo);

  return (
    <div className="space-y-4">
      <section className={cn('rounded-lg border bg-surface p-4 shadow-sm', reglas.bloqueo ? 'border-2 border-ink' : 'border-line')}>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-ink">Bloqueo por documentos vencidos: {reglas.bloqueo ? 'activado' : 'apagado'}</h3>
            <p className="mt-0.5 text-base text-ink-secondary">
              {reglas.bloqueo ? 'Hoy no pueden trabajar ' : 'Si lo activa ahora, no podrán trabajar '}
              <span className={cn('font-semibold', agenda.resumen.noPuedenTrabajar > 0 && 'text-danger')}>
                {agenda.resumen.noPuedenTrabajar} {agenda.resumen.noPuedenTrabajar === 1 ? 'conductor' : 'conductores'}
              </span>{' '}
              y quedan bloqueados{' '}
              <span className={cn('font-semibold', agenda.resumen.vehiculosBloqueados > 0 && 'text-danger')}>
                {agenda.resumen.vehiculosBloqueados} {agenda.resumen.vehiculosBloqueados === 1 ? 'carro' : 'carros'}
              </span>
              . Una fecha vacía no bloquea.
            </p>
          </div>
          {editable ? (
            <Button variant={reglas.bloqueo ? 'secondary' : 'primary'} loading={ocupado === 'reglas'} onClick={prenderBloqueo}>
              {reglas.bloqueo ? 'Desactivar' : 'Activar bloqueo'}
            </Button>
          ) : null}
        </div>
      </section>

      <section className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
        {tipos.isError && !tipos.data ? (
          <EmptyState title="No se pudo cargar la lista" description="Revise la conexión." action={<Button loading={tipos.isFetching} onClick={() => void tipos.refetch()}>Reintentar</Button>} />
        ) : null}
        <div className="overflow-x-auto">
        <table className="w-full min-w-[34rem] text-left text-base">
          <thead className="border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.05em] text-ink-muted">
            <tr>
              <th className="px-4 py-2 font-medium">Documento</th>
              <th className="px-3 py-2 font-medium">Lo tiene</th>
              <th className="px-3 py-2 text-center font-medium">Avisa antes de vencer</th>
              <th className="px-3 py-2 text-center font-medium">Bloquea al vencer</th>
              <th className="w-12 px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {activos.map((t) => (
              <tr key={t.id} className="border-b border-line last:border-0">
                <td className="px-4 py-2.5 text-ink">{t.nombre}</td>
                <td className="px-3 py-2.5 text-ink-muted">{t.entidad === 'conductor' ? 'El conductor' : 'El vehículo'}</td>
                <td className="px-3 py-2.5 text-center">
                  <Interruptor checked={t.avisa} disabled={!editable || t.fijo || ocupado === t.id} onChange={() => void cambiarTipo(t, { avisa: !t.avisa })} aria-label={`${t.nombre} avisa`} />
                </td>
                <td className="px-3 py-2.5 text-center">
                  <Interruptor checked={t.bloquea} disabled={!editable || t.fijo || ocupado === t.id} onChange={() => void cambiarTipo(t, { bloquea: !t.bloquea })} aria-label={`${t.nombre} bloquea`} />
                </td>
                <td className="px-3 py-2.5 text-right">
                  {t.fijo ? (
                    <Lock className="ml-auto size-4 text-ink-muted" aria-label="Obligatorio: siempre avisa y bloquea" />
                  ) : editable ? (
                    <button
                      type="button"
                      title="Dejar de exigirlo"
                      aria-label={`Dejar de exigir ${t.nombre}`}
                      onClick={() => {
                        if (window.confirm(`¿Dejar de exigir «${t.nombre}»? Sus fechas se conservan, pero ya no avisa ni bloquea.`)) void cambiarTipo(t, { activo: false });
                      }}
                      className="ml-auto flex size-7 items-center justify-center rounded-md text-ink-muted hover:bg-surface-sunk hover:text-ink"
                    >
                      <X className="size-4" />
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        {editable ? (
          <div className="border-t border-line px-4 py-3">
            {nuevo ? (
              <div className="flex flex-wrap items-end gap-2">
                <label className="block min-w-52 flex-1">
                  <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Nombre del documento</span>
                  <Input autoFocus value={nuevo.nombre} maxLength={60} onChange={(e) => setNuevo({ ...nuevo, nombre: e.target.value })} placeholder="Revisión de gas" />
                </label>
                <label className="block">
                  <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Lo tiene</span>
                  <select
                    value={nuevo.entidad}
                    onChange={(e) => setNuevo({ ...nuevo, entidad: e.target.value as Entidad })}
                    className="h-9 rounded-md border border-line bg-surface px-2.5 text-base text-ink"
                  >
                    <option value="vehiculo">El vehículo</option>
                    <option value="conductor">El conductor</option>
                  </select>
                </label>
                <Button onClick={() => setNuevo(null)}>Cancelar</Button>
                <Button
                  variant="primary"
                  disabled={nuevo.nombre.trim().length < 3}
                  loading={ocupado === 'nuevo'}
                  onClick={() =>
                    void hacer('nuevo', () => api.post('/v1/admin/documentos/tipos', { nombre: nuevo.nombre.trim(), entidad: nuevo.entidad, avisa: true, bloquea: false }), 'Documento agregado').then((bien) => {
                      // Si falló, lo escrito se conserva para corregirlo.
                      if (bien) setNuevo(null);
                    })
                  }
                >
                  Agregar
                </Button>
              </div>
            ) : (
              <button type="button" onClick={() => setNuevo({ nombre: '', entidad: 'vehiculo' })} className="flex items-center gap-1.5 text-base text-ink-secondary hover:text-ink">
                <Plus className="size-4" />
                Agregar otro documento
              </button>
            )}
          </div>
        ) : null}
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-lg border border-line bg-surface p-4 shadow-sm">
          <h3 className="text-base font-semibold text-ink">Cuándo se avisa</h3>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-base text-ink-muted">Faltando</span>
            {reglas.diasDeAviso.map((d) => (
              <span key={d} className="inline-flex h-8 items-center gap-1 rounded-full bg-ink pl-3 pr-1.5 text-base font-medium text-on-ink">
                {d === 1 ? '1 día' : `${d} días`}
                {editable && reglas.diasDeAviso.length > 1 ? (
                  <button
                    type="button"
                    aria-label={`Quitar el aviso a ${d} días`}
                    // Uno a la vez: dos seguidos partían de la lista vieja y devolvían el primero.
                    disabled={ocupado === 'reglas'}
                    onClick={() => void cambiarReglas({ diasDeAviso: reglas.diasDeAviso.filter((x) => x !== d) })}
                    className="flex size-5 items-center justify-center rounded-full hover:bg-on-ink/20"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : (
                  <span className="w-1.5" />
                )}
              </span>
            ))}
            {editable && reglas.diasDeAviso.length < 6 ? (
              <form
                className="flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  const n = Number(plazo);
                  if (ocupado === 'reglas') return;
                  if (!Number.isInteger(n) || n < 1 || n > 180 || reglas.diasDeAviso.includes(n)) {
                    toast.push({ tone: 'warning', title: reglas.diasDeAviso.includes(n) ? `Ya se avisa faltando ${n} ${n === 1 ? 'día' : 'días'}` : 'Son de 1 a 180 días' });
                    return;
                  }
                  void cambiarReglas({ diasDeAviso: [...reglas.diasDeAviso, n] }).then((bien) => {
                    if (bien) setPlazo('');
                  });
                }}
              >
                <span className="block w-16">
                  <Input value={plazo} onChange={(e) => setPlazo(e.target.value.replace(/\D/g, ''))} placeholder="días" inputMode="numeric" maxLength={3} className="h-8 text-center" aria-label="Días del nuevo aviso" />
                </span>
                <Button size="sm" type="submit" disabled={!plazo || ocupado === 'reglas'}>
                  Agregar
                </Button>
              </form>
            ) : null}
          </div>
          <p className="mt-2 text-caption text-ink-muted">Y sigue avisando cada día después de vencido, hasta que se actualice la fecha.</p>
        </section>

        <section className="rounded-lg border border-line bg-surface p-4 shadow-sm">
          <h3 className="text-base font-semibold text-ink">Por dónde se avisa</h3>
          <label className="mt-2 flex items-center justify-between gap-3 border-b border-line py-2">
            <span className="min-w-0">
              <span className="block text-base text-ink">Al conductor, en su aplicación</span>
              <span className="block text-caption text-ink-muted">Le aparece al abrirla; lo quita con la X cuando lo lee.</span>
            </span>
            <Interruptor checked={reglas.avisarAlConductor} disabled={!editable || ocupado === 'reglas'} onChange={() => void cambiarReglas({ avisarAlConductor: !reglas.avisarAlConductor })} aria-label="Avisar al conductor" />
          </label>
          <label className="flex items-center justify-between gap-3 py-2">
            <span className="min-w-0">
              <span className="block text-base text-ink">A la oficina, en este panel</span>
              <span className="block text-caption text-ink-muted">El número rojo del menú y la pestaña Recordatorios.</span>
            </span>
            <Interruptor checked={reglas.avisarALaOficina} disabled={!editable || ocupado === 'reglas'} onChange={() => void cambiarReglas({ avisarALaOficina: !reglas.avisarALaOficina })} aria-label="Avisar a la oficina" />
          </label>
        </section>
      </div>
      {!editable ? <Banner tone="info">Para cambiar esto hace falta el permiso «Configurar documentos».</Banner> : null}
    </div>
  );
}

/** Quién está habilitado por excepción, hasta cuándo y quién lo autorizó; y las que ya pasaron. */
export function Excepciones({ puedeRetirar }: { puedeRetirar: boolean }) {
  const toast = useToast();
  const refrescar = useRefrescarDocumentos();
  const { data, isLoading, isError, isFetching, refetch } = useExcepciones();
  const [retirando, setRetirando] = useState<string | null>(null);
  if (isLoading) return <p className="text-base text-ink-muted">Cargando…</p>;
  if (isError && !data) {
    return <EmptyState title="No se pudieron cargar las excepciones" description="Revise la conexión." action={<Button loading={isFetching} onClick={() => void refetch()}>Reintentar</Button>} />;
  }
  const vigentes = (data ?? []).filter((e) => e.vigente);
  const pasadas = (data ?? []).filter((e) => !e.vigente).slice(0, 30);

  const retirar = async (id: string) => {
    setRetirando(id);
    try {
      await api.del(`/v1/admin/documentos/excepciones/${id}`);
      await refrescar();
      toast.push({ tone: 'warning', title: 'Excepción retirada' });
    } catch (causa) {
      toast.push({ tone: 'critical', title: 'No se pudo retirar', description: causa instanceof ApiError ? causa.message : undefined });
    } finally {
      setRetirando(null);
    }
  };
  const quien = (e: (typeof vigentes)[number]) => (e.driverId ? `${e.conductor ?? 'Conductor'} · código ${e.codigo ?? '—'}` : `${e.movil ? `Móvil ${e.movil} · ` : ''}${e.placa ?? 'Vehículo'}`);

  return (
    <div className="space-y-4">
      <section className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
        <h3 className="border-b border-line bg-surface-sunk px-4 py-2 text-base font-semibold text-ink">
          Vigentes <span className="tnum font-normal text-ink-muted">· {vigentes.length}</span>
        </h3>
        {vigentes.length === 0 ? (
          <EmptyState title="Nadie está habilitado por excepción" description="Se habilita desde la ficha del conductor o del vehículo, para un caso especial y por unos días." />
        ) : (
          vigentes.map((e) => (
            <div key={e.id} className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3 last:border-b-0">
              <div className="min-w-0 flex-1">
                <p className="truncate text-base font-medium text-ink">{quien(e)}</p>
                <p className="text-base text-ink-secondary">«{e.motivo}»</p>
                <p className="text-caption text-ink-muted">
                  Hasta el {formatDateTime(e.hasta)} · autorizó {e.autorizo} el {formatDateTime(e.creada)}
                </p>
              </div>
              {puedeRetirar ? (
                <Button size="sm" loading={retirando === e.id} onClick={() => void retirar(e.id)}>
                  Retirar ahora
                </Button>
              ) : null}
            </div>
          ))
        )}
      </section>
      {pasadas.length > 0 ? (
        <section className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
          <h3 className="border-b border-line bg-surface-sunk px-4 py-2 text-base font-semibold text-ink">Anteriores</h3>
          {pasadas.map((e) => (
            <div key={e.id} className="border-b border-line px-4 py-2.5 last:border-b-0">
              <p className="truncate text-base text-ink-secondary">
                {quien(e)} · <span className="text-ink-muted">«{e.motivo}»</span>
              </p>
              <p className="text-caption text-ink-muted">
                {e.retirada ? `Retirada por ${e.retiro ?? '—'} el ${formatDateTime(e.retirada)}` : `Se cumplió el ${formatDateTime(e.hasta)}`} · autorizó {e.autorizo}
              </p>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

/** Un interruptor solo, sin texto al lado: en una tabla, el encabezado ya dice qué es. */
