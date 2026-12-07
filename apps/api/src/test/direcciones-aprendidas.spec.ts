import { describe, expect, it } from 'vitest';
import { claveDeDireccion, puntoAprendido, puntoDeLaRecogida, type Recogida } from '../modules/rides/direcciones-aprendidas';

/**
 * Direcciones aprendidas de los conductores (05/12/2026): un punto mal
 * aprendido mandaría taxis al sitio equivocado una y otra vez, así que se
 * prueba sobre todo cuándo NO se aprende.
 */

const CASA = { lat: 5.7148, lng: -72.9279 };
/** A unos 20 m de la casa: otra recogida en el mismo sitio. */
const AL_LADO = { lat: 5.71495, lng: -72.92782 };
/** A unos 330 m: otro sitio. */
const LEJOS = { lat: 5.7178, lng: -72.9279 };

const r = (texto: string, punto = CASA, customerId = 'c1'): Recogida => ({ clave: claveDeDireccion(texto).clave, customerId, punto });

describe('direcciones aprendidas', () => {
  it('con dos recogidas en el mismo sitio, la dirección queda aprendida', () => {
    const aprendida = puntoAprendido([r('Manzana C casa 4 El Recreo'), r('manzana c casa 4, el recreo', AL_LADO)], 'MANZANA C CASA 4 EL RECREO', 'c1');
    expect(aprendida?.veces).toBe(2);
    expect(aprendida!.point.lat).toBeCloseTo((CASA.lat + AL_LADO.lat) / 2, 6);
  });

  it('una sola recogida no basta', () => {
    expect(puntoAprendido([r('Manzana C casa 4 El Recreo')], 'Manzana C casa 4 El Recreo', 'c1')).toBeNull();
  });

  it('si las recogidas no coinciden, no se aprende nada', () => {
    const texto = 'Manzana C casa 4 El Recreo';
    expect(puntoAprendido([r(texto), r(texto, LEJOS)], texto, 'c1')).toBeNull();
    // Dos aquí y dos allá: tampoco hay mayoría.
    expect(puntoAprendido([r(texto), r(texto, AL_LADO), r(texto, LEJOS), r(texto, LEJOS)], texto, 'c1')).toBeNull();
    // Tres aquí y una allá: gana la mayoría.
    expect(puntoAprendido([r(texto), r(texto, AL_LADO), r(texto), r(texto, LEJOS)], texto, 'c1')?.veces).toBe(3);
  });

  it('sin nomenclatura, solo para el mismo cliente: «mi casa» de uno no es la de otro', () => {
    const recogidas = [r('donde la señora Rosa'), r('donde la señora Rosa', AL_LADO)];
    expect(puntoAprendido(recogidas, 'donde la señora Rosa', 'c1')).not.toBeNull();
    expect(puntoAprendido(recogidas, 'donde la señora Rosa', 'c2')).toBeNull();
    expect(puntoAprendido(recogidas, 'donde la señora Rosa', null)).toBeNull();
  });

  it('con nomenclatura, vale para cualquier cliente y para cualquier forma de escribirla', () => {
    const recogidas = [r('Calle 13 # 10-25', CASA, 'c1'), r('cll 13 no 10-25 frente al parque', AL_LADO, 'c2')];
    expect(puntoAprendido(recogidas, 'calle 13 #10 - 25', 'c3')?.veces).toBe(2);
    expect(puntoAprendido(recogidas, 'calle 13 #10 - 25', null)?.veces).toBe(2);
    // Otra puerta de la misma cuadra no es esta dirección.
    expect(puntoAprendido(recogidas, 'calle 13 # 10-60', null)).toBeNull();
  });

  it('un texto demasiado corto no identifica un sitio', () => {
    expect(puntoAprendido([r('casa'), r('casa', AL_LADO)], 'casa', 'c1')).toBeNull();
  });

  it('de cada carrera, «Llegué» y «A bordo» tienen que coincidir', () => {
    expect(puntoDeLaRecogida(CASA, AL_LADO)!.lat).toBeCloseTo((CASA.lat + AL_LADO.lat) / 2, 6);
    expect(puntoDeLaRecogida(CASA, LEJOS)).toBeNull();
    expect(puntoDeLaRecogida(null, CASA)).toEqual(CASA);
    expect(puntoDeLaRecogida(null, null)).toBeNull();
  });
});

describe('direcciones aprendidas: dos conductores distintos (07/12/2026)', () => {
  const de = (conductorId: string, punto = CASA): Recogida => ({ ...r('calle 13 # 10-25', punto), conductorId });

  it('dos recogidas del mismo conductor no enseñan nada: puede ser una prueba desde su casa', () => {
    expect(puntoAprendido([de('d1'), de('d1', AL_LADO)], 'calle 13 # 10-25', null)).toBeNull();
  });

  it('con dos conductores distintos en el mismo sitio sí se aprende', () => {
    expect(puntoAprendido([de('d1'), de('d2', AL_LADO)], 'calle 13 # 10-25', null)?.veces).toBe(2);
  });
});
