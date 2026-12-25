import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  AREAS_DE_PERMISO,
  PERMISOS,
  ROL_ADMINISTRADOR,
  completarPermisos,
  type Permiso,
} from '@tax/shared';
import { Banner, Button, Card, EmptyState, Field, Input, Sheet, Skeleton, Switch, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { useSesion } from '../api/queries';
import { BarraDeCambios } from './FichaPiezas';
import { Interruptor } from './Interruptor';
import { CodigoDeConfirmacion, resumenDePermisos } from './Permisos';

/**
 * Roles y permisos (RBAC, §8.1). Con «Gestionar roles».
 *
 * La tabla dice de un vistazo qué puede cambiar cada rol; cada columna se
 * edita aparte. Ver la operación —tablero, carreras, flota, mapa— es de
 * todos: los permisos son lo que se puede cambiar, y Reportes y Sistema.
 *
 * Las reglas las hace cumplir la API; aquí solo se explican y se evita
 * enseñar lo que va a fallar: nadie da permisos que no tiene, el
 * administrador no se edita, nadie edita su propio rol, y cambiar permisos
 * pide el código del teléfono.
 */

interface Rol {
  key: string;
  name: string;
  description: string | null;
  permissions: Permiso[];
  system: boolean;
  /** Activos con este rol. */
  usuarios: number;
  editable: boolean;
  motivoNoEditable: string | null;
  borrable: boolean;
}

type Editor = { tipo: 'nuevo' } | { tipo: 'editar'; rol: Rol };

/** Encender uno enciende lo que necesita; apagar uno apaga lo que dependía de él. */
function alternarPermiso(actuales: Permiso[], clave: Permiso, encender: boolean): Permiso[] {
  if (encender) return completarPermisos([...actuales, clave]);
  const sinEste = actuales.filter((p) => p !== clave);
  return sinEste.filter((p) => {
    const def = PERMISOS.find((d) => d.clave === p);
    return !(def && 'requiere' in def && def.requiere === clave);
  });
}

/** «Incluye ver Flota.»: el permiso que se enciende con este (03/12/2026). */
function incluye(permiso: (typeof PERMISOS)[number]): string {
  if (!('requiere' in permiso)) return '';
  const otro = PERMISOS.find((p) => p.clave === permiso.requiere);
  return otro ? ` Incluye «${otro.nombre}».` : '';
}

const iguales = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

export function RolesAdmin() {
  const qc = useQueryClient();
  const toast = useToast();
  const mios = useSesion().data?.user.permissions ?? [];
  const [editor, setEditor] = useState<Editor | null>(null);
  // Lo que se ha movido en la tabla y todavía no se ha guardado, por rol.
  const [borrador, setBorrador] = useState<Record<string, Permiso[]>>({});
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // El código de la aplicación de autenticación, uno para todo lo movido.
  const [codigo, setCodigo] = useState('');

  const roles = useQuery({
    queryKey: ['roles'],
    queryFn: () => api.get<Rol[]>('/v1/admin/roles'),
  });
  const lista = useMemo(() => roles.data ?? [], [roles.data]);

  const permisosDe = (rol: Rol) => borrador[rol.key] ?? rol.permissions;
  const tocar = (rol: Rol, clave: Permiso) => {
    setError(null);
    setBorrador((b) => {
      const actuales = b[rol.key] ?? rol.permissions;
      const siguientes = alternarPermiso(actuales, clave, !actuales.includes(clave));
      const { [rol.key]: _, ...resto } = b;
      // Si volvió a quedar como estaba, deja de ser un cambio.
      return iguales(siguientes, rol.permissions) ? resto : { ...resto, [rol.key]: siguientes };
    });
  };

  /** «Operador: + Cancelar carreras», uno por interruptor movido. */
  const cambios = lista.flatMap((rol) => {
    const nuevos = borrador[rol.key];
    if (!nuevos) return [];
    return PERMISOS.filter((p) => nuevos.includes(p.clave) !== rol.permissions.includes(p.clave)).map(
      (p) => `${rol.name}: ${nuevos.includes(p.clave) ? '+' : '−'} ${p.nombre}`,
    );
  });

  /*
   * Una sola petición con un solo código (03/12/2026). Antes se mandaba un
   * PATCH por rol sin código y la API, que exige el de la aplicación para
   * cambiar permisos, los rechazaba todos: guardar desde la tabla fallaba
   * siempre. `PATCH /v1/admin/roles` guarda todos los roles cambiados en una
   * transacción: o se guardan todos o ninguno.
   */
  /*
   * Con una referencia y no solo con el estado (03/12/2026): dos Enter
   * seguidos en el código llegan antes de que React vuelva a pintar, y
   * mandaban dos PATCH; el segundo, con el código ya gastado, fallaba y
   * mostraba un error aunque los permisos sí se hubieran guardado.
   */
  const enviando = useRef(false);

  const guardar = async () => {
    if (enviando.current || guardando || codigo.length !== 6) return;
    const porGuardar = lista.flatMap((rol) => {
      const nuevos = borrador[rol.key];
      return nuevos ? [{ key: rol.key, permissions: nuevos }] : [];
    });
    if (porGuardar.length === 0) return;
    enviando.current = true;
    setGuardando(true);
    setError(null);
    try {
      await api.patch('/v1/admin/roles', { codigo, cambios: porGuardar });
      setBorrador({});
      setCodigo('');
      toast.push({
        tone: 'positive',
        title: 'Permisos guardados',
        description: 'Quien tenga esos roles ve el cambio desde su siguiente acción, sin volver a entrar.',
      });
    } catch (causa) {
      // El código ya se gastó o era malo: hay que escribir el siguiente.
      setCodigo('');
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Inténtelo de nuevo.');
    } finally {
      await Promise.all([qc.invalidateQueries({ queryKey: ['roles'] }), qc.invalidateQueries({ queryKey: ['usuarios'] })]);
      enviando.current = false;
      setGuardando(false);
    }
  };

  return (
    <>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-base text-ink-secondary">
            Qué puede ver y cambiar cada rol: cada persona solo ve las secciones que su rol tiene. Operación y
            Carreras son de todos. Mueva los interruptores y guarde al final.
          </p>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEditor({ tipo: 'nuevo' })}>
            Nuevo rol
          </Button>
        </div>

        <Card flush className="overflow-hidden">
          {roles.isError && !roles.data ? (
            <EmptyState
              title="No se pudieron cargar los roles"
              description={roles.error instanceof ApiError ? roles.error.message : 'Revise la conexión.'}
              action={
                <Button loading={roles.isFetching} onClick={() => void roles.refetch()}>
                  Reintentar
                </Button>
              }
            />
          ) : roles.isLoading ? (
            <Skeleton className="m-4 h-96" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-separate border-spacing-0 text-left">
                <thead>
                  <tr>
                    <th className="w-[40%] border-b border-line bg-surface-sunk px-4 py-3 align-bottom text-micro font-medium uppercase tracking-[0.06em] text-ink-muted sm:sticky sm:left-0 sm:z-10">
                      Permiso
                    </th>
                    {lista.map((rol) => (
                      <th key={rol.key} className="border-b border-line bg-surface-sunk px-2 py-3 text-center align-bottom">
                        <CabeceraDeRol rol={rol} modificado={Boolean(borrador[rol.key])} onEditar={() => setEditor({ tipo: 'editar', rol })} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {AREAS_DE_PERMISO.map((area) => (
                    <AreaDeTabla key={area} area={area} roles={lista} mios={mios} permisosDe={permisosDe} onTocar={tocar} ocupado={guardando} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <ul className="grid gap-x-6 gap-y-1.5 rounded-md border border-line bg-surface p-3 text-caption text-ink-secondary sm:grid-cols-3">
          <li className="flex items-start gap-1.5">
            <Lock className="mt-0.5 size-3 shrink-0" /> El administrador tiene todos y no se edita.
          </li>
          <li className="flex items-start gap-1.5">
            <Lock className="mt-0.5 size-3 shrink-0" /> Nadie edita su propio rol: lo cambia otra persona.
          </li>
          <li className="flex items-start gap-1.5">
            <Lock className="mt-0.5 size-3 shrink-0" /> Nadie da un permiso que su rol no tiene.
          </li>
        </ul>
      </div>

      {cambios.length > 0 || error ? (
        <div className="sticky bottom-0 z-20 -mx-5 mt-4 shadow-[0_-6px_16px_rgba(0,0,0,0.12)]">
          <BarraDeCambios
            cambios={cambios}
            error={error}
            guardando={guardando}
            listo={codigo.length === 6}
            extra={
              cambios.length > 0 ? (
                <label className="flex items-center gap-2 text-caption text-on-ink-muted">
                  Código de su aplicación
                  <Input
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="000000"
                    maxLength={6}
                    aria-label="Código de su aplicación de autenticación"
                    title="Cambiar permisos se confirma con su teléfono, aunque ya tenga la sesión abierta."
                    disabled={guardando}
                    value={codigo}
                    onChange={(e) => {
                      setCodigo(e.target.value.replace(/\D/g, '').slice(0, 6));
                      setError(null);
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && void guardar()}
                    className="w-32 font-mono text-base tracking-[0.3em]"
                  />
                </label>
              ) : null
            }
            onDescartar={() => {
              setBorrador({});
              setError(null);
              setCodigo('');
            }}
            onGuardar={() => void guardar()}
          />
        </div>
      ) : null}

      <Sheet
        open={editor !== null}
        onClose={() => setEditor(null)}
        title={editor?.tipo === 'editar' ? `Rol ${editor.rol.name}` : 'Nuevo rol'}
        subtitle={
          editor?.tipo === 'editar'
            ? editor.rol.usuarios === 0
              ? 'Nadie activo lo tiene'
              : editor.rol.usuarios === 1
                ? '1 persona activa lo tiene'
                : `${editor.rol.usuarios} personas activas lo tienen`
            : 'Elija solo lo que ese puesto necesita cambiar.'
        }
        width="lg"
      >
        {editor ? (
          <EditorDeRol
            key={editor.tipo === 'editar' ? editor.rol.key : 'nuevo'}
            rol={editor.tipo === 'editar' ? editor.rol : undefined}
            // Los interruptores ya movidos en la tabla se ven también aquí: antes,
            // cambiarle el nombre al rol los perdía callado (15/12/2026).
            movidos={editor.tipo === 'editar' ? borrador[editor.rol.key] : undefined}
            onListo={() => {
              // Lo que se guarde en la ventana manda sobre lo movido en la tabla.
              if (editor.tipo === 'editar') setBorrador(({ [editor.rol.key]: _, ...resto }) => resto);
              setEditor(null);
            }}
          />
        ) : null}
      </Sheet>
    </>
  );
}

function CabeceraDeRol({ rol, modificado, onEditar }: { rol: Rol; modificado: boolean; onEditar: () => void }) {
  return (
    <div className="flex flex-col items-center gap-0.5">
      <span className="text-base font-semibold text-ink">{rol.name}</span>
      <span className="text-micro font-normal text-ink-muted">
        {rol.usuarios === 0 ? 'Nadie' : rol.usuarios === 1 ? '1 persona' : `${rol.usuarios} personas`}
      </span>
      {rol.editable ? (
        <button
          type="button"
          onClick={onEditar}
          title="Cambiar el nombre, la descripción o borrar el rol"
          className="mt-1 flex items-center gap-1 rounded px-1.5 py-0.5 text-micro font-medium text-ink-muted hover:bg-surface hover:text-ink"
        >
          <Pencil className="size-3" />
          {modificado ? 'Con cambios' : 'Nombre'}
        </button>
      ) : (
        <span className="mt-1 flex items-center gap-1 px-1.5 py-0.5 text-micro font-normal text-ink-muted" title={rol.motivoNoEditable ?? undefined}>
          <Lock className="size-3" />
          {rol.key === ROL_ADMINISTRADOR ? 'Fijo' : 'No editable'}
        </span>
      )}
    </div>
  );
}

function AreaDeTabla({
  area,
  roles,
  mios,
  permisosDe,
  onTocar,
  ocupado,
}: {
  area: string;
  roles: Rol[];
  mios: readonly string[];
  permisosDe: (rol: Rol) => Permiso[];
  onTocar: (rol: Rol, clave: Permiso) => void;
  ocupado: boolean;
}) {
  const permisos = PERMISOS.filter((p) => p.area === area);
  return (
    <>
      <tr>
        <th colSpan={roles.length + 1} className="bg-surface px-4 pb-1.5 pt-5 text-micro font-bold uppercase tracking-[0.08em] text-ink sm:sticky sm:left-0">
          {area}
        </th>
      </tr>
      {permisos.map((permiso) => (
        <tr key={permiso.clave} className="group">
          <td className="border-b border-line bg-surface px-4 py-2.5 group-hover:bg-surface-sunk sm:sticky sm:left-0 sm:z-10">
            <p className="text-base font-medium text-ink">{permiso.nombre}</p>
            <p className="text-micro text-ink-muted">
              {permiso.descripcion}
              {incluye(permiso)}
            </p>
          </td>
          {roles.map((rol) => {
            const tiene = permisosDe(rol).includes(permiso.clave);
            const cambiado = tiene !== rol.permissions.includes(permiso.clave);
            const loTengo = mios.includes(permiso.clave);
            const motivo = !rol.editable
              ? (rol.motivoNoEditable ?? 'Este rol no se puede editar')
              : !loTengo
                ? 'Su rol no tiene este permiso: no lo puede dar ni quitar'
                : undefined;
            return (
              <td key={rol.key} className={cn('border-b border-line px-2 py-2.5 text-center group-hover:bg-surface-sunk', cambiado && 'bg-[var(--brand-tint)] group-hover:bg-[var(--brand-tint)]')}>
                <Interruptor
                  checked={tiene}
                  cambiado={cambiado}
                  disabled={Boolean(motivo) || ocupado}
                  title={motivo}
                  onChange={() => onTocar(rol, permiso.clave)}
                  aria-label={`${permiso.nombre} para ${rol.name}`}
                />
              </td>
            );
          })}
        </tr>
      ))}
    </>
  );
}

/** Crear un rol o editar uno. Sin `rol`, es nuevo. */
function EditorDeRol({ rol, movidos, onListo }: { rol?: Rol; movidos?: Permiso[]; onListo: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mios = useSesion().data?.user.permissions ?? [];

  const [nombre, setNombre] = useState(rol?.name ?? '');
  const [descripcion, setDescripcion] = useState(rol?.description ?? '');
  const [permisos, setPermisos] = useState<Permiso[]>(movidos ?? rol?.permissions ?? []);
  const [codigo, setCodigo] = useState('');
  const [error, setError] = useState<string>();
  const [confirmarBorrado, setConfirmarBorrado] = useState(false);
  const pidioBorrar = useRef(0);

  useEffect(() => {
    if (!confirmarBorrado) return;
    const t = window.setTimeout(() => setConfirmarBorrado(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmarBorrado]);

  const cambianPermisos = !rol || [...permisos].sort().join() !== [...rol.permissions].sort().join();
  const nombreValido = nombre.trim().length >= 3;
  const puedeGuardar = nombreValido && (!cambianPermisos || codigo.length === 6);

  /** Exportar sin poder abrir Reportes sería un botón inalcanzable. */
  const alternar = (clave: Permiso, encender: boolean) => {
    setPermisos((actuales) => {
      if (encender) return completarPermisos([...actuales, clave]);
      const sinEste = actuales.filter((p) => p !== clave);
      // Quitar uno que otro necesita quita también al otro.
      return sinEste.filter((p) => {
        const def = PERMISOS.find((d) => d.clave === p);
        return !(def && 'requiere' in def && def.requiere === clave);
      });
    });
  };

  const guardar = useMutation({
    mutationFn: () => {
      const cuerpo = {
        name: nombre.trim(),
        description: descripcion.trim(),
        permissions: permisos,
        ...(cambianPermisos ? { codigo } : {}),
      };
      return rol ? api.patch(`/v1/admin/roles/${rol.key}`, cuerpo) : api.post('/v1/admin/roles', cuerpo);
    },
    onSuccess: async () => {
      toast.push({
        tone: 'positive',
        title: rol ? 'Rol guardado' : 'Rol creado',
        description: rol
          ? 'Quien lo tenga ve el cambio desde su siguiente acción, sin volver a entrar.'
          : 'Ya se puede dar desde Usuarios.',
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['roles'] }),
        qc.invalidateQueries({ queryKey: ['usuarios'] }),
      ]);
      onListo();
    },
    onError: (causa: unknown) => {
      setCodigo('');
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Intente de nuevo.');
    },
  });

  /*
   * Con el código del teléfono: un doble Enter no guarda dos veces
   * (03/12/2026). El segundo envío llevaba el código gastado y sumaba un
   * fallo hacia el cierre de sesión. La referencia, porque dos Enter
   * seguidos llegan antes de que `isPending` se pinte.
   */
  const enviando = useRef(false);
  const enviar = () => {
    if (!puedeGuardar || guardar.isPending || enviando.current) return;
    enviando.current = true;
    guardar.mutate(undefined, { onSettled: () => { enviando.current = false; } });
  };

  const borrar = useMutation({
    mutationFn: () => api.del(`/v1/admin/roles/${rol!.key}`),
    onSuccess: async () => {
      toast.push({ tone: 'positive', title: `Rol ${rol!.name} borrado` });
      await qc.invalidateQueries({ queryKey: ['roles'] });
      onListo();
    },
    onError: (causa: unknown) =>
      setError(causa instanceof ApiError ? causa.message : 'No se pudo borrar. Intente de nuevo.'),
  });

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Nombre"
          htmlFor="rol-nombre"
          required
          hint={rol?.system ? 'Los roles de base no se renombran.' : undefined}
        >
          <Input
            id="rol-nombre"
            autoComplete="off"
            placeholder="Supervisor nocturno"
            maxLength={40}
            disabled={rol?.system}
            value={nombre}
            onChange={(e) => setNombre(e.target.value)}
          />
        </Field>
        <Field label="Para qué es" htmlFor="rol-descripcion">
          <Input
            id="rol-descripcion"
            autoComplete="off"
            placeholder="Turno de la noche: despacha y suspende."
            maxLength={200}
            value={descripcion}
            onChange={(e) => setDescripcion(e.target.value)}
          />
        </Field>
      </div>

      <div className="space-y-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-base font-semibold text-ink">Permisos</p>
          <p className="text-caption text-ink-muted">{resumenDePermisos({ key: rol?.key ?? '', permissions: permisos })}</p>
        </div>

        {AREAS_DE_PERMISO.map((area) => (
          <fieldset key={area} className="space-y-1">
            <legend className="mb-1 text-micro font-semibold uppercase tracking-[0.06em] text-ink-muted">{area}</legend>
            {PERMISOS.filter((p) => p.area === area).map((permiso) => {
              const loTengo = mios.includes(permiso.clave);
              const encendido = permisos.includes(permiso.clave);
              return (
                <div
                  key={permiso.clave}
                  className={cn('rounded-md border border-line px-3 py-2.5', encendido && 'bg-surface-sunk')}
                >
                  <Switch
                    checked={encendido}
                    disabled={!loTengo}
                    onChange={(v) => alternar(permiso.clave, v)}
                    label={permiso.nombre}
                  />
                  {/* Alineado con el texto del interruptor: riel de 36 px más 10 de separación. */}
                  <p className="mt-0.5 pl-[46px] text-micro text-ink-muted">
                    {permiso.descripcion}
                    {incluye(permiso)}
                  </p>
                  {!loTengo ? (
                    <p className="mt-0.5 flex items-center gap-1 pl-[46px] text-micro text-ink-muted">
                      <Lock className="size-3" /> Su rol no lo tiene: no lo puede dar.
                    </p>
                  ) : null}
                </div>
              );
            })}
          </fieldset>
        ))}
      </div>

      {cambianPermisos ? (
        <CodigoDeConfirmacion
          value={codigo}
          onChange={(c) => {
            setCodigo(c);
            setError(undefined);
          }}
          onEnter={enviar}
        />
      ) : null}

      {error ? <Banner tone="critical">{error}</Banner> : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="lg"
          className="flex-1"
          disabled={!puedeGuardar}
          loading={guardar.isPending}
          onClick={enviar}
        >
          {rol ? 'Guardar cambios' : 'Crear rol'}
        </Button>
        {rol?.borrable ? (
          <Button
            size="lg"
            variant={confirmarBorrado ? 'danger' : 'ghost'}
            icon={<Trash2 className="size-4" />}
            loading={borrar.isPending}
            onClick={() => {
              if (!confirmarBorrado) {
                pidioBorrar.current = Date.now();
                setConfirmarBorrado(true);
                // Un doble clic no es una confirmación (24/12/2026).
              } else if (Date.now() - pidioBorrar.current > 600) borrar.mutate();
            }}
          >
            {confirmarBorrado ? '¿Borrar el rol?' : 'Borrar'}
          </Button>
        ) : null}
      </div>
      {rol && !rol.system && !rol.borrable ? (
        <p className="text-micro text-ink-muted">
          Para borrarlo, primero cámbiele el rol a quien lo tenga, incluidas las cuentas desactivadas.
        </p>
      ) : null}
    </div>
  );
}
