import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Bell } from 'lucide-react';
import { alCambiarLaCampana, campanaMarcada, oprimirCampana, OPRIMIDA_MS, SIN_AVISOS } from '../api/campana';

/**
 * El botón de avisos de la barra de arriba (etapa 4). Un toque dice que no
 * hay avisos; dejarlo oprimido un segundo le avisa a la oficina, sin que la
 * pantalla lo diga: solo queda un punto pequeño.
 */
export function BotonDeCampana() {
  const marcada = useSyncExternalStore(alCambiarLaCampana, campanaMarcada);
  const [aviso, setAviso] = useState(false);
  const espera = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const larga = useRef(false);
  const quitar = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      if (espera.current) clearTimeout(espera.current);
      if (quitar.current) clearTimeout(quitar.current);
    },
    [],
  );

  const soltar = () => {
    if (espera.current) clearTimeout(espera.current);
    espera.current = undefined;
  };

  return (
    <>
      <button
        type="button"
        aria-label="Avisos"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={() => {
          larga.current = false;
          soltar();
          espera.current = setTimeout(() => {
            larga.current = true;
            oprimirCampana();
          }, OPRIMIDA_MS);
        }}
        onPointerUp={() => {
          soltar();
          if (larga.current) return;
          setAviso(true);
          if (quitar.current) clearTimeout(quitar.current);
          quitar.current = setTimeout(() => setAviso(false), 2500);
        }}
        onPointerLeave={soltar}
        onPointerCancel={soltar}
        className="relative flex size-10 touch-none select-none items-center justify-center rounded-lg bg-on-ink/15 text-on-ink active:scale-95"
        style={{ WebkitTouchCallout: 'none' }}
      >
        <Bell className="size-5" />
        {marcada ? <span className="absolute right-1 top-1 size-1.5 rounded-full bg-on-ink" /> : null}
      </button>
      {aviso ? (
        <div role="status" className="fixed inset-x-0 top-[calc(4rem+env(safe-area-inset-top))] z-50 mx-auto w-fit rounded-full bg-ink px-4 py-2 text-sm font-semibold text-on-ink shadow-lg">
          {SIN_AVISOS}
        </div>
      ) : null}
    </>
  );
}
