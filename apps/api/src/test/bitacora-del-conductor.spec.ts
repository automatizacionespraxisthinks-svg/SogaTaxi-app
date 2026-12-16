import { describe, expect, it } from 'vitest';
import { cambioParaLaBitacora } from '../modules/fleet/fleet-admin.service';

/** La bitácora no se borra: los datos de la persona no pueden quedar en ella (16/12/2026). */
const FICHA: Record<string, unknown> = {
  code: '900',
  name: 'Conductor De Prueba',
  active: true,
  phone: '+573001112233',
  address: 'Calle 1 # 2-3',
  birthDate: '1980-01-01',
  emergencyName: 'Contacto',
  emergencyPhone: '+573004445566',
  licenseNumber: 'LIC-123',
  licenseCategory: 'C1',
  licenseRestriction: 'Lentes',
  licenseExpiresOn: '2027-01-01',
  extra: { rh: 'O+', talla: 'M' },
};

describe('cambioParaLaBitacora', () => {
  it('ningún dato de la persona sale con su valor', () => {
    const despues = { ...FICHA, phone: '+573009998877', licenseNumber: 'LIC-999', extra: { rh: 'A-', talla: 'M' } };
    const texto = JSON.stringify(cambioParaLaBitacora(FICHA, despues));
    for (const dato of ['+573', 'Calle 1', '1980', 'Contacto', 'LIC-', 'C1', 'Lentes', 'O+', 'A-']) expect(texto).not.toContain(dato);
  });

  it('dice qué cambió, qué se puso y qué se quitó', () => {
    const despues = { ...FICHA, phone: '+573009998877', address: null, extra: { rh: 'O+', talla: 'L', casco: '7' } };
    const { before, after } = cambioParaLaBitacora(FICHA, despues);
    expect([before.phone, after.phone]).toEqual(['registrado', 'cambiado']);
    expect([before.address, after.address]).toEqual(['registrado', null]);
    expect([before.licenseNumber, after.licenseNumber]).toEqual(['registrado', 'registrado']);
    expect(before.extra).toEqual({ rh: 'registrado', talla: 'registrado', casco: null });
    expect(after.extra).toEqual({ rh: 'registrado', talla: 'cambiado', casco: 'registrado' });
  });

  it('lo que no es de la persona queda como estaba, y el vencimiento de la licencia también', () => {
    const { before, after } = cambioParaLaBitacora(FICHA, { ...FICHA, name: 'Otro Nombre', licenseExpiresOn: '2028-01-01' });
    expect([before.name, after.name]).toEqual(['Conductor De Prueba', 'Otro Nombre']);
    expect([before.licenseExpiresOn, after.licenseExpiresOn]).toEqual(['2027-01-01', '2028-01-01']);
  });
});
