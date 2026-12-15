/** Un texto para buscar: en minúscula y sin tildes, para que «jose» encuentre «José» (15/12/2026). */
export function paraBuscar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Una placa o un número de móvil para buscar: además, sin espacios ni guiones («UBP 472»). */
export function sinSeparar(texto: string): string {
  return paraBuscar(texto).replace(/[\s-]/g, '');
}
