/**
 * Quita de una foto lo que no es la imagen (24/12/2026): el punto GPS, la
 * fecha, el modelo del teléfono y los comentarios. La foto la ve el
 * conductor, y es de la casa de alguien.
 *
 * No se vuelve a comprimir nada: se recorren las partes del archivo y se
 * dejan por fuera las de datos. De un JPEG se conserva el giro, porque sin él
 * una foto tomada de lado se vería acostada. Si el archivo no se entiende, se
 * devuelve igual: vale más la foto con sus datos que dejar al conductor sin ella.
 */
export function sinMetadatos(bytes: Buffer, tipo: string): Buffer {
  try {
    if (tipo === 'image/jpeg') return jpeg(bytes);
    if (tipo === 'image/png') return png(bytes);
    if (tipo === 'image/webp') return webp(bytes);
  } catch {
    // Archivo cortado o raro: ver arriba.
  }
  return bytes;
}

function jpeg(b: Buffer): Buffer {
  const partes: Buffer[] = [];
  let giro = 1;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return b;
    const marca = b[i + 1]!;
    if (marca === 0xff) {
      i += 1;
      continue;
    }
    // Desde aquí es la imagen: va tal cual hasta el final.
    if (marca === 0xda) {
      partes.push(b.subarray(i));
      return Buffer.concat([b.subarray(0, 2), ...(giro > 1 ? [soloGiro(giro)] : []), ...partes]);
    }
    const fin = i + 2 + b.readUInt16BE(i + 2);
    if (fin > b.length) return b;
    const parte = b.subarray(i, fin);
    if (marca === 0xe1 && parte.toString('latin1', 4, 8) === 'Exif') giro = giroDe(parte.subarray(10)) ?? giro;
    // APP1 (Exif, XMP), APP3 a APP13 y los comentarios. Se quedan JFIF (APP0), el
    // perfil de color (APP2) y el de Adobe (APP14), que cambian cómo se ve.
    const esDato = marca === 0xe1 || (marca >= 0xe3 && marca <= 0xed) || marca === 0xef || marca === 0xfe;
    if (!esDato) partes.push(parte);
    i = fin;
  }
  return b;
}

/** El giro (1 a 8) que dice el Exif, o nada. */
function giroDe(tiff: Buffer): number | null {
  const chico = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (p: number) => (chico ? tiff.readUInt16LE(p) : tiff.readUInt16BE(p));
  const u32 = (p: number) => (chico ? tiff.readUInt32LE(p) : tiff.readUInt32BE(p));
  const inicio = u32(4);
  const cuantos = u16(inicio);
  for (let k = 0; k < cuantos; k++) {
    const p = inicio + 2 + k * 12;
    if (u16(p) === 0x0112) {
      const v = u16(p + 8);
      return v >= 1 && v <= 8 ? v : null;
    }
  }
  return null;
}

/** Un Exif con el giro y nada más. */
function soloGiro(giro: number): Buffer {
  const t = Buffer.alloc(36);
  t.writeUInt16BE(0xffe1, 0);
  t.writeUInt16BE(34, 2);
  t.write('Exif\0\0MM\0*', 4, 'latin1');
  t.writeUInt32BE(8, 14);
  t.writeUInt16BE(1, 18);
  t.writeUInt16BE(0x0112, 20);
  t.writeUInt16BE(3, 22);
  t.writeUInt32BE(1, 24);
  t.writeUInt16BE(giro, 28);
  return t;
}

function png(b: Buffer): Buffer {
  const partes = [b.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= b.length) {
    const fin = i + 12 + b.readUInt32BE(i);
    if (fin > b.length) return b;
    const nombre = b.toString('latin1', i + 4, i + 8);
    if (!['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'].includes(nombre)) partes.push(b.subarray(i, fin));
    if (nombre === 'IEND') return Buffer.concat(partes);
    i = fin;
  }
  return b;
}

function webp(b: Buffer): Buffer {
  const partes: Buffer[] = [];
  let i = 12;
  while (i + 8 <= b.length) {
    const nombre = b.toString('latin1', i, i + 4);
    const largo = b.readUInt32LE(i + 4);
    const fin = Math.min(b.length, i + 8 + largo + (largo % 2));
    if (i + 8 + largo > b.length) return b;
    if (nombre === 'VP8X') {
      // Sus marcas dicen que hay Exif (8) y XMP (4): ya no los hay.
      const cabecera = Buffer.from(b.subarray(i, fin));
      cabecera[8]! &= ~0x0c;
      partes.push(cabecera);
    } else if (nombre !== 'EXIF' && nombre !== 'XMP ') partes.push(b.subarray(i, fin));
    i = fin;
  }
  const cuerpo = Buffer.concat(partes);
  const inicio = Buffer.from(b.subarray(0, 12));
  inicio.writeUInt32LE(cuerpo.length + 4, 4);
  return Buffer.concat([inicio, cuerpo]);
}
