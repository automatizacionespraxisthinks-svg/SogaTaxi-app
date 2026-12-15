import { useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { formatDateTime } from '@tax/shared';
import { Banner, Button, Input, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { useRefrescarDocumentos } from '../api/documentos';
import { leerFecha } from '../api/documentos';
import { PastillaDePapeles, claseDeFecha, fechaCorta } from './Papeles';

/**
 * Las piezas que comparten la ficha del conductor y la del vehículo
 * (29/11/2026): las dos se leen igual y se editan igual —un solo botón
 * «Editar» vuelve editables todos los campos, y una barra abajo dice cuántos
 * cambios hay sin guardar—.
 */

/* ------------------------------------- estilo «expediente» (04/12/2026) --- */

/** El título de un bloque: letra pequeña en mayúscula, y algo al lado si hace falta. */
export function TituloDeBloque({ children, lado }: { children: ReactNode; lado?: ReactNode }) {
  return (
    <div className="mb-2 mt-6 flex items-center gap-3 first:mt-0">
      <h3 className="min-w-0 flex-1 text-micro font-semibold uppercase tracking-[0.07em] text-ink-muted">{children}</h3>
      {lado ? <div className="shrink-0 text-micro text-ink-muted">{lado}</div> : null}
    </div>
  );
}

/** La caja blanca de borde fino donde van las filas o la cuadrícula de datos. */
export function Caja({ children, peligro, className }: { children: ReactNode; peligro?: boolean; className?: string }) {
  return (
    <div className={cn('overflow-hidden rounded-lg border bg-surface', peligro ? 'border-[var(--danger-line)]' : 'border-line', className)}>
      {children}
    </div>
  );
}

/**
 * Una cuadrícula de datos con las líneas finas entre casillas: cada hijo es
 * una casilla. `columnas` es cuántas caben en pantalla ancha.
 */
export function Cuadricula({ children, columnas = 3 }: { children: ReactNode; columnas?: 2 | 3 }) {
  return (
    <div className={cn('grid gap-px overflow-hidden bg-surface', columnas === 3 ? 'sm:grid-cols-2 lg:grid-cols-3' : 'sm:grid-cols-2')}>{children}</div>
  );
}

/** Una casilla de la cuadrícula. */
export function Casilla({ children, ancha }: { children: ReactNode; ancha?: boolean }) {
  return <div className={cn('min-w-0 bg-surface px-4 py-3 outline outline-1 outline-line', ancha && 'sm:col-span-2')}>{children}</div>;
}

/**
 * Una fila de acción: ícono en un cuadro gris, título, una nota debajo y el
 * botón o interruptor a la derecha. `children` se abre debajo (un formulario).
 */
export function FilaDeFicha({
  icono,
  titulo,
  nota,
  accion,
  peligro,
  aviso,
  children,
}: {
  icono: ReactNode;
  titulo: ReactNode;
  nota?: ReactNode;
  accion?: ReactNode;
  peligro?: boolean;
  /** Algo para revisar (una suspensión en pie): dorado. */
  aviso?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={cn('border-b border-line last:border-b-0', aviso && 'bg-[var(--brand-tint)]')}>
      <div className="flex items-center gap-3 px-4 py-3">
        <span
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-md [&>svg]:size-4',
            peligro ? 'bg-[var(--danger-tint)] text-danger' : 'bg-surface-sunk text-ink-secondary',
          )}
          aria-hidden="true"
        >
          {icono}
        </span>
        <div className="min-w-0 flex-1">
          <div className={cn('text-base', peligro ? 'text-danger' : 'text-ink')}>{titulo}</div>
          {nota ? <div className="mt-0.5 text-micro text-ink-muted">{nota}</div> : null}
        </div>
        {accion ? <div className="shrink-0">{accion}</div> : null}
      </div>
      {children ? <div className="px-4 pb-4 sm:pl-[3.75rem]">{children}</div> : null}
    </div>
  );
}

/**
 * Una fecha escrita como la digita la oficina —`15/03/2027`, `150327`— que
 * se guarda como `AAAA-MM-DD`. Mientras lo escrito no es una fecha, se manda
 * tal cual: quien guarda lo ve con `fechaValida` y no deja seguir.
 */
