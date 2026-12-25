import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { enlaceDeMapaValido } from '@tax/shared';
import { MAX_XLSX_ABIERTO, xlsxCabe } from '../common/tamano-de-xlsx';
import { sinMetadatos } from '../modules/rides/metadatos-de-foto';
import { esPrivada, resolverSinPrivadas } from '../modules/rides/fotos.service';
import { restan, RealtimeGateway } from '../realtime/realtime.gateway';
import { TurnosService } from '../modules/fleet/turnos.service';
import { validarEnv } from '../config/env';
import { AuditService, sello, selloConClave } from '../modules/audit/audit.service';

/* Lo que se reforzó en la auditoría del 24/12/2026. */

const parteJpeg = (marca: number, datos: Buffer) => {
  const cabecera = Buffer.alloc(4);
  cabecera.writeUInt16BE(0xff00 | marca, 0);
  cabecera.writeUInt16BE(datos.length + 2, 2);
  return Buffer.concat([cabecera, datos]);
};

/** Un Exif chico: el giro y una marca que hace de punto GPS. */
function exif(giro: number): Buffer {
  const t = Buffer.alloc(8 + 2 + 12 + 4);
  t.write('II*\0', 0, 'latin1');
  t.writeUInt32LE(8, 4);
  t.writeUInt16LE(1, 8);
  t.writeUInt16LE(0x0112, 10);
  t.writeUInt16LE(3, 12);
  t.writeUInt32LE(1, 14);
  t.writeUInt16LE(giro, 18);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t, Buffer.from('GPS-5.7148')]);
}

describe('la foto del lugar sale sin sus datos', () => {
  const imagen = Buffer.concat([Buffer.from([0xff, 0xda, 0, 2, 1, 2, 3, 4]), Buffer.from([0xff, 0xd9])]);

  it('un JPEG pierde el punto GPS y conserva el giro y el perfil de color', () => {
    const foto = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      parteJpeg(0xe0, Buffer.from('JFIF\0')),
      parteJpeg(0xe1, exif(6)),
      parteJpeg(0xe2, Buffer.from('ICC_PROFILE')),
      parteJpeg(0xfe, Buffer.from('comentario')),
      imagen,
    ]);
    const limpia = sinMetadatos(foto, 'image/jpeg');
    const texto = limpia.toString('latin1');
    expect(texto).not.toContain('GPS-');
    expect(texto).not.toContain('comentario');
    expect(texto).toContain('ICC_PROFILE');
    expect(limpia.subarray(-imagen.length)).toEqual(imagen);
    // El giro sigue: el Exif nuevo, leído de vuelta, dice 6.
    const en = limpia.indexOf(Buffer.from('MM\0*', 'latin1'));
    expect(limpia.readUInt16BE(en + 10)).toBe(0x0112);
    expect(limpia.readUInt16BE(en + 18)).toBe(6);
    // Limpiarla dos veces no cambia nada.
    expect(sinMetadatos(limpia, 'image/jpeg')).toEqual(limpia);
  });

  it('un archivo cortado se devuelve igual', () => {
    const rota = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1]);
    expect(sinMetadatos(rota, 'image/jpeg')).toBe(rota);
    expect(sinMetadatos(Buffer.from('x'), 'image/webp').length).toBeGreaterThan(0);
  });

  it('un PNG pierde los textos y el Exif', () => {
    const parte = (nombre: string, datos: string) => {
      const largo = Buffer.alloc(4);
      largo.writeUInt32BE(datos.length, 0);
      return Buffer.concat([largo, Buffer.from(nombre + datos, 'latin1'), Buffer.alloc(4)]);
    };
    const firma = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const foto = Buffer.concat([firma, parte('IHDR', 'abc'), parte('eXIf', 'GPS'), parte('tEXt', 'autor'), parte('IDAT', 'imagen'), parte('IEND', '')]);
    expect(sinMetadatos(foto, 'image/png')).toEqual(Buffer.concat([firma, parte('IHDR', 'abc'), parte('IDAT', 'imagen'), parte('IEND', '')]));
  });
});

