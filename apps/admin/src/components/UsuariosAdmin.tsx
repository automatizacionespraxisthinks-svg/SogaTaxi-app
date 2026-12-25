import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import { Check, ChevronDown, Clock, Copy, KeyRound, Lock, MessageSquareText, Shield, ShieldCheck, ShieldOff, UserMinus, UserPlus, UserRoundCheck } from 'lucide-react';
import {
  LOGIN_HINT,
  ROL_ADMINISTRADOR,
  ROL_OPERADOR,
  TEMP_PASSWORD_HOURS,
  formatDateTime,
  formatRelative,
  isValidLogin,
  normalizeLogin,
} from '@tax/shared';
import { Banner, Button, Card, EmptyState, Field, Input, Sheet, Skeleton, cn, transition, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { useSesion } from '../api/queries';
import { CodigoDeConfirmacion, SelectorDeRol, type RolAsignable } from './Permisos';

/**
 * Usuarios de la oficina (§8.1). Con «Gestionar usuarios».
 *
 * Desde aquí se da de alta a la gente con un rol —hasta el cupo que fija la
 * API—, se le cambia el rol, se la desactiva cuando deja la oficina y se le
 * genera una contraseña nueva si la olvida. Toda contraseña que sale de aquí
 * es temporal: quien la genera la ve, así que caduca y al entrar hay que
 * cambiarla.
 *
 * Solo se gestiona a quien no tiene más permisos que uno, y dar un rol
 * distinto del de operador pide el código del teléfono. Lo que NO se hace
 * aquí es reiniciar el segundo factor de nadie: junto con la contraseña,
 * permitiría entrar en la cuenta de otro. Eso sigue en el terminal.
 */

interface Usuario {
  id: string;
  email: string;
  name: string;
  role: string;
  roleName: string;
  active: boolean;
  totpEnabled: boolean;
  lastLoginAt: string | null;
  locked: boolean;
  /** Tiene el panel abierto en este momento. */
  enLinea: boolean;
  temporaryPassword: { expiresAt: string; expired: boolean } | null;
  /** Si quien mira puede cambiarle el rol, desactivarlo o reiniciarle la clave. */
  gestionable: boolean;
}

interface ListaUsuarios {
  users: Usuario[];
  roles: RolAsignable[];
  /** Usuarios activos que no son administradores, y cuántos caben. */
  cupo: { active: number; max: number };
}

/** Lo que se le entrega a la persona: una sola vez. */
interface ClaveEntregable {
  nombre: string;
  login: string;
  password: string;
  expiresAt: string;
  nueva: boolean;
}

/**
 * El mensaje listo para mandar por WhatsApp. Lleva la dirección del panel
 * porque el operador nuevo no tiene por qué saberla, y los dos pasos que le
 * esperan para que no se asuste cuando le pidan cambiar la contraseña.
 */
function mensajeParaEnviar(clave: ClaveEntregable): string {
  const primerNombre = clave.nombre.split(' ')[0] ?? clave.nombre;
  return [
    clave.nueva
      ? `Hola ${primerNombre}, ya tiene cuenta en el panel de SOGATAXI.`
      : `Hola ${primerNombre}, esta es su nueva contraseña del panel de SOGATAXI.`,
    '',
    `Entre en: ${window.location.origin}`,
    `Usuario: ${clave.login}`,
    `Contraseña temporal: ${clave.password}`,
    '',
    `Caduca el ${formatDateTime(clave.expiresAt)}. Al entrar se le pedirá elegir una contraseña propia` +
      (clave.nueva
        ? ' y después activar el segundo factor con una aplicación como Google Authenticator en su teléfono.'
        : '.'),
  ].join('\n');
}

function ClaveUnaVez({ clave, onCerrar }: { clave: ClaveEntregable; onCerrar: () => void }) {
  const [copiado, setCopiado] = useState<'clave' | 'mensaje' | null>(null);

  const copiar = async (que: 'clave' | 'mensaje') => {
    try {
      await navigator.clipboard.writeText(que === 'clave' ? clave.password : mensajeParaEnviar(clave));
      setCopiado(que);
      setTimeout(() => setCopiado(null), 2000);
    } catch {
      // Sin permiso de portapapeles queda leerla de la pantalla.
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transition.enter}
      className="space-y-4"
    >
      <Banner tone="warning">
        Esta contraseña no se vuelve a mostrar. Entréguesela a {clave.nombre} por un canal privado.
      </Banner>

      <dl className="space-y-3 rounded-lg border border-line bg-surface-sunk p-5">
        <div>
          <dt className="text-caption text-ink-muted">Usuario</dt>
          <dd className="mt-0.5 select-all break-all font-mono text-base font-medium text-ink">
            {clave.login}
          </dd>
        </div>
        <div>
          <dt className="text-caption text-ink-muted">Contraseña temporal</dt>
          <dd className="mt-0.5 select-all break-all font-mono text-title font-semibold text-ink">
            {clave.password}
          </dd>
        </div>
        <div className="flex items-center gap-1.5 text-caption text-ink-muted">
          <Clock className="size-3.5" />
          Caduca el {formatDateTime(clave.expiresAt)}, a las {TEMP_PASSWORD_HOURS} horas.
        </div>
      </dl>

      <Banner tone="info">
        Al entrar tendrá que cambiarla por una suya
        {clave.nueva
          ? ', y después activar el segundo factor con su teléfono.'
          : '. Su segundo factor no se toca, y sus sesiones abiertas quedaron cerradas.'}
      </Banner>

      <div className="flex flex-wrap gap-2">
        <Button
          className="flex-1"
          icon={copiado === 'mensaje' ? <Check className="size-4" /> : <MessageSquareText className="size-4" />}
          onClick={() => void copiar('mensaje')}
        >
          {copiado === 'mensaje' ? 'Mensaje copiado' : 'Copiar mensaje'}
        </Button>
        <Button
          className="flex-1"
          icon={copiado === 'clave' ? <Check className="size-4" /> : <Copy className="size-4" />}
          onClick={() => void copiar('clave')}
        >
          {copiado === 'clave' ? 'Copiada' : 'Copiar solo la clave'}
        </Button>
      </div>

      <Button variant="primary" size="lg" className="w-full" onClick={onCerrar}>
        Ya la entregué
      </Button>
    </motion.div>
  );
}

function NuevoUsuario({
  roles,
  onCreado,
  onCreando,
  cupoLleno,
}: {
  roles: RolAsignable[];
  onCreado: (clave: ClaveEntregable) => void;
  /** Mientras se crea, el panel no se puede cerrar. */
  onCreando: (si: boolean) => void;
  cupoLleno: boolean;
}) {
  const [nombre, setNombre] = useState('');
  const [login, setLogin] = useState('');
  const [rol, setRol] = useState<string>(ROL_OPERADOR);
  const [codigo, setCodigo] = useState('');
  const [error, setError] = useState<string>();
  const qc = useQueryClient();

  const loginValido = isValidLogin(login);
  // Con el rol de operador, como siempre; con otro, se confirma con el teléfono.
  const pideCodigo = rol !== ROL_OPERADOR;
  // Los administradores no ocupan cupo.
  const sinCupo = cupoLleno && rol !== ROL_ADMINISTRADOR;
  const puedeCrear =
    nombre.trim().length >= 3 && loginValido && !sinCupo && (!pideCodigo || codigo.length === 6);

  const crear = useMutation({
    mutationFn: () =>
      api.post<{ login: string; password: string; expiresAt: string }>('/v1/admin/users', {
        name: nombre.trim(),
        login,
        role: rol,
        ...(pideCodigo ? { codigo } : {}),
      }),
    onSuccess: async (r) => {
      onCreado({ nombre: nombre.trim(), login: r.login, password: r.password, expiresAt: r.expiresAt, nueva: true });
      await qc.invalidateQueries({ queryKey: ['usuarios'] });
    },
    onError: (causa: unknown) => {
      setCodigo('');
      setError(causa instanceof ApiError ? causa.message : 'No se pudo crear. Intente de nuevo.');
    },
  });

  /*
   * Un doble Enter con el código no envía dos veces (03/12/2026): el segundo
   * llevaba el código ya gastado y sumaba un fallo hacia el cierre de sesión.
   * Con una referencia además de `isPending`, porque dos Enter seguidos
   * llegan antes de que React vuelva a pintar.
   */
  const enviando = useRef(false);
  const enviar = () => {
    if (!puedeCrear || crear.isPending || enviando.current) return;
    enviando.current = true;
    onCreando(true);
    crear.mutate(undefined, { onSettled: () => { enviando.current = false; onCreando(false); } });
  };

  return (
    <div className="space-y-4">
      <Field label="Nombre y apellido" htmlFor="nombre" required>
        <Input
          id="nombre"
          autoComplete="off"
          placeholder="Marcela Ruiz"
          value={nombre}
          onChange={(e) => setNombre(e.target.value)}
        />
      </Field>

      <Field
        label="Usuario"
        htmlFor="login"
        required
        hint={LOGIN_HINT}
        error={login && !loginValido ? 'Así no sirve para entrar.' : undefined}
      >
        <Input
          id="login"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="marcela.ruiz"
          value={login}
          onChange={(e) => setLogin(normalizeLogin(e.target.value))}
          className="font-mono"
        />
      </Field>

      <div className="space-y-1.5">
        <p className="text-caption font-medium text-ink">Rol</p>
        <SelectorDeRol
          roles={roles}
          value={rol}
          onChange={(key) => {
            setRol(key);
            setError(undefined);
          }}
        />
      </div>

      {sinCupo ? (
        <Banner tone="info" icon={<UserMinus className="size-4" />}>
          El cupo está lleno. Desactive a alguien que ya no esté en la oficina, o dé el rol de
          administrador, que no ocupa cupo.
        </Banner>
      ) : null}

      {pideCodigo ? (
        <CodigoDeConfirmacion
          value={codigo}
          onChange={(c) => {
            setCodigo(c);
            setError(undefined);
          }}
          onEnter={enviar}
        />
      ) : null}

      <ul className="space-y-1.5 rounded-md border border-line p-3 text-caption text-ink-secondary">
        <li>
          Recibirá una contraseña temporal que se muestra una sola vez y caduca a las{' '}
          {TEMP_PASSWORD_HOURS} horas.
        </li>
        <li>Al entrar, le pedirá cambiarla y después activar el segundo factor.</li>
      </ul>

      {error ? <Banner tone="critical">{error}</Banner> : null}

      <Button
        variant="primary"
        size="lg"
        className="w-full"
        icon={<UserPlus className="size-4" />}
        disabled={!puedeCrear}
        loading={crear.isPending}
        onClick={enviar}
      >
        Crear usuario
      </Button>
    </div>
  );
}

/** Lo que hay que saber de la cuenta de un vistazo: una sola frase por persona. */
function estadoDe(u: Usuario): { texto: string; clase: string; punto: string } {
  if (!u.active) return { texto: 'Desactivada: no puede entrar', clase: 'text-ink-muted', punto: 'bg-line-strong' };
  if (u.locked) return { texto: 'Bloqueada por intentos fallidos', clase: 'font-semibold text-danger', punto: 'bg-[var(--danger-fill)]' };
  if (u.temporaryPassword?.expired) {
    return { texto: 'La contraseña temporal caducó: genere otra', clase: 'font-semibold text-danger', punto: 'bg-[var(--danger-fill)]' };
  }
  if (u.temporaryPassword) {
    return {
      texto: `Contraseña temporal sin cambiar · caduca el ${formatDateTime(u.temporaryPassword.expiresAt)}`,
      clase: 'font-medium text-ink',
      punto: 'bg-[var(--brand-strong)]',
    };
  }
  if (u.enLinea) return { texto: 'En línea ahora', clase: 'font-semibold text-ink', punto: 'bg-brand ring-2 ring-ink' };
  if (!u.lastLoginAt) return { texto: 'Nunca ha entrado', clase: 'text-ink-muted', punto: 'bg-line-strong' };
  return { texto: `Entró ${formatRelative(u.lastLoginAt)}`, clase: 'text-ink-secondary', punto: 'bg-line-strong' };
}

/** Los puestos de la oficina: uno lleno por cada cuenta activa que no es de administrador. */
function Puestos({ ocupados, total }: { ocupados: number; total: number }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex gap-1" aria-hidden>
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={cn('h-6 w-3.5 rounded-sm', i < ocupados ? 'bg-ink' : 'border border-line-strong bg-surface-sunk')} />
        ))}
      </div>
      <p className="text-base text-ink">
        <strong className="text-title font-bold tnum">
          {ocupados} de {total}
        </strong>{' '}
        puestos ocupados
      </p>
    </div>
  );
}

