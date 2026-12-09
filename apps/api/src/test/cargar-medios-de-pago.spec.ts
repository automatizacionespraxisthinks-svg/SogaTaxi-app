import { describe, expect, it } from 'vitest';
import { decidirMedios } from '../cli/cargar-medios-de-pago';

/** La carga de medios de pago desde Autocab (09/12/2026): sobre todo, qué NO toca. */
describe('cargar medios de pago', () => {
  const conductores = new Map([
    ['100', { id: 'a', capacidades: [] as string[], eliminado: false }],
    ['200', { id: 'b', capacidades: ['daviplata'], eliminado: false }],
    ['300', { id: 'c', capacidades: ['mascotas'], eliminado: false }],
    ['400', { id: 'd', capacidades: [], eliminado: true }],
    ['viejo', { id: 'a', capacidades: [], eliminado: false }],
  ]);

  it('carga a quien no tiene ningún medio y conserva sus servicios', () => {
    const { cambios, informe } = decidirMedios(
      [
        { codigo: '100', medios: ['nequi', 'llave'] },
        { codigo: '300', medios: ['nequi'] },
      ],
      conductores,
    );
    expect(cambios).toEqual([
      { id: 'a', capacidades: ['nequi', 'llave'] },
      { id: 'c', capacidades: ['nequi', 'mascotas'] },
    ]);
    expect(informe.porMedio).toEqual({ nequi: 2, llave: 1 });
  });

  it('no pisa lo que la oficina ya marcó, no toca eliminados y cuenta los códigos que no existen', () => {
    const { cambios, informe } = decidirMedios(
      [
        { codigo: '200', medios: ['nequi'] },
        { codigo: '400', medios: ['nequi'] },
        { codigo: '999', medios: ['nequi'] },
      ],
      conductores,
    );
    expect(cambios).toEqual([]);
    expect(informe).toMatchObject({ yaTenian: 1, eliminados: 1, noEncontrados: 1, cargados: 0 });
  });

  it('el mismo conductor por su código viejo y el nuevo se carga una sola vez', () => {
    const { cambios } = decidirMedios(
      [
        { codigo: '100', medios: ['nequi'] },
        { codigo: 'viejo', medios: ['nequi'] },
      ],
      conductores,
    );
    expect(cambios).toHaveLength(1);
  });

  it('ignora lo que no es un medio de pago', () => {
    const { cambios } = decidirMedios([{ codigo: '100', medios: ['mascotas', 'otra'] }], conductores);
    expect(cambios).toEqual([]);
  });
});