describe('un Excel preparado para llenar la memoria no se abre', () => {
  it('uno de verdad pasa', async () => {
    const libro = new ExcelJS.Workbook();
    const hoja = libro.addWorksheet('Hoja');
    for (let i = 0; i < 500; i++) hoja.addRow([i, 'Conductor', '2026-12-24']);
    expect(xlsxCabe(Buffer.from(await libro.xlsx.writeBuffer()))).toBe(true);
  });

  /** El mismo Excel bueno, con algo cambiado en la cola del zip. */
  const conLaColaCambiada = async (cambiar: (b: Buffer, cola: number) => Buffer | void) => {
    const libro = new ExcelJS.Workbook();
    libro.addWorksheet('Hoja').addRow(['Conductor']);
    const b = Buffer.from(await libro.xlsx.writeBuffer());
    return cambiar(b, b.length - 22) ?? b;
  };

  it('con un segundo índice escondido o una parte que se pasa de la cola, no', async () => {
    expect(xlsxCabe(await conLaColaCambiada(() => undefined))).toBe(true);
    expect(xlsxCabe(await conLaColaCambiada((b, cola) => void b.writeUInt16LE(0xffff, cola + 4)))).toBe(false);
    expect(xlsxCabe(await conLaColaCambiada((b, cola) => void b.writeUInt16LE(0xffff, cola + 8)))).toBe(false);
    const pasada = await conLaColaCambiada((b) => {
      // El comentario de la última parte dice medir más de lo que mide.
      const ultima = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      b.writeUInt16LE(40, ultima + 32);
      return Buffer.concat([b, Buffer.alloc(64)]);
    });
    expect(xlsxCabe(pasada)).toBe(false);
  });

  it('uno que abierto pesa más del tope, no', () => {
    const nombre = Buffer.from('a.xml');
    const datos = deflateRawSync(Buffer.alloc(MAX_XLSX_ABIERTO + 1024));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nombre.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(datos.length, 20);
    // Miente: dice que abierto pesa cien bytes.
    central.writeUInt32LE(100, 24);
    central.writeUInt16LE(nombre.length, 28);
    const cola = Buffer.alloc(22);
    cola.writeUInt32LE(0x06054b50, 0);
    cola.writeUInt16LE(1, 8);
    cola.writeUInt16LE(1, 10);
    cola.writeUInt32LE(46 + nombre.length, 12);
    cola.writeUInt32LE(30 + nombre.length + datos.length, 16);
    const bomba = Buffer.concat([local, nombre, datos, central, nombre, cola]);
    expect(bomba.length).toBeLessThan(100_000);
    expect(xlsxCabe(bomba)).toBe(false);
    expect(xlsxCabe(Buffer.from('esto no es un zip'))).toBe(false);
    // Y miente también en cuántas partes trae: la librería las lee todas igual.
    const callada = Buffer.from(bomba);
    callada.writeUInt16LE(0, callada.length - 22 + 10);
    expect(xlsxCabe(callada)).toBe(false);
    const corrida = Buffer.concat([Buffer.alloc(10), bomba]);
    expect(xlsxCabe(corrida)).toBe(false);
  });
});

describe('enlaces de mapa', () => {
  it('un dominio que solo se parece al de Google no pasa', () => {
    expect(enlaceDeMapaValido('https://www.google.com/maps/place/x')).not.toBeNull();
    expect(enlaceDeMapaValido('https://www.google.com.co/maps/place/x')).not.toBeNull();
    expect(enlaceDeMapaValido('https://google.malo.example/maps')).toBeNull();
    expect(enlaceDeMapaValido('https://www.google.sitio.co/maps/x')).toBeNull();
    expect(enlaceDeMapaValido('https://www.google.com:8443/maps/x')).toBeNull();
    expect(enlaceDeMapaValido('https://yo@www.google.com/maps/x')).toBeNull();
  });
});

describe('bajar la foto no sirve para mirar la red de adentro', () => {
  it('las direcciones privadas se reconocen todas', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(esPrivada(ip), ip).toBe(true);
    }
    expect(esPrivada('142.250.78.14')).toBe(false);
  });

  it('un nombre que lleva a una privada no se resuelve', async () => {
    const error = await new Promise<Error | null>((listo) => {
      resolverSinPrivadas('localhost', { all: true }, (e) => listo(e));
    });
    expect(error?.message).toContain('dirección no permitida');
  });
});

