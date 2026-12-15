import { describe, expect, it } from 'vitest';
import { leerDireccion, puntoDeCodigoPlus, type Point } from '@tax/shared';
import { claveDeDireccion, enSuMunicipio } from '../modules/rides/direcciones-aprendidas';
import { centroDelPueblo, puebloNombrado, quedaEnElCasco, quedaEnElMunicipio } from '../db/municipios-vecinos';
import { CallejeroService } from '../modules/pricing/callejero.service';
import { DireccionesDaneService } from '../modules/pricing/direcciones-dane.service';
import { conLaViaDeAlLado } from '../modules/pricing/geocoding.service';
import { nombreDelSitio, SitiosPorSector } from '../modules/pricing/sitios-por-sector';

/**
 * Lo que enseñó comparar 26.430 carreras del programa anterior (15/12/2026):
 * cómo vienen escritas, los pueblos cercanos y los sitios sin dirección. Usa
 * los archivos de verdad, porque los errores estaban en ellos.
 */
const metros = (a: Point, b: Point) => Math.hypot((a.lat - b.lat) * 110_574, (a.lng - b.lng) * 110_770);
const PLAZA = { lat: 5.7148, lng: -72.9279 };

describe('las formas de escribir de Google y del programa anterior', () => {
  it.each([
    ['Cra. 18 # 4 SUR-14', 'carrera 18 # 4-14 sur'],
    ['KARRERA 14A 7SUR 45 MANITAS', 'carrera 14a # 7-45 sur'],
    ['Cra 13 # 3-64, SUR Sogamoso', 'carrera 13 # 3-64 sur'],
    ['Calle 6Cs # 15-41, Sogamoso', 'calle 6c # 15-41 sur'],
    ['CALLE 2BSUR 9 44 LA VILLITA', 'calle 2b # 9-44 sur'],
    ['CALLE 22BBIS 16A 62 SANTA ISABEL', 'calle 22b bis # 16a-62'],
    ['Cra. 14 #1721, Sogamoso, Boyacá', 'carrera 14 # 17-21'],
    ['Cl. 16 #936', 'calle 16 # 9-36'],
    ['Carrera 10A 1455, Sogamoso', 'carrera 10a # 14-55'],
    ['Calle 12 ##9-74', 'calle 12 # 9-74'],
    ['KARRERA 10A2 41A 13 PINARES', 'carrera 10a2 # 41a-13'],
    ['KARRERA 10A 2 42A 12 PINARES DE SAN LUIS', 'carrera 10a2 # 42a-12'],
    ['CARRERA 11 2A ESQUINA', 'carrera 11 con calle 2a'],
    ['Carrera 13 # 2A, Sogamoso, 152211', 'carrera 13 con calle 2a'],
    ['KARRERA 11 30 SUR FRENTE GUARDIA', 'carrera 11 con calle 30 sur'],
    // Los destinos: el número pegado y sin «#».
    ['Carrera 14 712, Sogamoso, 152211', 'carrera 14 # 7-12'],
    ['Calle 7 92, Sogamoso, 152211', 'calle 7 # 9-2'],
    ['Calle 11 Sur 1707, Sogamoso, Boyacá', 'calle 11 # 17-7 sur'],
    ['Carrera 11 4023, Sogamoso', 'carrera 11 # 40-23'],
    ['Carrera 11 5s75, Sogamoso, 152211', 'carrera 11 # 5-75 sur'],
    ['Calle 2 Sur 10a2, Sogamoso, 152211', 'calle 2 # 10a-2 sur'],
    ['Cra 10A #67, Sogamoso', 'carrera 10a con calle 67'],
    ['Transversal 4 # 5, Sogamoso, 152210', 'transversal 4 con calle 5'],
    ['Diagonal 16 # 18, Sogamoso, 152210', 'diagonal 16 con carrera 18'],
    ['CALLE 30 TRANSVERSAL 26 17 URB GALICIA', 'calle 30 con transversal 26'],
  ])('«%s» es «%s»', (escrita, nucleo) => {
    expect(leerDireccion(escrita)?.nucleo).toBe(nucleo);
  });

  it.each(['calle 5 2 pasajeros', 'calle 5 a las 3 pm', 'calle 12 celular 3101234567', 'calle 5 3 casas más abajo', 'calle 5 200 metros', 'carrera 14 12 cuadras', 'manzana c 5'])('«%s» no es una dirección', (t) => {
    expect(leerDireccion(t)).toBeNull();
  });

  it('un número pegado que se puede partir de dos formas guarda la otra', () => {
    const d = leerDireccion('Carrera 10 212, Sogamoso');
    expect([d?.nucleo, d?.otraLectura?.nucleo]).toEqual(['carrera 10 # 2-12', 'carrera 10 # 21-2']);
    expect(leerDireccion('Carrera 10 # 2-12')?.otraLectura).toBeUndefined();
  });

  it('lo que ya se leía bien sigue igual', () => {
    expect(leerDireccion('calle 13 # 10-25')?.nucleo).toBe('calle 13 # 10-25');
    expect(leerDireccion('calle 12 entre 13 y 14')?.nucleo).toBe('calle 12 con carrera 13');
    expect(leerDireccion('carrera 11 14-20')?.nucleo).toBe('carrera 11 # 14-20');
  });

  it('el código de ubicación de Google es el punto mismo', () => {
    // La plaza de Sogamoso, codificada aparte: 5.7148, -72.9279.
    expect(metros(puntoDeCodigoPlus('P37C+WR, Sogamoso')!, { lat: 5.71481, lng: -72.92794 })).toBeLessThan(25);
    expect(puntoDeCodigoPlus('calle 13 # 10-25')).toBeNull();
  });
});