export function EntradaDeFecha({
  valor,
  onCambiar,
  className,
  etiqueta,
  id,
  pasado = false,
}: {
  valor: string;
  onCambiar: (valor: string) => void;
  className?: string;
  etiqueta?: string;
  id?: string;
  /** Fecha que ya pasó (nacimiento): `80` es 1980, no 2080. */
  pasado?: boolean;
}) {
  const leer = (t: string) => leerFecha(t, { pasado });
  const [texto, setTexto] = useState(() => (fechaValida(valor) && valor ? fechaCorta(valor) : valor));
  // Lo guardado cambió por fuera (descartar, volver a leer): se muestra eso.
  const [visto, setVisto] = useState(valor);
  if (visto !== valor) {
    setVisto(valor);
    if (leer(texto) !== valor) setTexto(fechaValida(valor) && valor ? fechaCorta(valor) : valor);
  }
  const leida = leer(texto);
  return (
    <span className="block">
      <Input
        id={id}
        value={texto}
        inputMode="numeric"
        autoComplete="off"
        aria-label={etiqueta}
        placeholder="dd/mm/aaaa"
        maxLength={10}
        onChange={(e) => {
          setTexto(e.target.value);
          const l = leer(e.target.value);
          onCambiar(l === null ? e.target.value : l);
        }}
        className={cn('tnum', className)}
      />
      {texto && leida === null ? (
        <span className="mt-1 block text-micro text-danger">No es una fecha: escríbala como 15/03/2027 o 150327</span>
      ) : leida && texto !== fechaCorta(leida) ? (
        <span className="mt-1 block text-micro text-ink-muted">Queda {fechaCorta(leida)}</span>
      ) : null}
    </span>
  );
}

/** Si un valor de fecha sirve para guardar: vacío o `AAAA-MM-DD`. */
export function fechaValida(valor: string): boolean {
  // Que además exista: «2027-02-31» tiene la forma pero no es una fecha.
  return valor === '' || (/^\d{4}-\d{2}-\d{2}$/.test(valor) && leerFecha(valor) === valor);
}

/** Una sección de la ficha: su título con ícono y los campos dentro. */
export function Seccion({ titulo, icono, lado, children }: { titulo: string; icono: ReactNode; lado?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4 shadow-sm">
      <h2 className="mb-3 flex items-center justify-between gap-3 text-base font-semibold text-ink">
        <span className="flex items-center gap-2">
          <span className="text-brand-ink">{icono}</span>
          {titulo}
        </span>
        {lado}
      </h2>
      {children}
    </section>
  );
}

/**
 * Un dato de la ficha. Leyendo, es su etiqueta y su valor; editando, un
 * campo. Lo que cambió respecto a lo guardado se resalta.
 */
export function Dato({
  etiqueta,
  valor,
  editando,
  onCambiar,
  tipo = 'text',
  mono,
  cambiado,
  ayuda,
  error,
  placeholder,
  maxLength,
  className,
  mostrar,
  falta,
  prefijo,
  id,
  pasado,
}: {
  etiqueta: string;
  valor: string;
  editando: boolean;
  onCambiar?: (valor: string) => void;
  /** `fecha`: se escribe como la oficina la digita (`150327`) y se guarda `AAAA-MM-DD`. */
  tipo?: 'text' | 'date' | 'tel' | 'number' | 'fecha';
  /** Fecha que ya pasó (nacimiento): `80` es 1980, no 2080. */
  pasado?: boolean;
  /** Vacío es un dato por llenar: se marca en dorado y cuenta en «Faltan N datos». */
  falta?: boolean;
  /** Lo que va fijo delante del valor, como `+57`. */
  prefijo?: string;
  id?: string;
  mono?: boolean;
  cambiado?: boolean;
  ayuda?: string;
  error?: string;
  placeholder?: string;
  maxLength?: number;
  className?: string;
  /** Cómo se enseña al leer, si no es el valor tal cual (una fecha, un celular). */
  mostrar?: ReactNode;
}) {
  const vacioQueFalta = Boolean(falta) && !valor.trim();
  const clase = cn(
    'h-10 text-base',
    mono && 'tnum font-mono',
    vacioQueFalta && 'border-2 border-dashed border-[var(--brand-strong)] bg-[var(--brand-tint)]',
    cambiado && 'border-ink ring-[3px] ring-accent-soft',
    error && 'border-danger-fill',
  );
  return (
    <label className={cn('block min-w-0', className)} data-falta={vacioQueFalta || undefined}>
      <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">{etiqueta}</span>
      {editando && onCambiar ? (
        tipo === 'fecha' ? (
          <EntradaDeFecha valor={valor} onCambiar={onCambiar} etiqueta={etiqueta} className={clase} pasado={pasado} />
        ) : (
          <span className="relative block">
            {prefijo ? (
              <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-base text-ink-muted">{prefijo}</span>
            ) : null}
            <Input
              id={id}
              type={tipo}
              value={valor}
              inputMode={tipo === 'tel' || tipo === 'number' ? 'numeric' : undefined}
              maxLength={maxLength}
              placeholder={vacioQueFalta ? 'Falta llenar' : placeholder}
              autoComplete="off"
              onChange={(e) => onCambiar(e.target.value)}
              className={cn(clase, prefijo && 'pl-11')}
            />
          </span>
        )
      ) : vacioQueFalta ? (
        <span className="inline-block border-b border-dashed border-[var(--brand-strong)] text-base font-medium text-brand-ink">Falta llenar</span>
      ) : (
        <span className={cn('block min-h-6 truncate text-base font-medium', valor ? 'text-ink' : 'font-normal text-ink-muted', mono && 'tnum font-mono')}>
          {valor ? (mostrar ?? valor) : '—'}
        </span>
      )}
      {error ? (
        <span className="mt-1 block text-micro text-danger">{error}</span>
      ) : ayuda && editando ? (
        <span className="mt-1 block text-micro text-ink-muted">{ayuda}</span>
      ) : null}
    </label>
  );
}

