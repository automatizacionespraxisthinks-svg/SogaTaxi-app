import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { Input } from '@tax/ui';

/**
 * Un buscador cuyo texto vive en la dirección (`?q=…`), pero que escribe en su
 * propia caja (15/12/2026). Atado directo a la dirección, la caja esperaba a
 * que se redibujara toda la lista para mostrar cada letra, y tecleando rápido
 * se perdían letras.
 */
export function Buscador({
  valor,
  onCambiar,
  ...resto
}: { valor: string; onCambiar: (texto: string) => void } & Omit<ComponentProps<typeof Input>, 'value' | 'onChange'>) {
  const [texto, setTexto] = useState(valor);
  /** Lo último que se escribió aquí, y lo anterior que todavía puede llegar atrasado. */
  const escrito = useRef(valor);
  const atrasados = useRef(new Set<string>());
  const actual = useRef(valor);
  const reloj = useRef<number | undefined>(undefined);

  const igualar = () => {
    atrasados.current.clear();
    if (actual.current === escrito.current) return;
    // Cambió por fuera: otra entrada del menú, el botón de atrás, un enlace.
    escrito.current = actual.current;
    setTexto(actual.current);
  };

  useEffect(() => {
    actual.current = valor;
    if (!atrasados.current.has(valor)) igualar();
  }, [valor]);
  useEffect(() => () => window.clearTimeout(reloj.current), []);

  return (
    <Input
      {...resto}
      value={texto}
      onChange={(e) => {
        const nuevo = e.target.value;
        atrasados.current.add(escrito.current);
        atrasados.current.delete(nuevo);
        escrito.current = nuevo;
        setTexto(nuevo);
        onCambiar(nuevo);
        window.clearTimeout(reloj.current);
        reloj.current = window.setTimeout(igualar, 2000);
      }}
    />
  );
}
