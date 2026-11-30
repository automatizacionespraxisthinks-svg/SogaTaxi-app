import { describe, expect, it } from 'vitest';
import { mismoSitioEscrito, textoMasCompleto, unirIndicaciones } from '../modules/rides/rides.service';

/**
 * Una corrección de la dirección no le quita al conductor nada de lo que el
 * cliente ya había dicho (30/11/2026).
 */
describe('corrección de la dirección', () => {
  it('reconoce el mismo sitio escrito de otra forma', () => {
    expect(mismoSitioEscrito('Calle 10 #20-15, Centro', 'Calle 10 #20-15, Centro, Sogamoso. El cliente indica: frente a la panadería')).toBe(true);
    expect(mismoSitioEscrito('kra 11 n° 14-20', 'Carrera 11 # 14-20')).toBe(true);
    expect(mismoSitioEscrito('la terminal', 'la terminal')).toBe(true);
    expect(mismoSitioEscrito('calle 12 # 10-30', 'Carrera 11 # 14-20')).toBe(false);
    expect(mismoSitioEscrito('esquina de la alcaldía', 'calle 10')).toBe(false);
    // Otra puerta u otra vía, aunque el texto se parezca.
    expect(mismoSitioEscrito('cra 11 # 14-2', 'cra 11 # 14-20')).toBe(false);
    expect(mismoSitioEscrito('calle 1', 'calle 12 # 10-30')).toBe(false);
    expect(mismoSitioEscrito('carrera 11', 'Carrera 11 # 14-20, barrio Centro')).toBe(true);
    // Lo que reenvía n8n de una ubicación compartida.
    expect(mismoSitioEscrito('Calle 10 #20-15, Centro', 'Plaza de la Villa. Cerca de Calle 10 #20-15, Centro, Sogamoso')).toBe(true);
    expect(mismoSitioEscrito('ubicación compartida', 'Ubicación compartida por WhatsApp (guiarse por el mapa)')).toBe(true);
  });

  it('se queda con el texto que dice más', () => {
    const largo = 'Calle 10 #20-15, Centro. El cliente indica: frente a la panadería';
    expect(textoMasCompleto(largo, 'Calle 10 #20-15, Centro')).toBe(largo);
    expect(textoMasCompleto('cra 11 # 14-20', 'Carrera 11 # 14-20 apto 302')).toBe('Carrera 11 # 14-20 apto 302');
    expect(textoMasCompleto('la terminal', '')).toBe('la terminal');
  });

  it('suma las indicaciones sin repetirlas', () => {
    expect(unirIndicaciones('Portón verde', 'Frente a la panadería')).toBe('Portón verde. Frente a la panadería');
    expect(unirIndicaciones('Portón verde.', 'frente a la panadería')).toBe('Portón verde. frente a la panadería');
    expect(unirIndicaciones('Portón verde', 'portón verde')).toBe('Portón verde');
    expect(unirIndicaciones('Al lado de la taquilla 5', 'Portón azul, al lado de la taquilla 5')).toBe('Portón azul, al lado de la taquilla 5');
    expect(unirIndicaciones(null, 'Segundo piso')).toBe('Segundo piso');
    expect(unirIndicaciones('Segundo piso', undefined)).toBe('Segundo piso');
    expect(unirIndicaciones(null, '  ')).toBeNull();
  });
});
