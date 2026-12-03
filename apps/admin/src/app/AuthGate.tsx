import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { motion } from 'motion/react';
import { Check, Copy, Download, KeyRound, LockKeyhole, ShieldCheck, Smartphone } from 'lucide-react';
import QRCode from 'qrcode';
import { PASSWORD_MIN_LENGTH, evaluatePassword } from '@tax/shared';
import { Banner, Button, Field, Input, transition } from '@tax/ui';
import logo from '../assets/logo-sogataxi.png';
import { ApiError, api, tomarAvisoDeAcceso } from '../api/client';
import { Medidor } from '../components/CambiarClave';

interface User {
  id: string;
  name: string;
  /** El usuario de acceso: un correo o un nombre de usuario. */
  email: string;
  /** Clave del rol: `administrador`, `operador` o uno creado en el panel. */
  role: string;
  roleName?: string;
  /** Si no, la sesión solo sirve para darlo de alta (§8.1). */
  totpEnabled: boolean;
  /** Entró con una contraseña temporal: primero tiene que cambiarla. */
  mustChangePassword: boolean;
}

/**
 * Acceso de la oficina (§8.1).
 *
 * El panel pregunta primero si ya hay sesión: la cookie es HttpOnly, así que
 * el navegador la tiene pero JavaScript no puede leerla. Un 401 significa
 * «muestra el acceso», y es la única señal fiable.
 *
 * Entre «sin sesión» y «dentro» hay dos estados más, en este orden: con una
 * contraseña temporal que hay que cambiar, y sin segundo factor. El servidor
 * responde `PASSWORD_CHANGE_REQUIRED` y `TOTP_SETUP_REQUIRED` a todo lo demás,
 * así que no son recomendaciones de la interfaz sino puertas cerradas.
 */
export function AuthGate({ children }: { children: (user: User) => ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  /*
   * La temporal que acaba de escribir, para no pedírsela otra vez dos
   * segundos después. Solo vive en memoria: si recarga la página, se le pide.
   */
  const [claveTemporal, setClaveTemporal] = useState<string>();
  // Si viene de cambiar la temporal, el alta del 2FA es el paso 2 de 2.
  const [vieneDeCambiarla, setVieneDeCambiarla] = useState(false);
  /*
   * El servidor no contestó (caído, 5xx o sin red) al preguntar por la sesión
   * (03/12/2026). Antes eso mostraba el acceso, y la operadora, con su sesión
   * vigente, se ponía a escribir la contraseña contra un servidor caído. Solo
   * un 401 quiere decir «sin sesión».
   */
  const [sinServidor, setSinServidor] = useState(false);
  const [intento, setIntento] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setChecking(true);
    setSinServidor(false);

    api
      .get<{ user: User }>('/v1/auth/me')
      .then((response) => {
        if (!cancelled) setUser(response.user);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setUser(null);
        if (!(cause instanceof ApiError && cause.status === 401)) setSinServidor(true);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });

    return () => {
      cancelled = true;
    };
  }, [intento]);

  if (checking) {
    return (
      <div className="flex h-dvh items-center justify-center bg-canvas">
        <p className="animate-breathe text-base text-ink-muted">Comprobando la sesión…</p>
      </div>
    );
  }

  if (!user && sinServidor) {
    return (
      <Shell>
        <div>
          <Logo />
          <h1 className="text-title font-semibold text-ink">Panel de oficina</h1>
          <p className="mt-1 text-caption text-ink-muted">SOGATAXI S.A. · despacho de carreras</p>
        </div>
        <Banner tone="critical">
          No se pudo conectar con el servidor. Revise el internet de la oficina y vuelva a intentarlo en un momento.
        </Banner>
        <Button variant="primary" size="lg" className="w-full" onClick={() => setIntento((n) => n + 1)}>
          Reintentar
        </Button>
      </Shell>
    );
  }

  if (!user) {
    return (
      <LoginScreen
        onSuccess={(entrado, password) => {
          if (entrado.mustChangePassword) setClaveTemporal(password);
          setUser(entrado);
        }}
      />
    );
  }

  if (user.mustChangePassword) {
    return (
      <CambioObligatorio
        user={user}
        claveTemporal={claveTemporal}
        conSegundoFactorPendiente={!user.totpEnabled}
        onDone={() => {
          setClaveTemporal(undefined);
          setVieneDeCambiarla(true);
          setUser({ ...user, mustChangePassword: false });
        }}
      />
    );
  }

  if (!user.totpEnabled) {
    return (
      <TotpEnrollment
        paso={vieneDeCambiarla ? 'Paso 2 de 2' : undefined}
        onDone={() => setUser({ ...user, totpEnabled: true })}
      />
    );
  }

  return <>{children(user)}</>;
}