export interface DocumentoDeFicha {
  clave: string;
  nombre: string;
  fijo: boolean;
  avisa: boolean;
  bloquea: boolean;
  numero: string | null;
  venceEl: string | null;
}

/**
 * Los documentos de la ficha: nombre, número, vencimiento y estado. Editando,
 * el número y la fecha son campos; la fecha se pinta dorada o roja antes de
 * guardar, para ver de una vez cómo queda.
 */
export function TablaDeDocumentos({
  documentos,
  valores,
  originales,
  editando,
  onCambiar,
  ventana,
}: {
  documentos: DocumentoDeFicha[];
  /** Lo que hay escrito ahora, por clave. */
  valores: Record<string, { numero: string; venceEl: string }>;
  /**
   * Lo que había al pulsar «Editar» (05/12/2026): se resalta lo que cambió
   * aquí, no lo que otra persona guardó mientras tanto.
   */
  originales: Record<string, { numero: string; venceEl: string }>;
  editando: boolean;
  onCambiar: (clave: string, campo: 'numero' | 'venceEl', valor: string) => void;
  ventana: number;
}) {
  if (documentos.length === 0) {
    return <p className="text-base text-ink-muted">No se exige ninguno. Se agregan en Documentos, «Qué se exige».</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[26rem] text-left text-base">
        <thead className="text-micro uppercase tracking-[0.05em] text-ink-muted">
          <tr>
            <th className="pb-1.5 pr-2 font-medium">Documento</th>
            <th className="pb-1.5 pr-2 font-medium">Número</th>
            <th className="pb-1.5 pr-2 font-medium">Vence</th>
            <th className="pb-1.5 font-medium" />
          </tr>
        </thead>
        <tbody>
          {documentos.map((d) => {
            const v = valores[d.clave] ?? { numero: d.numero ?? '', venceEl: d.venceEl ?? '' };
            const antes = originales[d.clave];
            // Uno que se empezó a exigir mientras se editaba no tiene borrador:
            // se ve, pero se llena después de guardar.
            const editable = editando && Boolean(valores[d.clave] && antes);
            const cambioNumero = editable && v.numero !== antes!.numero;
            const cambioFecha = editable && v.venceEl !== antes!.venceEl;
            return (
              <tr key={d.clave} className="border-t border-line align-middle">
                <td className="py-2 pr-2">
                  <span className="text-ink">{d.nombre}</span>
                  {d.bloquea ? null : <span className="block text-micro text-ink-muted">avisa, no bloquea</span>}
                </td>
                <td className="py-2 pr-2">
                  {editable ? (
                    <Input
                      value={v.numero}
                      maxLength={40}
                      placeholder="opcional"
                      aria-label={`Número de ${d.nombre}`}
                      onChange={(e) => onCambiar(d.clave, 'numero', e.target.value)}
                      className={cn('tnum h-9 w-32 font-mono text-caption', cambioNumero && 'border-ink ring-[3px] ring-accent-soft')}
                    />
                  ) : (
                    <span className={cn('tnum font-mono text-caption', v.numero ? 'text-ink' : 'text-ink-muted')}>{v.numero || '—'}</span>
                  )}
                </td>
                <td className="py-2 pr-2">
                  {editable ? (
                    <EntradaDeFecha
                      valor={v.venceEl}
                      etiqueta={`Vence ${d.nombre}`}
                      onCambiar={(valor) => onCambiar(d.clave, 'venceEl', valor)}
                      className={cn('h-9 w-40 text-caption', claseDeFecha(fechaValida(v.venceEl) ? v.venceEl : '', ventana), cambioFecha && 'ring-[3px] ring-accent-soft')}
                    />
                  ) : (
                    <span className={cn('tnum', v.venceEl ? 'text-ink' : 'text-ink-muted')}>{v.venceEl ? fechaCorta(v.venceEl) : '—'}</span>
                  )}
                </td>
                <td className="py-2 text-right">
                  <PastillaDePapeles fecha={(fechaValida(v.venceEl) && v.venceEl) || null} ventana={ventana} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** La barra de abajo mientras se edita: qué cambió, descartar y guardar. */
export function BarraDeCambios({
  cambios,
  error,
  guardando,
  onDescartar,
  onGuardar,
  extra,
  listo = true,
}: {
  /** Los nombres de lo que cambió: «Celular», «Vence el SOAT». */
  cambios: string[];
  error?: string | null;
  guardando: boolean;
  onDescartar: () => void;
  onGuardar: () => void;
  /**
   * Algo más antes de los botones, como la casilla del código de la
   * aplicación en Roles (03/12/2026).
   */
  extra?: ReactNode;
  /** Falta algo para poder guardar (p. ej. el código): el botón se apaga. */
  listo?: boolean;
}) {
  const sePuedeGuardar = cambios.length > 0 && !guardando && listo;
  return (
    <footer className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-2 bg-ink px-5 py-3 text-on-ink">
      <p className="min-w-0 flex-1 text-base">
        {error ? (
          <span className="font-semibold">{error}</span>
        ) : cambios.length === 0 ? (
          <span className="text-on-ink-muted">Sin cambios por guardar. Lo que modifique se resalta.</span>
        ) : (
          <>
            <span className="font-semibold text-brand">
              {cambios.length} {cambios.length === 1 ? 'cambio' : 'cambios'} sin guardar
            </span>
            <span className="text-on-ink-muted"> · {cambios.slice(0, 4).join(' · ')}{cambios.length > 4 ? ' · …' : ''}</span>
          </>
        )}
      </p>
      {extra}
      <button
        type="button"
        onClick={onDescartar}
        disabled={guardando}
        className="rounded-md border border-on-ink-muted px-4 py-2 text-base font-medium hover:bg-on-ink/10"
      >
        {cambios.length === 0 ? 'Cerrar edición' : 'Descartar'}
      </button>
      <button
        type="button"
        onClick={onGuardar}
        disabled={!sePuedeGuardar}
        className={cn(
          'rounded-md px-5 py-2 text-base font-bold',
          sePuedeGuardar ? 'bg-brand text-on-brand' : 'cursor-not-allowed bg-on-ink/15 text-on-ink-muted',
        )}
      >
        {guardando ? 'Guardando…' : 'Guardar cambios'}
      </button>
    </footer>
  );
}

export interface ExcepcionVigente {
  id: string;
  motivo: string;
  hasta: string;
  autorizo: string;
}

const DURACIONES = [
  { clave: 'hoy', texto: 'Hoy', dias: 0 },
  { clave: '3', texto: '3 días', dias: 3 },
  { clave: '7', texto: '7 días', dias: 7 },
] as const;

/** El final del día de hoy más `dias`, en hora de Sogamoso (UTC−5, sin horario de verano). */
function finDelDia(dias: number): Date {
  const ahoraEnBogota = new Date(Date.now() - 5 * 3_600_000);
  const fin = Date.UTC(ahoraEnBogota.getUTCFullYear(), ahoraEnBogota.getUTCMonth(), ahoraEnBogota.getUTCDate() + dias, 23, 59, 0);
  return new Date(fin + 5 * 3_600_000);
}

/**
 * Habilitar por excepción: para el caso especial —ya renovó y trae el papel
 * el lunes—. Pide hasta cuándo y por qué, y se vence sola.
 */
export function Excepcion({
  entidad,
  id,
  vigente,
  puede,
  onCambio,
}: {
  entidad: 'conductor' | 'vehiculo';
  id: string;
  vigente: ExcepcionVigente | null;
  /** Si quien mira tiene «Habilitar por excepción». */
  puede: boolean;
  onCambio: () => void;
}) {
  const toast = useToast();
  const [abierta, setAbierta] = useState(false);
  // La excepción también la muestran Documentos y la otra sección (05/12/2026).
  const refrescarTodo = useRefrescarDocumentos();
  const [duracion, setDuracion] = useState<(typeof DURACIONES)[number]['clave']>('3');
  const [motivo, setMotivo] = useState('');
  const hasta = finDelDia(DURACIONES.find((d) => d.clave === duracion)!.dias);

  const crear = useMutation({
    mutationFn: () =>
      api.post('/v1/admin/documentos/excepciones', {
        ...(entidad === 'conductor' ? { driverId: id } : { vehicleId: id }),
        motivo: motivo.trim(),
        hasta: hasta.toISOString(),
      }),
    onSuccess: () => {
      toast.push({ tone: 'positive', title: 'Habilitado por excepción', description: `Hasta el ${formatDateTime(hasta)}` });
      setAbierta(false);
      setMotivo('');
      onCambio();
      void refrescarTodo();
    },
  });
  const retirar = useMutation({
    mutationFn: () => api.del(`/v1/admin/documentos/excepciones/${vigente!.id}`),
    onSuccess: () => {
      toast.push({ tone: 'warning', title: 'Excepción retirada' });
      onCambio();
      void refrescarTodo();
    },
  });
  const fallo = (crear.error ?? retirar.error) as unknown;

  if (vigente) {
    return (
      <div className="rounded-md border-2 border-ink p-3">
        <p className="flex items-center gap-2 text-base font-semibold text-ink">
          <ShieldCheck className="size-4 shrink-0" />
          Habilitado por excepción hasta el {formatDateTime(vigente.hasta)}
        </p>
        <p className="mt-1 text-base text-ink-secondary">«{vigente.motivo}»</p>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-micro text-ink-muted">Autorizó {vigente.autorizo}. Al cumplirse, deja de valer sola.</p>
          {puede ? (
            <Button size="sm" loading={retirar.isPending} onClick={() => retirar.mutate()}>
              Retirar ahora
            </Button>
          ) : null}
        </div>
        {fallo ? <Banner tone="critical" className="mt-2">{fallo instanceof ApiError ? fallo.message : 'No se pudo.'}</Banner> : null}
      </div>
    );
  }

  if (!abierta) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 text-base text-ink-secondary">
          Excepción: ninguna vigente.
          <span className="block text-micro text-ink-muted">
            Para un caso especial: lo deja trabajar con un documento vencido, por unos días.
          </span>
        </p>
        {puede ? (
          <Button size="sm" onClick={() => setAbierta(true)}>
            Habilitar por excepción
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-md border-2 border-ink p-3">
      <p className="text-base font-semibold text-ink">Habilitar por excepción</p>
      <div>
        <p className="mb-1 text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">¿Hasta cuándo?</p>
        <div className="flex gap-2">
          {DURACIONES.map((d) => (
            <button
              key={d.clave}
              type="button"
              aria-pressed={duracion === d.clave}
              onClick={() => setDuracion(d.clave)}
              className={cn(
                'h-9 flex-1 rounded-md border-2 text-base font-medium',
                duracion === d.clave ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-ink-secondary hover:border-line-strong',
              )}
            >
              {d.texto}
            </button>
          ))}
        </div>
        <p className="mt-1 text-micro text-ink-muted">Vuelve a quedar bloqueado solo el {formatDateTime(hasta)}.</p>
      </div>
      <label className="block">
        <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">Motivo (obligatorio)</span>
        <Input
          autoFocus
          value={motivo}
          maxLength={300}
          onChange={(e) => setMotivo(e.target.value)}
          placeholder="Renovó la licencia, entrega el documento el lunes"
        />
      </label>
      {fallo ? <Banner tone="critical">{fallo instanceof ApiError ? fallo.message : 'No se pudo.'}</Banner> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={() => setAbierta(false)}>Cancelar</Button>
        <Button variant="primary" disabled={motivo.trim().length < 5} loading={crear.isPending} onClick={() => crear.mutate()}>
          Habilitar
        </Button>
      </div>
    </div>
  );
}
