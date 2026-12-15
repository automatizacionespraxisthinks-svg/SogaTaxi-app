/** Lo que se recuerda en este celular. Sin almacenamiento (modo privado) la aplicación funciona igual, sin recordar. */
const PREFIJO = 'sogataxi.cliente.';

export function leer<T>(clave: string, siNo: T): T {
  try {
    const crudo = window.localStorage.getItem(PREFIJO + clave);
    return crudo ? (JSON.parse(crudo) as T) : siNo;
  } catch {
    return siNo;
  }
}

export function guardar(clave: string, valor: unknown): void {
  try {
    if (valor === null) window.localStorage.removeItem(PREFIJO + clave);
    else window.localStorage.setItem(PREFIJO + clave, JSON.stringify(valor));
  } catch {
    // Nada que hacer: dura lo que dure la pestaña.
  }
}