/**
 * Marco común de las pantallas previas al panel, con la marca de la empresa:
 * la franja amarilla, roja y verde arriba de la pantalla y de la tarjeta, como la
 * barra lateral y la PWA (HU-UI-01).
 */
function Shell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="franja-marca flex min-h-dvh items-center justify-center bg-canvas px-5 py-10">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={transition.panel}
        className={`franja-marca w-full ${wide ? 'max-w-md' : 'max-w-sm'} space-y-6 rounded-lg border border-line bg-surface p-6 pt-7 shadow-sm`}
      >
        {children}
      </motion.div>
    </div>
  );
}

/** El logo oficial a 64 px sobre círculo blanco, igual que en el acceso de la PWA. */
function Logo() {
  return (
    <img
      src={logo}
      alt="Logo SOGATAXI S.A."
      width={64}
      height={64}
      className="mb-5 size-16 rounded-full bg-surface shadow-sm"
    />
  );
}

/* ----------------------------------------------------------- el acceso --- */

function LoginScreen({ onSuccess }: { onSuccess: (user: User, password: string) => void }) {
  // El de ejemplo solo en desarrollo: en producción, un correo inventado en
  // la casilla confunde a quien entra por primera vez.
  const [email, setEmail] = useState(import.meta.env.DEV ? 'operadora@sogataxi.local' : '');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  // El código no se pide de entrada: hasta que la contraseña no es correcta,
  // el servidor ni siquiera dice si esta cuenta tiene segundo factor.
  const [needsCode, setNeedsCode] = useState(false);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  // Por qué se cerró la sesión, si la recarga lo dejó dicho (03/12/2026).
  const [avisoDeCierre] = useState(tomarAvisoDeAcceso);

  useEffect(() => {
    if (needsCode) codeRef.current?.focus();
  }, [needsCode]);

  /*
   * Enter no vuelve a enviar mientras el primero espera (03/12/2026): el
   * segundo llevaba el mismo código, ya gastado, y sumaba un intento fallido
   * hacia el bloqueo. Con una referencia y no solo con el estado, porque dos
   * Enter seguidos llegan antes de que React vuelva a pintar.
   */
  const enviando = useRef(false);

  const submit = async () => {
    if (enviando.current) return;
    enviando.current = true;
    setSubmitting(true);
    setError(undefined);

    try {
      const response = await api.post<{ user: User }>('/v1/auth/session', {
        email,
        password,
        totp: totp.trim() || undefined,
      });
      onSuccess(response.user, password);
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : undefined;

      if (code === 'TOTP_REQUIRED') {
        setNeedsCode(true);
        setError(undefined);
        return;
      }

      if (code === 'TOTP_INVALID') {
        setNeedsCode(true);
        setTotp('');
        setError('Código incorrecto o ya usado. Mire el siguiente en su teléfono.');
        return;
      }

      if (code === 'TEMP_PASSWORD_EXPIRED') {
        setError('Su contraseña temporal caducó. Pida otra a un administrador de la oficina.');
        return;
      }

      /*
       * Cada caso con su mensaje (03/12/2026): antes todo lo que no fuera
       * de red decía «Usuario o contraseña incorrectos», también con la
       * cuenta bloqueada, con demasiados intentos o con el servidor caído, y
       * la operadora seguía probando contraseñas buenas.
       *
       * Usuario inexistente y contraseña mala siguen diciendo lo mismo:
       * enumerar usuarios es el primer paso de cualquier ataque por fuerza
       * bruta (§8.2). La API solo dice «bloqueada» después de que la cuenta
       * existe y se bloqueó, con el mismo código UNAUTHORIZED: se reconoce
       * por su texto.
       */
      const status = cause instanceof ApiError ? cause.status : 0;
      const mensaje = cause instanceof ApiError ? cause.message : '';
      const bloqueada = status === 401 && /bloquead/i.test(mensaje);
      setError(
        code === 'NETWORK' || status === 0
          ? 'No hay conexión con el servidor. Revise el internet de la oficina y vuelva a intentarlo.'
          : bloqueada
            ? `${mensaje}. Espere 15 minutos o pida a un administrador que la desbloquee.`
            : status === 429
              ? 'Demasiados intentos seguidos. Espere un minuto antes de volver a intentarlo.'
              : status >= 500
                ? 'El servidor no responde en este momento. Espere un momento y vuelva a intentarlo.'
                : status === 401
                  ? 'Usuario o contraseña incorrectos.'
                  : mensaje || 'No se pudo entrar. Inténtelo de nuevo.',
      );
    } finally {
      enviando.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Shell>
      <div>
        <Logo />
        <h1 className="text-title font-semibold text-ink">Panel de oficina</h1>
        <p className="mt-1 text-caption text-ink-muted">SOGATAXI S.A. · despacho de carreras</p>
      </div>

      {avisoDeCierre && !error ? <Banner tone="warning">{avisoDeCierre}</Banner> : null}

      <div className="space-y-4">
        <Field label="Usuario o correo" htmlFor="email" required>
          <Input
            id="email"
            type="text"
            autoCapitalize="none"
            spellCheck={false}
            autoComplete="username"
            disabled={needsCode}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>

        <Field label="Contraseña" htmlFor="password" required error={needsCode ? undefined : error}>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            disabled={needsCode}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && !submitting && void submit()}
          />
        </Field>

        {needsCode ? (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            transition={transition.enter}
          >
            <Field
              label="Código de su aplicación"
              htmlFor="totp"
              required
              error={error}
              hint="Seis dígitos, o uno de sus códigos de respaldo si perdió el teléfono."
            >
              <Input
                ref={codeRef}
                id="totp"
                inputMode="text"
                autoComplete="one-time-code"
                placeholder="000000"
                value={totp}
                onChange={(event) => setTotp(event.target.value.toUpperCase())}
                onKeyDown={(event) => event.key === 'Enter' && !submitting && void submit()}
                className="font-mono text-lg tracking-[0.3em]"
              />
            </Field>
          </motion.div>
        ) : null}
      </div>

      <Button
        variant="primary"
        size="lg"
        className="w-full"
        loading={submitting}
        onClick={() => void submit()}
      >
        {needsCode ? 'Confirmar' : 'Entrar'}
      </Button>

      <p className="flex items-start gap-2 text-micro text-ink-muted">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
        La sesión caduca a las 12 horas y la cuenta se bloquea 15 minutos tras cinco intentos
        fallidos.
      </p>
    </Shell>
  );
}

