import { describe, expect, it } from 'vitest';
import { yaPaso } from '../modules/rides/driver-rides.controller';

/*
 * El celular reintenta una etapa cuando se le cae la señal: si la primera vez
 * llegó, la segunda no es un error.
 */
describe('una etapa que ya estaba dada', () => {
  it('la misma etapa repetida ya pasó', () => {
    expect(yaPaso('DRIVER_ARRIVED', 'DRIVER_ARRIVED')).toBe(true);
    expect(yaPaso('IN_PROGRESS', 'IN_PROGRESS')).toBe(true);
    expect(yaPaso('COMPLETED', 'COMPLETED')).toBe(true);
  });

  it('una etapa anterior a la que va la carrera también', () => {
    expect(yaPaso('IN_PROGRESS', 'DRIVER_ARRIVED')).toBe(true);
    expect(yaPaso('COMPLETED', 'IN_PROGRESS')).toBe(true);
  });

  it('la que sigue todavía no: esa sí se da', () => {
    expect(yaPaso('ASSIGNED', 'DRIVER_ARRIVED')).toBe(false);
    expect(yaPaso('DRIVER_ARRIVED', 'IN_PROGRESS')).toBe(false);
    expect(yaPaso('IN_PROGRESS', 'COMPLETED')).toBe(false);
  });

  it('una carrera cancelada o relanzada no cuenta como etapa dada', () => {
    expect(yaPaso('CANCELLED', 'DRIVER_ARRIVED')).toBe(false);
    expect(yaPaso('NOTIFIED', 'COMPLETED')).toBe(false);
  });
});