describe('lo que le queda a una oferta', () => {
  it('nunca es negativo y no depende del reloj del teléfono', () => {
    const queda = restan(new Date(Date.now() + 10_000));
    expect(queda).toBeGreaterThan(9_000);
    expect(queda).toBeLessThanOrEqual(10_000);
    expect(restan(new Date(Date.now() - 5_000).toISOString())).toBe(0);
  });
});

describe('el sello de la bitácora', () => {
  const clave = 'ab'.repeat(32);
  const fila = {
    prevHash: '0'.repeat(64), actorName: 'Ana', role: 'admin', action: 'Entró', entity: 'users', entityId: null,
    before: null, after: null, at: new Date('2026-12-24T10:00:00Z'), actorId: 'a1', ip: '181.0.0.1',
  } as unknown as Parameters<typeof selloConClave>[0];

  it('cambia si se toca quién, desde dónde o qué, y no se puede hacer sin la clave', () => {
    const bueno = selloConClave(fila, clave);
    expect(bueno).toMatch(/^2\.[0-9a-f]{64}$/);
    expect(selloConClave(fila, clave)).toBe(bueno);
    expect(selloConClave({ ...fila, actorId: 'a2' }, clave)).not.toBe(bueno);
    expect(selloConClave({ ...fila, ip: '181.0.0.2' }, clave)).not.toBe(bueno);
    expect(selloConClave({ ...fila, action: 'Salió' }, clave)).not.toBe(bueno);
    expect(selloConClave(fila, 'cd'.repeat(32))).not.toBe(bueno);
  });
});

describe('la revisión de la bitácora', () => {
  const clave = 'ab'.repeat(32);
  const hora = 3_600_000;
  const desde = Date.UTC(2026, 11, 25);

  /** Una bitácora armada a mano: cuándo se escribió cada fila y si lleva clave. */
  function bitacora(filas: { en: number; conClave: boolean }[]) {
    let prevHash = '0'.repeat(64);
    return filas.map(({ en, conClave }, i) => {
      const fila = {
        seq: i + 1, prevHash, actorId: null, actorName: 'Ana', role: 'admin', action: `Paso ${i}`,
        entity: 'users', entityId: null, before: null, after: null, ip: null, at: new Date(en), hash: '',
      };
      fila.hash = conClave ? selloConClave(fila, clave) : sello(fila);
      prevHash = fila.hash;
      return fila;
    });
  }
  function revisar(filas: ReturnType<typeof bitacora>) {
    let dadas = false;
    const consulta = { from: () => consulta, where: () => consulta, orderBy: () => consulta, limit: async () => (dadas ? [] : ((dadas = true), filas)) };
    const servicio = Object.create(AuditService.prototype) as AuditService;
    Object.assign(servicio, { clave, db: { select: () => consulta } });
    return servicio.verifyChain();
  }

  it('un despliegue normal pasa limpio', async () => {
    const filas = bitacora([
      { en: desde - hora, conClave: false }, { en: desde, conClave: true },
      { en: desde + 60_000, conClave: false }, { en: desde + 5 * hora, conClave: true },
    ]);
    expect(await revisar(filas)).toEqual({ ok: true, revisadas: 4 });
  });

  it('volver un rato a la versión anterior se dice, sin darla por alterada', async () => {
    const filas = bitacora([
      { en: desde, conClave: true }, { en: desde + 3 * hora, conClave: false },
      { en: desde + 4 * hora, conClave: false }, { en: desde + 5 * hora, conClave: true },
    ]);
    expect(await revisar(filas)).toEqual({ ok: true, revisadas: 4, sinClave: { cuantas: 2, desdeSeq: 2, hastaSeq: 3 } });
  });

  it('una fila agregada sin clave se nota aunque lleve una fecha vieja', async () => {
    const filas = bitacora([
      { en: desde, conClave: true }, { en: desde + 5 * hora, conClave: true }, { en: desde + 60_000, conClave: false },
    ]);
    expect(await revisar(filas)).toMatchObject({ sinClave: { cuantas: 1, desdeSeq: 3 } });
  });

  it('rehecha entera con sellos viejos, también', async () => {
    const filas = bitacora([{ en: Date.UTC(2027, 2, 1), conClave: false }, { en: Date.UTC(2027, 2, 2), conClave: false }]);
    expect(await revisar(filas)).toMatchObject({ sinClave: { cuantas: 2 } });
  });

  it('una fila cambiada la rompe', async () => {
    const filas = bitacora([{ en: desde, conClave: true }, { en: desde + hora, conClave: true }]);
    filas[1]!.action = 'Otra cosa';
    expect(await revisar(filas)).toEqual({ ok: false, brokenAtSeq: 2 });
  });
});

