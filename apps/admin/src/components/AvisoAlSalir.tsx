import { useEffect } from 'react';
import { useBlocker } from 'react-router';
import { Button, Modal } from '@tax/ui';

/**
 * Pregunta antes de salir con cambios sin guardar (15/12/2026): al tocar otra
 * sección, un enlace o «Atrás», y también al cerrar o recargar la pestaña.
 * Antes solo avisaba al recargar, y moverse dentro del panel borraba lo
 * escrito sin decir nada.
 */
export function AvisoAlSalir({ hayCambios }: { hayCambios: boolean }) {
  useEffect(() => {
    if (!hayCambios) return;
    const avisar = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', avisar);
    return () => window.removeEventListener('beforeunload', avisar);
  }, [hayCambios]);

  const salida = useBlocker(
    ({ currentLocation, nextLocation }) =>
      hayCambios && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search),
  );
  const quedarse = () => salida.reset?.();

  return (
    <Modal
      open={salida.state === 'blocked'}
      onClose={quedarse}
      title="Hay cambios sin guardar"
      footer={
        <>
          <Button variant="secondary" onClick={() => salida.proceed?.()}>
            Salir sin guardar
          </Button>
          <Button variant="primary" onClick={quedarse}>
            Seguir aquí
          </Button>
        </>
      }
    >
      <p className="text-base text-ink-secondary">Si sale ahora, lo que escribió se pierde.</p>
    </Modal>
  );
}
