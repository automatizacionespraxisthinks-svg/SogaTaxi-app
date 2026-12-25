import { useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Check, Download, FileSpreadsheet, Undo2, Upload } from 'lucide-react';
import { diaLocal, formatDateTime } from '@tax/shared';
import { Banner, Button, Modal, Segmented, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { useCargas, useRefrescarDocumentos, type Entidad, type VistaPrevia } from '../../api/documentos';
import { fechaCorta } from '../Papeles';

/**
 * Cargar fechas desde Excel (29/11/2026), en tres pasos: descargar la
 * plantilla —que ya trae todos los móviles y las fechas que hay—, llenarla y
 * subirla, y revisar antes de guardar.
 *
 * Nada cambia hasta confirmar. La vista previa dice cuántas fechas son
 * nuevas, cuáles cambian (con lo que hay hoy tachado), cuáles traen error y
 * cuáles son dudosas; y una carga se puede deshacer durante 24 horas.
 */

/** El archivo en base64, que es como lo recibe la API. */
function leerEnBase64(archivo: File): Promise<string> {
  return new Promise((resolver, rechazar) => {
    const lector = new FileReader();
    lector.onload = () => resolver(String(lector.result).split(',')[1] ?? '');
    lector.onerror = () => rechazar(new Error('No se pudo leer el archivo'));
    lector.readAsDataURL(archivo);
  });
}

export function CargaExcel({ abierta, onCerrar }: { abierta: boolean; onCerrar: () => void }) {
  const toast = useToast();
  const refrescar = useRefrescarDocumentos();
  const cargas = useCargas(abierta);
  const [entidad, setEntidad] = useState<Entidad>('vehiculo');
  const [archivo, setArchivo] = useState<string | null>(null);
  const [previa, setPrevia] = useState<VistaPrevia | null>(null);
  /** Las dudosas no entran solas: se marcan una por una. */
  const [conDudosas, setConDudosas] = useState(false);
  const [ocupado, setOcupado] = useState<'plantilla' | 'leyendo' | 'guardando' | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const campo = useRef<HTMLInputElement>(null);

  const reiniciar = () => {
    setArchivo(null);
    setPrevia(null);
    setConDudosas(false);
    setError(null);
    if (campo.current) campo.current.value = '';
  };
  const cerrar = () => {
    // Leyendo o guardando no se cierra: la respuesta llegaría a una ventana ya cerrada.
    if (ocupado) return;
    reiniciar();
    onCerrar();
  };

  const descargar = async () => {
    setOcupado('plantilla');
    try {
      await api.download(`/v1/admin/documentos/plantilla?entidad=${entidad}`, `fechas-${entidad === 'vehiculo' ? 'vehiculos' : 'conductores'}.xlsx`);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo descargar la plantilla.');
    } finally {
      setOcupado(null);
    }
  };

  const subir = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    setPrevia(null);
    setOcupado('leyendo');
    try {
      if (f.size > 600_000) throw new Error('El archivo es demasiado grande. Use la plantilla que se descarga aquí.');
      const contenido = await leerEnBase64(f);
      const leida = await api.post<VistaPrevia>('/v1/admin/documentos/carga/previa', { entidad, archivo: contenido });
      setArchivo(f.name);
      setPrevia(leida);
    } catch (causa) {
      setError(causa instanceof ApiError || causa instanceof Error ? causa.message : 'No se pudo leer el archivo.');
      if (campo.current) campo.current.value = '';
    } finally {
      setOcupado(null);
    }
  };

  const paraGuardar = previa ? previa.cambios.filter((c) => conDudosas || !c.dudosa) : [];

  const guardar = async () => {
    if (paraGuardar.length === 0) return;
    setOcupado('guardando');
    setError(null);
    try {
      const r = await api.post<{ guardadas: number }>('/v1/admin/documentos/carga', {
        entidad,
        cambios: paraGuardar.map((c) => ({ de: c.de, clave: c.clave, venceEl: c.despues, antes: c.antes ?? null })),
      });
      toast.push({ tone: r.guardadas > 0 ? 'positive' : 'info', title: `${r.guardadas} ${r.guardadas === 1 ? 'fecha guardada' : 'fechas guardadas'}`, description: r.guardadas > 0 ? 'Se puede deshacer durante 24 horas.' : 'Ya estaban guardadas o alguien las cambió antes.' });
      await Promise.all([refrescar(), cargas.refetch()]);
      reiniciar();
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Revise la conexión.');
    } finally {
      setOcupado(null);
    }
  };

  const deshacer = async (id: string, fechas: number) => {
    if (!window.confirm(`¿Deshacer esta carga? ${fechas} ${fechas === 1 ? 'fecha vuelve' : 'fechas vuelven'} a lo que tenían. Las que alguien haya cambiado después no se tocan.`)) return;
    setOcupado(id);
    try {
      const r = await api.post<{ devueltas: number; respetadas: number }>(`/v1/admin/documentos/cargas/${id}/deshacer`);
      toast.push({
        tone: 'warning',
        title: 'Carga deshecha',
        description: `${r.devueltas} devueltas${r.respetadas ? ` · ${r.respetadas} no se tocaron porque se cambiaron después` : ''}`,
      });
      await Promise.all([refrescar(), cargas.refetch()]);
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo deshacer.');
    } finally {
      setOcupado(null);
    }
  };

  return (
    <Modal
      open={abierta}
      onClose={cerrar}
      width="xl"
      title="Cargar fechas desde Excel"
      subtitle="Para poner al día muchas fechas de una vez. Nada cambia hasta que usted confirme."
      footer={
        previa ? (
          <>
            <p className="mr-auto text-base text-ink-muted">Queda en la bitácora con su usuario · se puede deshacer durante 24 horas</p>
            <Button size="lg" onClick={reiniciar} disabled={ocupado === 'guardando'}>
              Subir otro archivo
            </Button>
            <Button variant="primary" size="lg" disabled={paraGuardar.length === 0} loading={ocupado === 'guardando'} onClick={() => void guardar()}>
              Guardar {paraGuardar.length} {paraGuardar.length === 1 ? 'fecha' : 'fechas'}
            </Button>
          </>
        ) : (
          <Button size="lg" disabled={ocupado !== null} onClick={cerrar}>
            Cerrar
          </Button>
        )
      }
    >
      <div className="space-y-4">
        {previa ? null : (
          <>
            <Segmented
              value={entidad}
              onChange={(v: Entidad) => {
                if (!ocupado) setEntidad(v);
              }}
              options={[
                { value: 'vehiculo', label: 'Fechas de vehículos' },
                { value: 'conductor', label: 'Fechas de conductores' },
              ]}
            />
            <div className="grid gap-3 md:grid-cols-3">
              <Paso numero={1} titulo="Descargue la plantilla">
                <p>Trae todos los {entidad === 'vehiculo' ? 'móviles y placas' : 'conductores'}, con las fechas que ya están guardadas.</p>
                <Button className="mt-3" icon={<Download className="size-4" />} loading={ocupado === 'plantilla'} onClick={() => void descargar()}>
                  Descargar plantilla
                </Button>
              </Paso>
              <Paso numero={2} titulo="Llénela en Excel">
                <p>Escriba la fecha en la columna de cada documento: 15/03/2027 o 150327. No cambie los encabezados.</p>
                <p className="mt-2">Una casilla vacía no borra nada.</p>
              </Paso>
              <Paso numero={3} titulo="Súbala para revisar">
                <p>Antes de guardar verá qué cambia y qué trae error.</p>
                <input
                  ref={campo}
                  type="file"
                  accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="sr-only"
                  aria-label="Archivo de Excel"
                  onChange={(e) => void subir(e.target.files?.[0])}
                />
                <Button className="mt-3" variant="primary" icon={<Upload className="size-4" />} loading={ocupado === 'leyendo'} onClick={() => campo.current?.click()}>
                  Elegir el archivo
                </Button>
              </Paso>
            </div>
          </>
        )}

        {error ? <Banner tone="critical" icon={<AlertTriangle className="size-4" />}>{error}</Banner> : null}

        {previa ? (
          <>
            <p className="flex items-center gap-2 text-base text-ink-secondary">
              <FileSpreadsheet className="size-4 shrink-0" />
              {archivo} · {entidad === 'vehiculo' ? 'vehículos' : 'conductores'}
            </p>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              <Cuenta numero={previa.nuevas} texto="Fechas nuevas" />
              <Cuenta numero={previa.cambian} texto="Fechas que cambian" />
              <Cuenta numero={previa.errores.length} texto="Con error, no se guardan" tono={previa.errores.length ? 'rojo' : undefined} />
              <Cuenta numero={previa.sinCambios} texto="Sin cambios" tono="gris" />
            </div>

            {previa.dudosas > 0 ? (
              <label className="flex cursor-pointer items-start gap-3 rounded-md border border-[var(--brand-line)] bg-[var(--brand-tint)] px-3 py-2.5 text-base text-ink">
                <input type="checkbox" checked={conDudosas} onChange={(e) => setConDudosas(e.target.checked)} className="mt-1 size-4 accent-[var(--ink)]" />
                <span>
                  <span className="font-semibold">
                    {previa.dudosas} {previa.dudosas === 1 ? 'fecha rara' : 'fechas raras'}: ya vencidas o a más de 5 años.
                  </span>{' '}
                  Suele ser el año mal escrito. Están marcadas abajo; marque aquí solo si de verdad son así y quiere guardarlas.
                </span>
              </label>
            ) : null}

            {previa.errores.length > 0 ? (
              <div className="tone-critical overflow-hidden rounded-md border border-[var(--tone-line)]">
                <p className="bg-[var(--tone-bg)] px-3 py-2 text-base font-semibold text-[var(--tone-ink)]">Con error: no se guardan. Corríjalas en el archivo o en «Llenar fechas».</p>
                <ul className="max-h-40 overflow-y-auto">
                  {previa.errores.map((e, i) => (
                    <li key={i} className="flex gap-3 border-t border-[var(--tone-line)] px-3 py-1.5 text-base">
                      <span className="tnum w-16 shrink-0 text-ink-muted">Fila {e.fila}</span>
                      <span className="tnum w-24 shrink-0 font-mono text-ink">{e.quien}</span>
                      <span className="min-w-0 text-ink-secondary">
                        {e.documento ? `${e.documento}: ` : ''}
                        {e.motivo}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {previa.cambios.length === 0 ? (
              <Banner tone="info">El archivo no trae ninguna fecha distinta de las que ya están guardadas.</Banner>
            ) : (
              <div className="overflow-hidden rounded-md border border-line">
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-left text-base">
                    <thead className="sticky top-0 border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.05em] text-ink-muted">
                      <tr>
                        <th className="px-3 py-2 font-medium">Móvil</th>
                        <th className="px-3 py-2 font-medium">{entidad === 'vehiculo' ? 'Placa' : 'Conductor'}</th>
                        <th className="px-3 py-2 font-medium">Documento</th>
                        <th className="px-3 py-2 font-medium">Hoy</th>
                        <th className="w-6" />
                        <th className="px-3 py-2 font-medium">Quedará</th>
                      </tr>
                    </thead>
                    <tbody>
                      {previa.cambios.slice(0, 300).map((c, i) => (
                        <tr key={i} className={cn('border-b border-line last:border-0', c.dudosa && !conDudosas && 'opacity-60')}>
                          <td className="px-3 py-1.5">
                            {c.movil ? <span className="tnum rounded bg-ink px-1.5 py-0.5 text-caption font-semibold text-on-ink">{c.movil}</span> : null}
                          </td>
                          <td className="tnum max-w-56 truncate px-3 py-1.5 text-ink">{c.quien}</td>
                          <td className="px-3 py-1.5 text-ink-secondary">{c.documento}</td>
                          <td className="tnum px-3 py-1.5 font-mono text-caption text-ink-muted">
                            {c.antes ? <span className="line-through">{fechaCorta(c.antes)}</span> : 'vacía'}
                          </td>
                          <td>
                            <ArrowRight className="size-3.5 text-ink-muted" />
                          </td>
                          <td className="tnum px-3 py-1.5 font-mono text-caption text-ink">
                            {fechaCorta(c.despues)}
                            {c.dudosa ? <span className="ml-2 font-sans text-brand-ink">{c.despues < diaLocal(new Date()) ? 'ya vencida' : 'muy lejana'} · ¿el año?</span> : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {previa.cambios.length > 300 ? (
                  <p className="border-t border-line px-3 py-1.5 text-caption text-ink-muted">Se muestran 300 de {previa.cambios.length}; se guardan todas.</p>
                ) : null}
              </div>
            )}
          </>
        ) : null}

        {!previa && (cargas.data?.length ?? 0) > 0 ? (
          <div>
            <p className="mb-1.5 text-caption font-medium uppercase tracking-[0.05em] text-ink-muted">Últimas cargas</p>
            <ul className="overflow-hidden rounded-md border border-line">
              {cargas.data!.slice(0, 5).map((c) => (
                <li key={c.id} className="flex items-center gap-3 border-b border-line px-3 py-2 text-base last:border-b-0">
                  <Check className="size-4 shrink-0 text-ink-muted" />
                  <span className="min-w-0 flex-1 text-ink-secondary">
                    {c.fechas} {c.fechas === 1 ? 'fecha' : 'fechas'} de {c.entidad === 'vehiculo' ? 'vehículos' : 'conductores'} · {c.por} · {formatDateTime(c.creada)}
                    {c.deshecha ? <span className="text-ink-muted"> · deshecha</span> : null}
                  </span>
                  {c.seDeshace ? (
                    <Button size="sm" icon={<Undo2 className="size-3.5" />} loading={ocupado === c.id} onClick={() => void deshacer(c.id, c.fechas)}>
                      Deshacer
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function Paso({ numero, titulo, children }: { numero: number; titulo: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-line bg-surface-sunk p-3">
      <p className="flex items-center gap-2 text-base font-semibold text-ink">
        <span className="flex size-6 items-center justify-center rounded-full bg-ink text-caption font-bold text-on-ink">{numero}</span>
        {titulo}
      </p>
      <div className="mt-2 text-base text-ink-secondary">{children}</div>
    </div>
  );
}

function Cuenta({ numero, texto, tono }: { numero: number; texto: string; tono?: 'rojo' | 'gris' }) {
  return (
    <div className={cn('rounded-md border px-3 py-2', tono === 'rojo' ? 'tone-critical border-[var(--tone-line)] bg-[var(--tone-bg)]' : 'border-line bg-surface')}>
      <p className={cn('tnum text-[1.5rem] font-semibold leading-tight', tono === 'rojo' ? 'text-[var(--tone-ink)]' : tono === 'gris' ? 'text-ink-muted' : 'text-ink')}>
        {numero.toLocaleString('es-CO')}
      </p>
      <p className={cn('text-caption', tono === 'rojo' ? 'text-[var(--tone-ink)]' : 'text-ink-muted')}>{texto}</p>
    </div>
  );
}
