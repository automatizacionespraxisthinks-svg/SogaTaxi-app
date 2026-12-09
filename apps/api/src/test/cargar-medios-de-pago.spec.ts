import { describe, expect, it } from 'vitest';
import { decidirCapacidades } from '../cli/cargar-medios-de-pago';

/** La carga de medios de pago y servicios desde Autocab (09/12/2026): sobre todo, qué NO toca. */
describe('cargar medios de pago y servicios', () => {
  const conductores = new Map([
    ['100', { id: 'a', capacidades: [] as string[], eliminado: false }],
    ['200', { id: 'b', capacidades: ['daviplata'], eliminado: false }],
    ['300', { id: 'c', capacidades: ['mascotas'], eliminado: false }],
    ['400', { id: 'd', capacidades: [], eliminado: true }],
    ['viejo', { id: 'a', capacidades: [], eliminado: false }],
  ]);

  it('a quien no tiene nada le carga medios y servicios', () => {
    const { cambios, informe } = decidirCapacidades([{ codigo: '100', medios: ['nequi', 'llave'], servicios: ['mascotas', 'cables'] }], conductores);
    expect(cambios).toEqual([{ id: 'a', capacidades: ['nequi', 'llave', 'mascotas', 'cables'], aceptaPagoElectronico: true }]);
    expect(informe.porCapacidad).toEqual({ nequi: 1, llave: 1, mascotas: 1, cables: 1 });
  });

  it('los medios y los servicios se deciden por separado: no pisa lo que la oficina ya marcó', () => {
    const { cambios, informe } = decidirCapacidades(
      [
        { codigo: '200', medios: ['nequi'], servicios: ['licorera'] },
        { codigo: '300', medios: ['nequi'], servicios: ['cables'] },
      ],
      conductores,
    );
    expect(cambios).toEqual([
      { id: 'b', capacidades: ['daviplata', 'licorera'], aceptaPagoElectronico: true },
      { id: 'c', capacidades: ['nequi', 'mascotas'], aceptaPagoElectronico: true },
    ]);
    expect(informe.medios).toEqual({ cargados: 1, yaTenian: 1 });
    expect(informe.servicios).toEqual({ cargados: 1, yaTenian: 1 });
  });

  it('solo servicios: la marca de pago electrónico queda en falso', () => {
    const { cambios } = decidirCapacidades([{ codigo: '100', servicios: ['licorera'] }], conductores);
    expect(cambios).toEqual([{ id: 'a', capacidades: ['licorera'], aceptaPagoElectronico: false }]);
  });

  it('no toca eliminados, cuenta los códigos que no existen y no repite al del código viejo', () => {
    const { cambios, informe } = decidirCapacidades(
      [
        { codigo: '400', medios: ['nequi'] },
        { codigo: '999', medios: ['nequi'] },
        { codigo: '100', medios: ['nequi'] },
        { codigo: 'viejo', medios: ['nequi'] },
      ],
      conductores,
    );
    expect(cambios).toHaveLength(1);
    expect(informe).toMatchObject({ eliminados: 1, noEncontrados: 1, actualizados: 1 });
  });

  it('ignora lo que no conoce', () => {
    expect(decidirCapacidades([{ codigo: '100', medios: ['bitcoin'], servicios: ['otra'] }], conductores).cambios).toEqual([]);
  });
});