/* --------------------------------------------- la contraseña temporal --- */

/**
 * Cambio obligatorio de una contraseña temporal, antes de nada más.
 *
 * La temporal la generó otra persona y la ha visto; puede haber viajado por
 * WhatsApp. Hasta cambiarla, el servidor no deja hacer otra cosa, ni siquiera
 * el alta del segundo factor: si no, quien la generó podría adelantarse y dar
 * de alta su propio teléfono.
 */
function CambioObligatorio({
  user,
  claveTemporal,
  conSegundoFactorPendiente,
  onDone,
}: {
  user: User;
  claveTemporal: string | undefined;
  conSegundoFactorPendiente: boolean;
  onDone: () => void;
}) {
  const [actual, setActual] = useState(claveTemporal ?? '');
  const [nueva, setNueva] = useState('');
  const [repetida, setRepetida] = useState('');
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  // La misma política que aplica el servidor, para que no rechace algo que
  // aquí parecía válido.
  const veredicto = evaluatePassword(nueva, { email: user.email, name: user.name });
  const coinciden = nueva.length > 0 && nueva === repetida;
  const puedeEnviar = actual.length > 0 && veredicto.ok && coinciden;

  // Un doble Enter no manda dos veces la temporal (cada fallo cuenta hacia el bloqueo).
  const enviando = useRef(false);
  // La API cerró la sesión: desde aquí ya no se puede seguir, hay que volver a entrar.
  const [sesionCerrada, setSesionCerrada] = useState(false);

  const cambiar = async () => {
    if (!puedeEnviar || enviando.current || sesionCerrada) return;
    enviando.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      await api.post('/v1/auth/password', { currentPassword: actual, newPassword: nueva });
      onDone();
    } catch (cause) {
      /*
       * No todo 401 es la temporal mala (03/12/2026): con la cuenta bloqueada
       * o la sesión cerrada por intentos, la API lo dice y se muestra eso.
       */
      const mensaje = cause instanceof ApiError ? cause.message : '';
      const cerrada = cause instanceof ApiError && cause.status === 401 && /se cerró la sesión/i.test(mensaje);
      const bloqueada = cause instanceof ApiError && cause.status === 401 && /bloquead/i.test(mensaje);
      if (cerrada) setSesionCerrada(true);
      setError(
        cause instanceof ApiError
          ? cause.status === 401
            ? cerrada || bloqueada
              ? mensaje
              : 'La contraseña temporal no es correcta.'
            : cause.message
          : 'No se pudo cambiar. Intente de nuevo.',
      );
    } finally {
      enviando.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Shell wide>
      <div>
        <Logo />
        {conSegundoFactorPendiente ? (
          <p className="mb-1 text-micro font-medium uppercase tracking-[0.06em] text-ink-muted">
            Paso 1 de 2
          </p>
        ) : null}
        <h1 className="text-title font-semibold text-ink">Elija su contraseña</h1>
        <p className="mt-1 text-base text-ink-secondary">
          Hola, {user.name.split(' ')[0]}. La que le dieron es temporal: la conoce quien creó su
          cuenta. Cámbiela por una que solo sepa usted.
        </p>
      </div>

      <div className="space-y-4">
        {/* Si acaba de escribirla no se le pide otra vez; si recargó la
            página, sí, porque el panel no la guarda en ningún sitio. */}
        {claveTemporal ? null : (
          <Field label="Contraseña temporal" htmlFor="temporal" required>
            <Input
              id="temporal"
              type="password"
              autoComplete="current-password"
              value={actual}
              onChange={(event) => setActual(event.target.value)}
            />
          </Field>
        )}

        <Field
          label="Contraseña nueva"
          htmlFor="nueva"
          required
          hint={`Al menos ${PASSWORD_MIN_LENGTH} caracteres. Una frase que recuerde vale más que algo corto con símbolos.`}
        >
          <Input
            id="nueva"
            type="password"
            autoComplete="new-password"
            value={nueva}
            onChange={(event) => setNueva(event.target.value)}
          />
        </Field>

        {nueva ? <Medidor fuerza={veredicto.fuerza} /> : null}

        {nueva && veredicto.problemas.length > 0 ? (
          <ul className="space-y-1 rounded-md border border-[var(--t-warning-line)] bg-[var(--t-warning-bg)] p-3 text-caption text-[var(--t-warning-ink)]">
            {veredicto.problemas.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : null}

        <Field
          label="Repita la nueva"
          htmlFor="repetida"
          required
          error={repetida && !coinciden ? 'No coinciden.' : undefined}
        >
          <Input
            id="repetida"
            type="password"
            autoComplete="new-password"
            value={repetida}
            onChange={(event) => setRepetida(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && void cambiar()}
          />
        </Field>

        {error ? <Banner tone="critical">{error}</Banner> : null}
      </div>

      {sesionCerrada ? (
        <Button variant="primary" size="lg" className="w-full" onClick={() => window.location.reload()}>
          Volver al acceso
        </Button>
      ) : (
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          icon={<LockKeyhole className="size-4" />}
          loading={submitting}
          disabled={!puedeEnviar}
          onClick={() => void cambiar()}
        >
          {conSegundoFactorPendiente ? 'Guardar y seguir' : 'Guardar y entrar'}
        </Button>
      )}
    </Shell>
  );
}

/* -------------------------------------------------------------- el alta --- */

/**
 * Alta del segundo factor, obligatoria antes de usar el panel.
 *
 * Tres momentos: escanear, confirmar y guardar los repuestos. El tercero no
 * se puede repetir —en la base solo queda el hash— y por eso hay que marcar
 * explícitamente que se guardaron.
 */
function TotpEnrollment({ onDone, paso }: { onDone: () => void; paso?: string }) {
  const [secret, setSecret] = useState<string>();
  const [qr, setQr] = useState<string>();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>();

  useEffect(() => {
    let cancelled = false;

    api
      .post<{ secret: string; uri: string }>('/v1/auth/totp/setup')
      .then(async (response) => {
        if (cancelled) return;
        setSecret(response.secret);
        // `margin: 0` porque el marco lo pone el contenedor; el QR necesita
        // su zona de silencio, y se la da el padding blanco de abajo.
        setQr(await QRCode.toString(response.uri, { type: 'svg', margin: 0 }));
      })
      .catch(() => {
        if (!cancelled) setError('No se pudo preparar el segundo factor. Recargue la página.');
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const activate = async () => {
    setSubmitting(true);
    setError(undefined);

    try {
      const response = await api.post<{ recoveryCodes: string[] }>('/v1/auth/totp/activate', {
        code: code.trim(),
      });
      setRecoveryCodes(response.recoveryCodes);
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.code === 'TOTP_INVALID'
          ? 'El código no coincide. Compruebe que la hora del teléfono sea la correcta.'
          : 'No se pudo activar. Intente de nuevo.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (recoveryCodes) return <RecoveryCodes codes={recoveryCodes} onDone={onDone} />;

  return (
    <Shell wide>
      <div>
        <Logo />
        {paso ? (
          <p className="mb-1 text-micro font-medium uppercase tracking-[0.06em] text-ink-muted">
            {paso}
          </p>
        ) : null}
        <h1 className="text-title font-semibold text-ink">Active el segundo factor</h1>
        <p className="mt-1 text-base text-ink-secondary">
          El panel ve el teléfono y la dirección de todos los clientes. Una contraseña sola no
          basta para abrirlo.
        </p>
      </div>

      <ol className="space-y-5">
        <Step number={1} icon={<Smartphone className="size-4" />} title="Escanee este código">
          <p className="text-base text-ink-secondary">
            Con Google Authenticator, Aegis, 1Password o la aplicación que ya use.
          </p>

          {/*
            El QR va siempre sobre blanco, también en modo oscuro: invertido,
            muchos lectores no lo reconocen y el operador se queda mirando un
            cuadro que no hace nada.
          */}
          <div className="mt-3 flex justify-center">
            {qr ? (
              <div
                className="rounded-md bg-surface p-4 [&>svg]:size-44"
                dangerouslySetInnerHTML={{ __html: qr }}
              />
            ) : (
              <div className="animate-breathe size-[13rem] rounded-md border border-line bg-surface-sunk" />
            )}
          </div>

          {secret ? (
            <div className="mt-3">
              <p className="text-caption text-ink-muted">Si la cámara no lo lee, escríbalo:</p>
              <p className="mt-1 select-all break-all font-mono text-caption tracking-[0.12em] text-ink-secondary">
                {secret.replace(/(.{4})/g, '$1 ').trim()}
              </p>
            </div>
          ) : null}
        </Step>

        <Step number={2} icon={<KeyRound className="size-4" />} title="Escriba el código que aparece">
          <Field label="Código de seis dígitos" htmlFor="code" required error={error}>
            <Input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
              onKeyDown={(event) => event.key === 'Enter' && !submitting && code.length === 6 && void activate()}
              className="font-mono text-lg tracking-[0.3em]"
            />
          </Field>
        </Step>
      </ol>

      <Button
        variant="primary"
        size="lg"
        className="w-full"
        loading={submitting}
        disabled={code.length !== 6 || !secret}
        onClick={() => void activate()}
      >
        Activar
      </Button>
    </Shell>
  );
}

function Step({
  number,
  icon,
  title,
  children,
}: {
  number: number;
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border border-line bg-surface-sunk text-ink-secondary"
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="text-base font-medium text-ink">
          <span className="text-ink-muted">{number}.</span> {title}
        </h2>
        <div className="mt-1.5">{children}</div>
      </div>
    </li>
  );
}

/* ------------------------------------------------------ los repuestos --- */

/**
 * Los códigos de respaldo, que solo se ven una vez.
 *
 * En la base queda el hash, así que no hay forma de volver a enseñarlos. Es
 * incómodo a propósito, pero el día del teléfono roto son la diferencia entre
 * una llamada y una oficina parada.
 */
function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  const texto = [
    'Códigos de respaldo · Panel de SOGATAXI',
    'Cada uno sirve una sola vez. Guárdelos donde no estén junto a la contraseña.',
    '',
    ...codes,
  ].join('\n');

  const copiar = async () => {
    try {
      await navigator.clipboard.writeText(texto);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Sin permiso de portapapeles quedan la descarga y el papel.
    }
  };

  const descargar = () => {
    const url = URL.createObjectURL(new Blob([texto], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'codigos-respaldo-sogataxi.txt';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Shell wide>
      <div>
        <Logo />
        <h1 className="text-title font-semibold text-ink">Guarde estos códigos</h1>
        <p className="mt-1 text-base text-ink-secondary">
          Son su única forma de entrar si pierde el teléfono. Cada uno sirve una vez y no se
          pueden volver a mostrar.
        </p>
      </div>

      <ul className="grid grid-cols-2 gap-2 rounded-lg border border-line bg-surface-sunk p-4">
        {codes.map((code) => (
          <li key={code} className="select-all font-mono text-base tracking-[0.06em] text-ink">
            {code}
          </li>
        ))}
      </ul>

      <div className="flex gap-2">
        <Button
          className="flex-1"
          icon={copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          onClick={() => void copiar()}
        >
          {copied ? 'Copiados' : 'Copiar'}
        </Button>
        <Button className="flex-1" icon={<Download className="size-4" />} onClick={descargar}>
          Descargar
        </Button>
      </div>

      <label className="flex cursor-pointer items-start gap-2.5 text-base text-ink-secondary">
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.target.checked)}
          className="mt-1 size-4 accent-[var(--c-accent)]"
        />
        Los guardé en un sitio seguro, separado de mi contraseña.
      </label>

      <Button variant="primary" size="lg" className="w-full" disabled={!saved} onClick={onDone}>
        Entrar al panel
      </Button>
    </Shell>
  );
}