describe('el norte y el sur', () => {
  const mapa = new CallejeroService();
  const dane = new DireccionesDaneService();

  it('«carrera 11 # 12-16», del centro, no sale en la calle 12 sur ni en la transversal 12', () => {
    expect(metros(dane.ubicar(leerDireccion('carrera 11 # 12-16')!)!.point, PLAZA)).toBeLessThan(300);
    const delMapa = mapa.ubicar('carrera 11 # 12-16');
    if (delMapa) expect(metros(delMapa.point, PLAZA)).toBeLessThan(300);
  });

  it('con «sur» sí es la del sur', () => {
    expect(metros(mapa.ubicar('carrera 11 con calle 12 sur')!.point, PLAZA)).toBeGreaterThan(1500);
  });
});

describe('la vía de al lado', () => {
  const formas = (t: string) => conLaViaDeAlLado(leerDireccion(t)!).map((d) => [d.via.numero, d.via.letra ?? '', d.via.bis ? 'bis' : '', d.cruce?.numero, d.cruce?.letra ?? ''].join(' ').replace(/ +/g, ' ').trim());

  it('va de la que menos cambia a la que más, sin repetir', () => {
    expect(formas('carrera 9a bis # 30a-14')).toEqual(['9 a 30 a', '9 a 30', '9 30 a', '9 30']);
    expect(formas('carrera 10b1 # 38-43')).toEqual(['10 b 38', '10 38']);
    expect(formas('carrera 10 # 38-43')).toEqual([]);
  });
});