describe('los paneles abiertos de quien ya no puede entrar', () => {
  it('se cortan los suyos y no los de otros', async () => {
    const abierto = (id: string, token: string) => ({
      data: { credencial: { tipo: 'oficina', token }, principal: { id } }, emit: vi.fn(), disconnect: vi.fn(),
    });
    const [suyo, suyoVigente, deOtro] = [abierto('u1', 'muerto'), abierto('u1', 'vivo'), abierto('u2', 'muerto')];
    const identity = {
      resolveSession: async (token: string) => (token === 'vivo' ? { totpEnabled: true, mustChangePassword: false } : null),
    };
    const gateway = Object.create(RealtimeGateway.prototype) as RealtimeGateway;
    Object.assign(gateway, { identity, server: { fetchSockets: async () => [suyo, suyoVigente, deOtro] }, logger: { warn: vi.fn() } });
    await gateway.revisarOficina('u1');
    expect(suyo.disconnect).toHaveBeenCalledWith(true);
    expect(suyoVigente.disconnect).not.toHaveBeenCalled();
    expect(deOtro.disconnect).not.toHaveBeenCalled();
  });
});

describe('la cola con una ubicación imprecisa', () => {
  /** Un servicio de turnos con lo justo: qué hay en Redis y qué fila encuentra la base. */
  const servicio = (enRedis: string, filas: unknown[]) => {
    const cadena = { set: () => cadena, where: () => cadena, returning: async () => filas };
    const db = { update: vi.fn(() => cadena) };
    const redis = { hget: vi.fn(async () => enRedis), hset: vi.fn(async () => 1), hdel: vi.fn(async () => 1) };
    const tiempoReal = { turnoCambio: vi.fn(), colasCambiaron: vi.fn() };
    const s = new TurnosService(db as never, redis as never, {} as never, {} as never, tiempoReal as never, {} as never, {} as never);
    return { s, db, redis, tiempoReal };
  };
  const punto = { lat: 5.7148, lng: -72.9279 };

  it('le devuelve el puesto a quien solo había perdido la señal', async () => {
    const { s, tiempoReal } = servicio('barrio:1|1', [{ colaId: 'barrio:1' }]);
    await s.alMoverse('c1', punto, false);
    expect(tiempoReal.turnoCambio).toHaveBeenCalledWith('c1');
  });

  it('a quien salió de su barrio no lo devuelve ni lo borra, y a quien está en su cola no lo mueve', async () => {
    const fuera = servicio('barrio:1|1', []);
    await fuera.s.alMoverse('c1', punto, false);
    expect(fuera.redis.hdel).not.toHaveBeenCalled();
    expect(fuera.tiempoReal.turnoCambio).not.toHaveBeenCalled();
    const dentro = servicio('barrio:1|0', []);
    await dentro.s.alMoverse('c1', punto, false);
    expect(dentro.db.update).not.toHaveBeenCalled();
  });
});

describe('una variable puesta pero vacía', () => {
  it('vale como no puesta', () => {
    const r = validarEnv({ APP_ANDROID_PLAY_VERSION_CODE: '', APP_CLIENTE_CONSULTAS_DIA: '' });
    const malas = r.success ? [] : r.error.issues.map((i) => i.path[0]);
    expect(malas).not.toContain('APP_ANDROID_PLAY_VERSION_CODE');
    expect(malas).not.toContain('APP_CLIENTE_CONSULTAS_DIA');
  });
});
