import { describe, expect, it } from 'vitest';
import { cancelacionCuenta, cuandoPuedePedir } from '@tax/shared';

const PEDIDO = new Date('2026-12-27T15:00:00Z');
const a = (min: number) => new Date(PEDIDO.getTime() + min * 60_000);
const v = { por: 'customer', code: null, pedidoEn: PEDIDO, llegoEn: null, cerradoEn: a(3) };

describe('cancelaciones que se le cuentan al cliente', () => {
  it('cancelar pronto cuenta, con taxi o sin él', () => {
    expect(cancelacionCuenta(v)).toBe(true);
    expect(cancelacionCuenta({ ...v, cerradoEn: a(9.9) })).toBe(true);
  });
  it('si lleva diez minutos esperando y no ha llegado, no cuenta', () => {
    expect(cancelacionCuenta({ ...v, cerradoEn: a(10) })).toBe(false);
  });
  it('con el taxi en la puerta cuenta siempre', () => {
    expect(cancelacionCuenta({ ...v, llegoEn: a(12), cerradoEn: a(15) })).toBe(true);
  });
  it('del conductor, solo que no salió', () => {
    expect(cancelacionCuenta({ ...v, por: 'driver', code: 'cliente_no_aparece', llegoEn: a(12), cerradoEn: a(20) })).toBe(true);
    expect(cancelacionCuenta({ ...v, por: 'driver', code: 'vehiculo_varado' })).toBe(false);
  });
  it('lo que cierran la oficina o el sistema no es cosa suya', () => {
    for (const por of ['operator', 'system', null]) expect(cancelacionCuenta({ ...v, por })).toBe(false);
  });
});

describe('cuándo puede volver a pedir', () => {
  const texto = (iso: string, ahora: string) => cuandoPuedePedir(new Date(iso), new Date(ahora)).replace(/[\u00a0\u202f]/g, ' ');
  it('dice hoy o mañana según la fecha de Colombia', () => {
    expect(texto('2026-12-27T20:40:00Z', '2026-12-27T08:40:00Z')).toBe('hoy a las 3:40 p. m.');
    // Diez de la noche en Colombia ya es otro día en UTC.
    expect(texto('2026-12-28T15:00:00Z', '2026-12-28T03:00:00Z')).toBe('mañana a las 10:00 a. m.');
    expect(texto('2026-12-28T06:05:00Z', '2026-12-27T18:05:00Z')).toBe('mañana a la 1:05 a. m.');
    expect(texto('2026-12-28T15:05:00Z', '2026-12-28T06:00:00Z')).toBe('hoy a las 10:05 a. m.');
  });
});
