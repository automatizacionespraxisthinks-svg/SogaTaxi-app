/**
 * Cuántos trabajos iguales corren a la vez; los demás esperan su turno, en
 * orden de llegada (31/12/2026).
 *
 * Crear una carrera espera el contador del código y la bitácora, que van de a
 * uno: con cien pedidos en un segundo, las veinte conexiones con la base
 * quedaban ocupadas esperando, y aceptar una carrera o ver el taxi se
 * demoraba lo mismo que pedir. Así los pedidos se atienden igual de rápido y
 * siempre quedan conexiones para lo demás.
 *
 * El trabajo no puede pedir otro turno del mismo grupo: se esperaría a sí mismo.
 */
export function deAPocos(maximo: number): <T>(trabajo: () => Promise<T>) => Promise<T> {
  let enCurso = 0;
  const espera: (() => void)[] = [];
  return async (trabajo) => {
    if (enCurso >= maximo) await new Promise<void>((sigue) => espera.push(sigue));
    else enCurso += 1;
    try {
      return await trabajo();
    } finally {
      // El puesto pasa directo al siguiente: nadie se cuela entre los dos.
      const sigue = espera.shift();
      if (sigue) sigue();
      else enCurso -= 1;
    }
  };
}
