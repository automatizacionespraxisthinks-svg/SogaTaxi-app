import { describe, expect, it } from 'vitest';
import { leerDireccion } from '@tax/shared';
import { Callejero } from '../modules/pricing/callejero';

/**
 * La vía mal escrita y el cruce que el mapa no une (07/12/2026). Caso real:
 * «Calle 49#12A-79 conjunto la turquesa» quedó «sin ubicar», y «caye 12 #
 * 10-20» ni siquiera se leía.
 */
const nucleo = (t: string) => leerDireccion(t)?.nucleo ?? null;

describe('vías mal escritas', () => {
  it.each([
    ['caye 12 # 10-20', 'calle 12 # 10-20'],
    ['kaye 12 # 10-20', 'calle 12 # 10-20'],
    ['calye 12 # 10-20', 'calle 12 # 10-20'],
    ['cslle 12 no 10-20', 'calle 12 # 10-20'],
    ['caye12#10-20', 'calle 12 # 10-20'],
    ['caye 12 10 20', 'calle 12 # 10-20'],
    ['carrra 11 # 14-20', 'carrera 11 # 14-20'],
    ['carrear 11 # 14-20', 'carrera 11 # 14-20'],
    ['kara 11 # 14-20', 'carrera 11 # 14-20'],
    ['diagnal 3 # 5-10', 'diagonal 3 # 5-10'],
    ['trasnversal 27 # 31-37', 'transversal 27 # 31-37'],
    ['tranv 27 # 31-37', 'transversal 27 # 31-37'],
    ['calle 12 nmro 10-20', 'calle 12 # 10-20'],
    ['calle 49 12a79', 'calle 49 # 12a-79'],
    ['calle 49 numero 12a guion 79', 'calle 49 # 12a-79'],
    ['caye 12 con karrera 10', 'calle 12 con carrera 10'],
  ])('«%s» se lee como «%s»', (escrita, esperada) => {
    expect(nucleo(escrita)).toBe(esperada);
  });

  it.each([
    'casa 12 # 3', 'cada 15 minutos', 'lote 12 - 3', 'torre 2 apto 301', 'Manzana C 5 casa 3', 'caja 12 - 4', 'taxi 2 # 3',
    'carro 12 34', 'tengo 2 maletas', 'cancha 2 con 3', 'vale 12 - 3', 'camino 3 - 2', 'tramo 2 - 3', 'barrio 12 de octubre',
  ])('«%s» no es una vía', (texto) => {
    expect(nucleo(texto)).toBeNull();
  });

  it('si se parece igual a calle y a carrera, no se adivina', () => {
    expect(nucleo('care 12 # 10-20')).toBeNull();
  });

  it('no daña la letra con número de OpenStreetMap', () => {
    expect(nucleo('Carrera 11A1 # 5-10')).toBe('carrera 11a1 # 5-10');
  });
});

describe('placa cuando el mapa no une las dos vías', () => {
  /*
   * La calle 49 va de oeste a este; la carrera 12 la cruza en el origen. La
   * carrera 12A sube desde el sur y se acaba 100 m antes de la calle, a 80 m
   * al este de la 12. La 12C queda a 900 m: no es «le falta un pedazo».
   */
  const LNG = 1 / (111_320 * Math.cos((5.75 * Math.PI) / 180));
  const LAT = 1 / 110_540;
  const p = (este: number, norte: number): [number, number] => [5.75 + norte * LAT, -72.9 + este * LNG];
  const mapa = new Callejero(
    {
      vias: [
        { id: 1, nombre: 'Calle 49', g: [p(0, 0), p(100, 0), p(200, 0), p(300, 0)] },
        { id: 2, nombre: 'Carrera 12', g: [p(0, -200), p(0, 0), p(0, 200)] },
        { id: 3, nombre: 'Carrera 12A', g: [p(80, -300), p(80, -100)] },
        { id: 4, nombre: 'Carrera 12C', g: [p(150, -1200), p(150, -900)] },
      ],
    },
    () => true,
  );
  const este = (lng: number) => (lng + 72.9) / LNG;

  it('prolonga la vía que cruza y camina la puerta alejándose de la anterior', () => {
    const r = mapa.ubicar('Calle 49 # 12A-79');
    expect(r?.exacta).toBe(false);
    expect(r?.como).toBe('placa');
    expect(este(r!.point.lng)).toBeCloseTo(80 + 79, 0);
    expect(r!.point.lat).toBeCloseTo(5.75, 5);
  });

  it('si la vía que cruza queda demasiado lejos, no se prolonga: se mide desde la del mismo número', () => {
    const r = mapa.ubicar('Calle 49 # 12C-10');
    expect(r?.formatted).toContain('medida desde la carrera 12');
    expect(r?.formatted).not.toContain('llegaría');
  });

  it('sin letra y sin cruce en el mapa, no se inventa nada', () => {
    expect(mapa.ubicar('Calle 49 # 30-10')).toBeNull();
  });

  it('si la vía que cruza no existe, se mide desde la del mismo número', () => {
    const r = mapa.ubicar('Calle 49 # 12B-30');
    expect(r?.exacta).toBe(false);
    expect(r?.formatted).toContain('medida desde la carrera 12');
  });
});