describe('los pueblos cercanos', () => {
  it('se reconocen, también los sectores de Nobsa', () => {
    expect(puebloNombrado('Calle 5 # 3-20, Tibasosa, Boyacá, Colombia')).toEqual({ pueblo: 'Tibasosa', municipio: 'Tibasosa', sinElPueblo: 'Calle 5 # 3-20' });
    expect(puebloNombrado('Carrera 3ª #2-41, Chameza Mayor, Nobsa')).toMatchObject({ pueblo: 'Chámeza Mayor', municipio: 'Nobsa', sinElPueblo: 'Carrera 3ª #2-41' });
    expect(puebloNombrado('parque de Monguí')).toMatchObject({ pueblo: 'Monguí', sinElPueblo: 'parque' });
  });

  it('una vía, una flota o un negocio con ese nombre no son el pueblo', () => {
    for (const t of ['estación Terpel vía a Corrales', 'frente a los corrales', 'lote Rápido Duitama', 'Droguería Belencito 1', 'postrería vía Iza', 'Tibasosa - Sogamoso, Sogamoso']) expect(puebloNombrado(t)).toBeNull();
  });

  it('la misma dirección en Sogamoso y en Tibasosa son dos sitios', () => {
    const leida = leerDireccion('Calle 5 # 3-20')!;
    const alla = new DireccionesDaneService().ubicarEn('Tibasosa', leida);
    expect(alla).not.toBeNull();
    expect(quedaEnElCasco(alla!.point, 'Tibasosa')).toBe(true);
    expect(claveDeDireccion('Calle 5 # 3-20, Tibasosa').clave).not.toBe(claveDeDireccion('Calle 5 # 3-20').clave);
    expect(enSuMunicipio('Calle 5 # 3-20, Tibasosa', alla!.point)).toBe(true);
    expect(enSuMunicipio('Calle 5 # 3-20, Tibasosa', PLAZA)).toBe(false);
  });

  it('el centro de cada pueblo queda en su municipio', () => {
    for (const [p, m] of [['Tibasosa', 'Tibasosa'], ['Corrales', 'Corrales'], ['Belencito', 'Nobsa'], ['Chámeza Mayor', 'Nobsa'], ['Nobsa', 'Nobsa']] as const) {
      expect(quedaEnElMunicipio(centroDelPueblo(p), m)).toBe(true);
    }
  });
});

describe('los sitios que solo se conocen por su sector', () => {
  const p = { lat: 5.7, lng: -72.9 };
  const sitios = new SitiosPorSector({
    sitios: [
      { nombre: 'altos zohar', ...p, por: 'direccion' },
      { nombre: 'pasadena', ...p, por: 'sector' },
      { nombre: 'san rafael', ...p, por: 'direccion', conjunto: true },
      { nombre: 'asodea', ...p, por: 'sector', palabra: true },
      { nombre: 'torres del norte', ...p, por: 'direccion', frase: true },
      { nombre: 'siatame', ...p, por: 'sector', palabra: true, vereda: true },
    ],
  });

  it('se reconocen con lo que la gente les agrega', () => {
    expect(nombreDelSitio('C.R. Altos del Zohar, Sogamoso, Boyacá, Colombia')).toBe('altos zohar');
    for (const t of ['Altos del Zohar torre 3 apto 201', 'Conjunto Residencial Altos Del Zohar, Carrera 8, Sogamoso']) expect(sitios.buscar(t)?.nombre).toBe('altos zohar');
    expect(sitios.buscar('ASODEA PRIMERA ENTRADA')?.nombre).toBe('asodea');
    expect(sitios.buscar('finca Asodea, vereda Morcá')).toBeNull();
    expect(sitios.buscar('Torres del Norte, Sogamoso, Boyacá')?.nombre).toBe('torres del norte');
    expect(sitios.buscar('torre 3 norte')).toBeNull();
    expect(sitios.buscar('vereda Siatame, finca del coronel')?.nombre).toBe('siatame');
  });

  it('una sola palabra vale si es todo el texto, y el conjunto no se confunde con el barrio', () => {
    expect(sitios.buscar('Pasadena')?.nombre).toBe('pasadena');
    expect(sitios.buscar('panadería Pasadena del Norte centro comercial')).toBeNull();
    expect(sitios.buscar('Pasadena 2')).toBeNull();
    expect(sitios.buscar('barrio San Rafael')).toBeNull();
    expect(sitios.buscar('Conjunto San Rafael casa 4')?.nombre).toBe('san rafael');
  });
});
