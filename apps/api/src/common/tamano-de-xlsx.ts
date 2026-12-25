import { inflateRawSync } from 'node:zlib';

/** Lo que puede ocupar un Excel ya abierto. El listado de toda la flota no llega a 3 MB. */
export const MAX_XLSX_ABIERTO = 40 * 1024 * 1024;

/**
 * Si un .xlsx cabe en memoria al abrirlo (24/12/2026). Es un zip: uno
 * preparado a propósito pesa unos KB cerrado y gigas abierto, y la lectura
 * ocurre en el mismo proceso que despacha. Se descomprime parte por parte con
 * tope, sin creerle al tamaño que dice el propio archivo.
 */
export function xlsxCabe(b: Buffer, tope = MAX_XLSX_ABIERTO): boolean {
  const cola = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (cola < 0) return false;
  let queda = tope;
  try {
    // Un solo disco y las dos cuentas iguales: con otra cosa la librería busca
    // un segundo índice, que aquí no se habría revisado.
    const dichas = b.readUInt16LE(cola + 10);
    if (b.readUInt32LE(cola + 4) !== 0 || b.readUInt16LE(cola + 8) !== dichas || dichas === 0xffff) return false;
    let p = b.readUInt32LE(cola + 16);
    // El índice tiene que ir justo hasta la cola y decir cuántas partes hay de
    // verdad: la librería que lo abre lee todas las que vea, diga lo que diga.
    if (p + b.readUInt32LE(cola + 12) !== cola) return false;
    let partes = 0;
    while (p < cola) {
      if (b.readUInt32LE(p) !== 0x02014b50) return false;
      partes++;
      const metodo = b.readUInt16LE(p + 10);
      const cerrado = b.readUInt32LE(p + 20);
      const local = b.readUInt32LE(p + 42);
      // Los tamaños de más de 4 GB van en otra parte del archivo: aquí no caben.
      if (cerrado === 0xffffffff || local === 0xffffffff) return false;
      const datos = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
      queda -= metodo === 0 ? cerrado : inflateRawSync(b.subarray(datos, datos + cerrado), { maxOutputLength: queda }).length;
      if (queda <= 0) return false;
      p += 46 + b.readUInt16LE(p + 28) + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    }
    return p === cola && partes > 0 && partes === dichas;
  } catch {
    // Pasó del tope, o no es un zip que se entienda.
    return false;
  }
}
