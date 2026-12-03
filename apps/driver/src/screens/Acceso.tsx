import { useState } from 'react';
import { motion } from 'motion/react';
import { ShieldCheck } from 'lucide-react';
import { Instalar } from '../components/Instalar';
import { Button, Field, Input, cn, transition } from '@tax/ui';
import { CODIGO_DE_ACCESO_LARGO, normalizarCodigoDeAcceso } from '@tax/shared';
import { Screen } from '../components/Chrome';
import logo from '../assets/logo-sogataxi.png';

/**
 * Acceso del conductor: cédula + código de acceso (02/12/2026).
 *
 * La cédula dice quién es; el código de seis caracteres (números y letras en
 * mayúscula) lo genera y lo entrega la oficina. El dispositivo queda
 * registrado, de modo que la oficina puede revocar un celular perdido.
 *
 * Quien todavía no tiene la cédula cargada en la oficina entra con su código
 * de conductor en el mismo campo: por eso no se le quitan las letras.
 *
 * Sin placa desde el 17/11/2026: un conductor maneja varios carros y un carro
 * varios conductores, así que el acceso dice QUIÉN es y el carro se elige al
 * abrir el turno.
 */
export function Acceso({
  onSubmit,
}: {
  onSubmit: (code: string, pin: string) => Promise<string | null>;
}) {
  /*
   * Vacíos.
   *
   * El código y la placa traían los del conductor de pruebas (101 / UBP472),
   * sin guardia de desarrollo, así que en producción cada conductor abría la
   * aplicación con los datos de otro ya escritos: el que no se fijaba
   * intentaba entrar con un código que no era el suyo y la clave no cuadraba.
   */
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [enfocado, setEnfocado] = useState(false);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    if (!code.trim()) {
      setError('Escribe tu cédula.');
      return;
    }
    if (pin.length < CODIGO_DE_ACCESO_LARGO) {
      setError(`El código tiene ${CODIGO_DE_ACCESO_LARGO} caracteres: números y letras.`);
      return;
    }

    setError(undefined);
    setSubmitting(true);
    try {
      const failure = await onSubmit(code.trim(), pin);
      if (failure) setError(failure);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Screen className="justify-center">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={transition.panel}
        className="space-y-6"
      >
        <div>
          {/* El logo grande va aquí: es lo primero que ve el conductor y lo
              que le dice que esta es la aplicación de la empresa. */}
          <img
            src={logo}
            alt="Logo SOGATAXI S.A."
            width={64}
            height={64}
            className="mb-5 size-16 rounded-full bg-surface shadow-sm"
          />
          <h1 className="text-display font-semibold tracking-[-0.02em] text-ink">Entrar</h1>
          <p className="mt-1.5 text-lg text-ink-secondary">
            SOGATAXI S.A. · aplicación de conductores
          </p>
        </div>

        <div className="space-y-4">
          <Field label="Cédula" htmlFor="code" required>
            <Input
              id="code"
              inputMode="numeric"
              autoComplete="username"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="h-14 text-xl"
            />
          </Field>

          <Field
            label="Código de acceso"
            htmlFor="pin"
            required
            error={error}
            hint="6 caracteres: números y letras. Las letras se ponen solas en mayúscula."
          >
            {/* Seis casillas dibujadas y un solo campo encima: el teclado, el
                pegado y el lector de pantalla tratan con un campo normal. */}
            <div className="relative">
              <div aria-hidden className="grid grid-cols-6 gap-2">
                {Array.from({ length: CODIGO_DE_ACCESO_LARGO }, (_, i) => (
                  <span
                    key={i}
                    className={cn(
                      'flex h-14 items-center justify-center rounded-lg border bg-surface font-mono text-2xl font-semibold text-ink',
                      enfocado && i === Math.min(pin.length, CODIGO_DE_ACCESO_LARGO - 1)
                        ? 'border-accent ring-[3px] ring-accent-soft'
                        : 'border-line',
                    )}
                  >
                    {pin[i] ?? ''}
                  </span>
                ))}
              </div>
              <input
                id="pin"
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="current-password"
                maxLength={CODIGO_DE_ACCESO_LARGO + 2}
                value={pin}
                onChange={(e) =>
                  setPin(
                    normalizarCodigoDeAcceso(e.target.value)
                      .replace(/[^A-Z0-9]/g, '')
                      .slice(0, CODIGO_DE_ACCESO_LARGO),
                  )
                }
                onFocus={() => setEnfocado(true)}
                onBlur={() => setEnfocado(false)}
                onKeyDown={(e) => e.key === 'Enter' && void submit()}
                className="absolute inset-0 size-full cursor-text rounded-lg bg-transparent text-transparent caret-transparent outline-none"
              />
            </div>
          </Field>
        </div>

        <Instalar />

        <Button variant="primary" size="touch" loading={submitting} onClick={() => void submit()}>
          Entrar
        </Button>

        <p className="text-center text-base text-ink-secondary">
          ¿No tienes tu código? Pídelo en la oficina.
        </p>

        <p className="flex items-start gap-2 text-caption text-ink-muted">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
          Este celular queda registrado en tu cuenta. Si lo pierdes, avisa a la oficina para que lo
          revoquen.
        </p>
      </motion.div>
    </Screen>
  );
}