export function UsuariosAdmin() {
  type Panel =
    | { tipo: 'nuevo' }
    | { tipo: 'reiniciar'; usuario: Usuario }
    | { tipo: 'rol'; usuario: Usuario; rol: RolAsignable }
    | { tipo: 'segundoFactor'; usuario: Usuario };
  const [codigoDeRol, setCodigoDeRol] = useState('');
  const [errorDeRol, setErrorDeRol] = useState<string>();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [clave, setClave] = useState<ClaveEntregable | null>(null);
  const [confirmando, setConfirmando] = useState<string | null>(null);
  const [verDesactivados, setVerDesactivados] = useState(false);
  const toast = useToast();
  const qc = useQueryClient();
  const sesion = useSesion();

  const usuarios = useQuery({
    queryKey: ['usuarios'],
    queryFn: () => api.get<ListaUsuarios>('/v1/admin/users'),
    // Quién está en línea cambia sin que nadie toque nada.
    refetchInterval: 60_000,
  });

  // La confirmación de «Desactivar» se deshace sola si nadie la pulsa.
  useEffect(() => {
    if (!confirmando) return;
    const t = window.setTimeout(() => setConfirmando(null), 4000);
    return () => window.clearTimeout(t);
  }, [confirmando]);

  const refrescar = () =>
    Promise.all([qc.invalidateQueries({ queryKey: ['usuarios'] }), qc.invalidateQueries({ queryKey: ['roles'] })]);

  const reiniciar = useMutation({
    mutationFn: (u: Usuario) =>
      api.post<{ email: string; password: string; expiresAt: string }>(`/v1/admin/users/${u.id}/password`),
    onSuccess: async (r, u) => {
      setClave({ nombre: u.name, login: r.email, password: r.password, expiresAt: r.expiresAt, nueva: false });
      await refrescar();
    },
    onError: (causa: unknown) =>
      toast.push({
        tone: 'critical',
        title: 'No se pudo reiniciar la contraseña',
        description: causa instanceof ApiError ? causa.message : undefined,
      }),
  });

  const cambiarEstado = useMutation({
    mutationFn: (v: { usuario: Usuario; active: boolean }) =>
      api.patch(`/v1/admin/users/${v.usuario.id}`, { active: v.active }),
    onSuccess: async (_, v) => {
      setConfirmando(null);
      toast.push({
        tone: 'positive',
        title: v.active ? 'Usuario reactivado' : 'Usuario desactivado',
        description: v.active
          ? `${v.usuario.name} puede volver a entrar.`
          : `${v.usuario.name} ya no puede entrar y sus sesiones se cerraron.`,
      });
      await refrescar();
    },
    onError: (causa: unknown) =>
      toast.push({
        tone: 'critical',
        title: 'No se pudo cambiar',
        description: causa instanceof ApiError ? causa.message : undefined,
      }),
  });

  // El rol se elige en la fila y se confirma con el código del teléfono.
  const cambiarRol = useMutation({
    mutationFn: (v: { usuario: Usuario; rol: RolAsignable; codigo: string }) =>
      api.patch(`/v1/admin/users/${v.usuario.id}/role`, { role: v.rol.key, codigo: v.codigo }),
    onSuccess: async (_, v) => {
      setPanel(null);
      setCodigoDeRol('');
      toast.push({
        tone: 'positive',
        title: `${v.usuario.name} ahora es ${v.rol.name}`,
        description: 'Vale desde su siguiente acción en el panel, sin volver a entrar.',
      });
      await refrescar();
    },
    onError: (causa: unknown) => {
      setCodigoDeRol('');
      setErrorDeRol(causa instanceof ApiError ? causa.message : 'No se pudo cambiar el rol. Intente de nuevo.');
    },
  });

  // Reiniciar el segundo factor de otro (03/12/2026): perdió o cambió el
  // celular. Pide el código del teléfono de quien lo hace, como el rol.
  const [codigoDeFactor, setCodigoDeFactor] = useState('');
  const [errorDeFactor, setErrorDeFactor] = useState<string>();
  const reiniciarFactor = useMutation({
    mutationFn: (v: { usuario: Usuario; codigo: string }) =>
      api.post(`/v1/admin/users/${v.usuario.id}/segundo-factor/reiniciar`, { codigo: v.codigo }),
    onSuccess: async (_, v) => {
      setPanel(null);
      setCodigoDeFactor('');
      toast.push({
        tone: 'positive',
        title: `Segundo factor de ${v.usuario.name} reiniciado`,
        description: 'Al entrar con su contraseña tendrá que activarlo otra vez en su celular nuevo.',
      });
      await refrescar();
    },
    onError: (causa: unknown) => {
      setCodigoDeFactor('');
      setErrorDeFactor(causa instanceof ApiError ? causa.message : 'No se pudo reiniciar. Intente de nuevo.');
    },
  });

  /*
   * Cambiar el rol y reiniciar el segundo factor llevan el código del
   * teléfono: un doble Enter no los envía dos veces (03/12/2026), como en
   * `RolesAdmin.guardar`. El segundo envío gastaba un intento hacia el cierre
   * de sesión.
   */
  const pidioDesactivar = useRef(0);
  const creandoUsuario = useRef(false);
  const enviandoRol = useRef(false);
  const enviarRol = (usuario: Usuario, rol: RolAsignable) => {
    if (codigoDeRol.length !== 6 || cambiarRol.isPending || enviandoRol.current) return;
    enviandoRol.current = true;
    cambiarRol.mutate({ usuario, rol, codigo: codigoDeRol }, { onSettled: () => { enviandoRol.current = false; } });
  };
  const enviandoFactor = useRef(false);
  const enviarFactor = (usuario: Usuario) => {
    if (codigoDeFactor.length !== 6 || reiniciarFactor.isPending || enviandoFactor.current) return;
    enviandoFactor.current = true;
    reiniciarFactor.mutate({ usuario, codigo: codigoDeFactor }, { onSettled: () => { enviandoFactor.current = false; } });
  };

  const cupo = usuarios.data?.cupo;
  const cupoLleno = cupo ? cupo.active >= cupo.max : false;
  const roles = usuarios.data?.roles ?? [];
  const todos = usuarios.data?.users ?? [];
  const activos = todos.filter((u) => u.active);
  const desactivados = todos.filter((u) => !u.active);
  const enLinea = activos.filter((u) => u.enLinea).length;

  const cerrarPanel = () => {
    // Generando una contraseña no se cierra: llegaría sin nadie mirándola, y
    // aparecería al abrir a otra persona (15/12/2026).
    // Creando un usuario, igual (24/12/2026).
    if (reiniciar.isPending || creandoUsuario.current) return;
    setPanel(null);
    setClave(null);
  };

  const fila = (u: Usuario) => {
    const esYo = u.id === sesion.data?.user.id;
    const estado = estadoDe(u);
    const cambiandoRol = cambiarRol.isPending && cambiarRol.variables?.usuario.id === u.id;
    return (
      <tr key={u.id} className={cn('border-b border-line last:border-b-0', !u.active && 'text-ink-muted')}>
        <td className="py-3 pl-4 pr-3">
          <div className="flex items-center gap-3">
            <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-full text-base font-bold', u.active ? 'bg-ink text-on-ink' : 'bg-surface-sunk text-ink-muted')}>
              {u.name.charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0">
              <p className={cn('truncate text-lg font-semibold', u.active ? 'text-ink' : 'text-ink-muted')}>
                {u.name}
                {esYo ? <span className="ml-2 text-caption font-normal text-ink-muted">(usted)</span> : null}
              </p>
              <p className="truncate font-mono text-caption text-ink-muted">{u.email}</p>
            </div>
          </div>
        </td>
        <td className="px-3 py-3">
          {/* También a las desactivadas: sin eso no se podía liberar un rol para borrarlo (15/12/2026). */}
          {u.gestionable ? (
            <div className="relative inline-block">
              <select
                aria-label={`Rol de ${u.name}`}
                value={u.role}
                disabled={cambiandoRol}
                onChange={(e) => {
                  const rol = roles.find((r) => r.key === e.target.value);
                  if (rol && rol.key !== u.role) {
                    setCodigoDeRol('');
                    setErrorDeRol(undefined);
                    setPanel({ tipo: 'rol', usuario: u, rol });
                  }
                }}
                className="h-9 cursor-pointer appearance-none rounded-md border border-line-strong bg-surface pl-3 pr-8 text-base font-medium text-ink transition-colors duration-150 hover:border-ink disabled:opacity-60"
              >
                {roles.map((r) => (
                  <option key={r.key} value={r.key} disabled={!r.asignable && r.key !== u.role}>
                    {r.name}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-muted" />
            </div>
          ) : (
            <span
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-surface-sunk px-3 text-base font-medium text-ink"
              title={esYo ? 'Nadie se cambia el rol a sí mismo' : u.active ? 'Tiene más permisos que su rol: no puede cambiárselo' : undefined}
            >
              {u.active ? <Lock className="size-3.5 text-ink-muted" /> : null}
              {u.roleName}
            </span>
          )}
        </td>
        <td className="px-3 py-3">
          {!u.active ? (
            <span className="text-base text-ink-muted">—</span>
          ) : u.totpEnabled ? (
            <span className="flex items-center gap-1.5 text-base font-medium text-ink">
              <ShieldCheck className="size-4 shrink-0" />
              Activo
            </span>
          ) : (
            <span className="flex items-center gap-1.5 text-base font-medium text-[var(--t-warning-ink)]">
              <Shield className="size-4 shrink-0" />
              Sin activar
            </span>
          )}
        </td>
        <td className="px-3 py-3">
          <span className={cn('flex items-center gap-2 text-base', estado.clase)}>
            <span className={cn('size-2.5 shrink-0 rounded-full', estado.punto)} />
            {estado.texto}
          </span>
        </td>
        <td className="py-3 pl-3 pr-4">
          <div className="flex flex-wrap justify-end gap-2">
            {u.gestionable && !esYo && u.active ? (
              <Button size="sm" icon={<KeyRound className="size-4" />} onClick={() => setPanel({ tipo: 'reiniciar', usuario: u })}>
                Nueva contraseña
              </Button>
            ) : null}
            {u.gestionable && u.active && u.totpEnabled && !esYo ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<ShieldOff className="size-4" />}
                onClick={() => {
                  setCodigoDeFactor('');
                  setErrorDeFactor(undefined);
                  setPanel({ tipo: 'segundoFactor', usuario: u });
                }}
              >
                Reiniciar segundo factor
              </Button>
            ) : null}
            {u.gestionable && u.active ? (
              <Button
                size="sm"
                variant={confirmando === u.id ? 'danger' : 'ghost'}
                icon={<UserMinus className="size-4" />}
                loading={cambiarEstado.isPending && cambiarEstado.variables?.usuario.id === u.id}
                onClick={() => {
                  if (confirmando !== u.id) {
                    pidioDesactivar.current = Date.now();
                    setConfirmando(u.id);
                    // Un doble clic no es una confirmación (24/12/2026).
                  } else if (Date.now() - pidioDesactivar.current > 600) cambiarEstado.mutate({ usuario: u, active: false });
                }}
              >
                {confirmando === u.id ? '¿Desactivar?' : 'Desactivar'}
              </Button>
            ) : null}
            {u.gestionable && !u.active ? (
              <Button
                size="sm"
                icon={<UserRoundCheck className="size-4" />}
                disabled={cupoLleno && u.role !== ROL_ADMINISTRADOR}
                title={cupoLleno && u.role !== ROL_ADMINISTRADOR ? 'No hay puestos libres' : undefined}
                loading={cambiarEstado.isPending && cambiarEstado.variables?.usuario.id === u.id}
                onClick={() => cambiarEstado.mutate({ usuario: u, active: true })}
              >
                Reactivar
              </Button>
            ) : null}
          </div>
        </td>
      </tr>
    );
  };

  return (
    <>
      <div className="space-y-3">
        <Card className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          {cupo ? <Puestos ocupados={cupo.active} total={cupo.max} /> : <Skeleton className="h-8 w-56" />}
          <p className="flex items-center gap-2 text-base text-ink-secondary">
            <span className={cn('size-2.5 rounded-full', enLinea > 0 ? 'bg-brand ring-2 ring-ink' : 'bg-line-strong')} />
            {enLinea === 0 ? 'Nadie en línea' : enLinea === 1 ? '1 en línea ahora' : `${enLinea} en línea ahora`}
          </p>
          <Button variant="primary" icon={<UserPlus className="size-4" />} disabled={!cupo} onClick={() => setPanel({ tipo: 'nuevo' })}>
            Nuevo usuario
          </Button>
        </Card>

        {cupoLleno && cupo ? (
          <Banner tone="info" icon={<UserMinus className="size-4" />}>
            Los {cupo.max} puestos están ocupados. Para dar de alta a otra persona, desactive a quien ya no esté en la
            oficina. Los administradores no ocupan puesto.
          </Banner>
        ) : null}

        <Card flush className="overflow-hidden">
          {usuarios.isError && !usuarios.data ? (
            <EmptyState
              title="No se pudieron cargar los usuarios"
              description={usuarios.error instanceof ApiError ? usuarios.error.message : 'Revise la conexión.'}
              action={
                <Button loading={usuarios.isFetching} onClick={() => void usuarios.refetch()}>
                  Reintentar
                </Button>
              }
            />
          ) : usuarios.isLoading ? (
            <Skeleton className="m-4 h-48" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[60rem] text-left">
                <thead>
                  <tr className="border-b border-line bg-surface-sunk text-micro uppercase tracking-[0.06em] text-ink-muted">
                    <th className="py-2.5 pl-4 pr-3 font-medium">Persona</th>
                    <th className="px-3 py-2.5 font-medium">Rol</th>
                    <th className="px-3 py-2.5 font-medium">Segundo factor</th>
                    <th className="px-3 py-2.5 font-medium">Estado</th>
                    <th className="py-2.5 pl-3 pr-4" />
                  </tr>
                </thead>
                <tbody>{activos.map(fila)}</tbody>
                {desactivados.length > 0 ? (
                  <tbody>
                    <tr className="border-y border-line bg-surface-sunk">
                      <td colSpan={5} className="px-4 py-2">
                        <button
                          type="button"
                          onClick={() => setVerDesactivados((v) => !v)}
                          aria-expanded={verDesactivados}
                          className="flex items-center gap-1.5 text-caption font-semibold uppercase tracking-[0.05em] text-ink-muted hover:text-ink"
                        >
                          <ChevronDown className={cn('size-4 transition-transform duration-150', !verDesactivados && '-rotate-90')} />
                          {desactivados.length === 1 ? '1 cuenta desactivada' : `${desactivados.length} cuentas desactivadas`}
                        </button>
                      </td>
                    </tr>
                    {verDesactivados ? desactivados.map(fila) : null}
                  </tbody>
                ) : null}
              </table>
            </div>
          )}
        </Card>

        <p className="text-micro text-ink-muted">
          El rol se cambia en la misma fila y vale desde la siguiente acción de la persona. Solo se gestiona a quien no
          tenga más permisos que usted, y nadie se cambia el rol a sí mismo. La contraseña no se puede consultar: si
          alguien la olvida, se genera otra.
        </p>
      </div>

      <Sheet
        open={panel !== null}
        // Con la contraseña a la vista no se cierra por accidente: no se
        // vuelve a mostrar.
        onClose={clave ? () => undefined : cerrarPanel}
        title={clave ? (clave.nueva ? 'Usuario creado' : 'Contraseña reiniciada') : panel?.tipo === 'nuevo' ? 'Nuevo usuario' : panel?.tipo === 'rol' ? 'Cambiar el rol' : panel?.tipo === 'segundoFactor' ? 'Reiniciar el segundo factor' : 'Nueva contraseña'}
        subtitle={clave ? clave.nombre : panel?.tipo === 'reiniciar' || panel?.tipo === 'rol' || panel?.tipo === 'segundoFactor' ? panel.usuario.email : undefined}
      >
        {clave ? (
          <ClaveUnaVez
            clave={clave}
            onCerrar={() => {
              toast.push({ tone: 'positive', title: clave.nueva ? 'Usuario creado' : 'Contraseña reiniciada' });
              cerrarPanel();
            }}
          />
        ) : panel?.tipo === 'nuevo' ? (
          <NuevoUsuario roles={roles} onCreado={setClave} onCreando={(si) => { creandoUsuario.current = si; }} cupoLleno={cupoLleno} />
        ) : panel?.tipo === 'reiniciar' ? (
          <div className="space-y-4">
            <p className="text-base text-ink-secondary">
              Se generará una contraseña temporal para <strong className="text-ink">{panel.usuario.name}</strong> y se
              mostrará una sola vez.
            </p>

            <ul className="space-y-2 rounded-md border border-line p-3 text-base text-ink-secondary">
              <li>Sus sesiones abiertas se cerrarán.</li>
              <li>Al entrar tendrá que cambiarla por una suya.</li>
              <li>
                Su segundo factor {panel.usuario.totpEnabled ? 'sigue activo' : 'sigue sin activarse'}: se reinicia
                aparte, con «Reiniciar segundo factor».
              </li>
              <li>La contraseña anterior deja de servir de inmediato.</li>
            </ul>

            <Button variant="primary" size="lg" className="w-full" loading={reiniciar.isPending} onClick={() => reiniciar.mutate(panel.usuario)}>
              Generar contraseña temporal
            </Button>
          </div>
        ) : panel?.tipo === 'rol' ? (
          <div className="space-y-4">
            <p className="text-base text-ink-secondary">
              <strong className="text-ink">{panel.usuario.name}</strong> pasa de {panel.usuario.roleName} a{' '}
              <strong className="text-ink">{panel.rol.name}</strong>. Vale desde su siguiente acción en el panel.
            </p>
            <CodigoDeConfirmacion
              value={codigoDeRol}
              onChange={(c) => {
                setCodigoDeRol(c);
                setErrorDeRol(undefined);
              }}
              onEnter={() => enviarRol(panel.usuario, panel.rol)}
            />
            {errorDeRol ? <Banner tone="critical">{errorDeRol}</Banner> : null}
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              disabled={codigoDeRol.length !== 6}
              loading={cambiarRol.isPending}
              onClick={() => enviarRol(panel.usuario, panel.rol)}
            >
              Cambiar el rol
            </Button>
          </div>
        ) : panel?.tipo === 'segundoFactor' ? (
          <div className="space-y-4">
            <p className="text-base text-ink-secondary">
              Úselo cuando <strong className="text-ink">{panel.usuario.name}</strong> perdió o cambió el celular donde
              tiene la aplicación de autenticación.
            </p>
            <ul className="space-y-2 rounded-md border border-line p-3 text-base text-ink-secondary">
              <li>Sus sesiones abiertas se cerrarán.</li>
              <li>Su contraseña no cambia.</li>
              <li>Al entrar tendrá que activar el segundo factor otra vez y guardar códigos de respaldo nuevos.</li>
              <li>Queda en la bitácora con su nombre.</li>
            </ul>
            <CodigoDeConfirmacion
              value={codigoDeFactor}
              onChange={(c) => {
                setCodigoDeFactor(c);
                setErrorDeFactor(undefined);
              }}
              onEnter={() => enviarFactor(panel.usuario)}
            />
            {errorDeFactor ? <Banner tone="critical">{errorDeFactor}</Banner> : null}
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              disabled={codigoDeFactor.length !== 6}
              loading={reiniciarFactor.isPending}
              onClick={() => enviarFactor(panel.usuario)}
            >
              Reiniciar segundo factor
            </Button>
          </div>
        ) : null}
      </Sheet>
    </>
  );
}
