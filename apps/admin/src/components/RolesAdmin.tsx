import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  AREAS_DE_PERMISO,
  PERMISOS,
  ROL_ADMINISTRADOR,
  completarPermisos,
  type Permiso,
} from '@tax/shared';
import { Banner, Button, Card, Field, Input, Sheet, Skeleton, Switch, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { useSesion } from '../api/queries';
import { BarraDeCambios } from './FichaPiezas';
import { Interruptor } from './Interruptor';
import { resumenDePermisos } from './Permisos';

/**
 * Roles y permisos (RBAC, §8.1). Con «Gestionar roles».
 *
 * La tabla dice de un vistazo qué puede cambiar cada rol; cada columna se
 * edita aparte. Ver la operación —tablero, carreras, flota, mapa— es de
 * todos: los permisos son lo que se puede cambiar, y Reportes y Sistema.
 *
 * Las reglas las hace cumplir la API; aquí solo se explican y se evita
 * enseñar lo que va a fallar: nadie da permisos que no tiene, el
 * administrador no se edita y nadie edita su propio rol.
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

  const guardar = async () => {
    setGuardando(true);
    setError(null);
    try {
      for (const rol of lista) {
        const nuevos = borrador[rol.key];
        if (nuevos) await api.patch(`/v1/admin/roles/${rol.key}`, { permissions: nuevos });
      }
      setBorrador({});
      toast.push({
        tone: 'positive',
        title: 'Permisos guardados',
        description: 'Quien tenga esos roles ve el cambio desde su siguiente acción, sin volver a entrar.',
      });
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Inténtelo de nuevo.');
    } finally {
      await Promise.all([qc.invalidateQueries({ queryKey: ['roles'] }), qc.invalidateQueries({ queryKey: ['usuarios'] })]);
      setGuardando(false);
    }
  };

  return (
    <>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-base text-ink-secondary">
            Qué puede cambiar cada rol. Ver la operación —tablero, carreras, flota y mapa— es de todos. Mueva los
            interruptores y guarde al final.
          </p>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setEditor({ tipo: 'nuevo' })}>
            Nuevo rol
          </Button>
        </div>

        <Card flush className="overflow-hidden">
          {roles.isLoading ? (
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
            onDescartar={() => {
              setBorrador({});
              setError(null);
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
            : 'Elige solo lo que ese puesto necesita cambiar.'
        }
        width="lg"
      >
        {editor ? (
          <EditorDeRol
            key={editor.tipo === 'editar' ? editor.rol.key : 'nuevo'}
            rol={editor.tipo === 'editar' ? editor.rol : undefined}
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
              {'requiere' in permiso ? ' Incluye ver reportes.' : ''}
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
function EditorDeRol({ rol, onListo }: { rol?: Rol; onListo: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mios = useSesion().data?.user.permissions ?? [];

  const [nombre, setNombre] = useState(rol?.name ?? '');
  const [descripcion, setDescripcion] = useState(rol?.description ?? '');
  const [permisos, setPermisos] = useState<Permiso[]>(rol?.permissions ?? []);
  const [error, setError] = useState<string>();
  const [confirmarBorrado, setConfirmarBorrado] = useState(false);

  useEffect(() => {
    if (!confirmarBorrado) return;
    const t = window.setTimeout(() => setConfirmarBorrado(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmarBorrado]);

  const nombreValido = nombre.trim().length >= 3;
  const puedeGuardar = nombreValido;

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
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar. Inténtalo de nuevo.');
    },
  });

  const borrar = useMutation({
    mutationFn: () => api.del(`/v1/admin/roles/${rol!.key}`),
    onSuccess: async () => {
      toast.push({ tone: 'positive', title: `Rol ${rol!.name} borrado` });
      await qc.invalidateQueries({ queryKey: ['roles'] });
      onListo();
    },
    onError: (causa: unknown) =>
      setError(causa instanceof ApiError ? causa.message : 'No se pudo borrar. Inténtalo de nuevo.'),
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
                    {'requiere' in permiso ? ' Incluye ver reportes.' : ''}
                  </p>
                  {!loTengo ? (
                    <p className="mt-0.5 flex items-center gap-1 pl-[46px] text-micro text-ink-muted">
                      <Lock className="size-3" /> Tu rol no lo tiene: no lo puedes dar.
                    </p>
                  ) : null}
                </div>
              );
            })}
          </fieldset>
        ))}
      </div>

      {error ? <Banner tone="critical">{error}</Banner> : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="lg"
          className="flex-1"
          disabled={!puedeGuardar}
          loading={guardar.isPending}
          onClick={() => guardar.mutate()}
        >
          {rol ? 'Guardar cambios' : 'Crear rol'}
        </Button>
        {rol?.borrable ? (
          <Button
            size="lg"
            variant={confirmarBorrado ? 'danger' : 'ghost'}
            icon={<Trash2 className="size-4" />}
            loading={borrar.isPending}
            onClick={() => (confirmarBorrado ? borrar.mutate() : setConfirmarBorrado(true))}
          >
            {confirmarBorrado ? '¿Borrar el rol?' : 'Borrar'}
          </Button>
        ) : null}
      </div>
      {rol && !rol.system && !rol.borrable ? (
        <p className="text-micro text-ink-muted">
          Para borrarlo, primero cámbiale el rol a quien lo tenga, incluidas las cuentas desactivadas.
        </p>
      ) : null}
    </div>
  );
}
