import { describe, expect, it } from 'vitest';
import { dentroDelMunicipio } from '../db/limite-municipal';
import { centroDelPueblo, esMunicipioVecino, municipioVecinoDe, puebloDe, puebloNombrado } from '../db/municipios-vecinos';
import { claveDeDireccion, enSuMunicipio } from '../modules/rides/direcciones-aprendidas';

/**
 * Nobsa, Nazareth y Firavitoba (pieza 6, 11/12/2026): allí también se recoge.
 * Los puntos son las plazas de cada pueblo, tomadas del mapa, no del límite.
 */
const PLAZA_DE_NOBSA = { lat: 5.7697, lng: -72.9401 };
const PLAZA_DE_FIRAVITOBA = { lat: 5.6689, lng: -72.9936 };
const NAZARETH = { lat: 5.7682, lng: -72.8965 };
const PLAZA_DE_SOGAMOSO = { lat: 5.7148, lng: -72.9279 };
const TIBASOSA = { lat: 5.7472, lng: -72.9997 };
const DUITAMA = { lat: 5.8245, lng: -73.0341 };
const MONGUI = { lat: 5.7236, lng: -72.8492 };

describe('los municipios vecinos donde se recoge', () => {
  it('Nobsa y Firavitoba entran; Nazareth es de Nobsa', () => {
    expect(municipioVecinoDe(PLAZA_DE_NOBSA)).toBe('Nobsa');
    expect(municipioVecinoDe(PLAZA_DE_FIRAVITOBA)).toBe('Firavitoba');
    expect(municipioVecinoDe(NAZARETH)).toBe('Nobsa');
    expect(puebloDe(NAZARETH)).toBe('Nazareth');
    expect(puebloDe(PLAZA_DE_NOBSA)).toBe('Nobsa');
  });

  it('los demás municipios no, y Sogamoso tampoco es «vecino»', () => {
    for (const p of [TIBASOSA, DUITAMA, MONGUI, PLAZA_DE_SOGAMOSO]) expect(municipioVecinoDe(p)).toBeNull();
    expect(dentroDelMunicipio(PLAZA_DE_SOGAMOSO)).toBe(true);
  });

  it('el centro de cada casco cae en su pueblo', () => {
    expect(puebloDe(centroDelPueblo('Nazareth'))).toBe('Nazareth');
    expect(municipioVecinoDe(centroDelPueblo('Nobsa'))).toBe('Nobsa');
    expect(municipioVecinoDe(centroDelPueblo('Firavitoba'))).toBe('Firavitoba');
  });

  it('reconoce el nombre del municipio como lo dice Google', () => {
    expect(esMunicipioVecino('Nobsa')).toBe('Nobsa');
    expect(esMunicipioVecino('FIRAVITOBA')).toBe('Firavitoba');
    expect(esMunicipioVecino('Tibasosa')).toBeNull();
    expect(esMunicipioVecino('Sogamoso')).toBeNull();
  });
});

describe('el pueblo que nombra una dirección', () => {
  it('lo reconoce y deja la dirección sin él', () => {
    expect(puebloNombrado('Calle 5 # 3-20 Nobsa')).toEqual({ pueblo: 'Nobsa', municipio: 'Nobsa', sinElPueblo: 'Calle 5 # 3-20' });
    expect(puebloNombrado('cra 4 # 6-12, en Firavitoba, Boyacá')).toMatchObject({ pueblo: 'Firavitoba', sinElPueblo: 'cra 4 # 6-12' });
    expect(puebloNombrado('Nazareth, frente a la iglesia')).toMatchObject({ pueblo: 'Nazareth', municipio: 'Nobsa', sinElPueblo: 'frente a la iglesia' });
    expect(puebloNombrado('parque principal del municipio de Nobsa')).toMatchObject({ pueblo: 'Nobsa', sinElPueblo: 'parque principal' });
    expect(puebloNombrado('calle 3 # 2-10 nazaret')).toMatchObject({ pueblo: 'Nazareth' });
  });

  it('una vía que va hacia allá, o un negocio con ese nombre, no es el pueblo', () => {
    expect(puebloNombrado('km 2 vía a Nobsa, frente a la bomba')).toBeNull();
    expect(puebloNombrado('salida a Firavitoba, casa azul')).toBeNull();
    expect(puebloNombrado('calle 11 # 20-15 frente al colegio Nazareth')).toBeNull();
    expect(puebloNombrado('paradero de la flota a Nobsa')).toBeNull();
    expect(puebloNombrado('calle 13 # 10-25')).toBeNull();
  });

  it('si también nombra a Sogamoso, manda Sogamoso', () => {
    expect(puebloNombrado('calle 5 # 3-20 Sogamoso, por la salida vieja de Nobsa')).toBeNull();
    expect(puebloNombrado('Sogamoso, barrio Nazareth')).toBeNull();
  });
});

describe('una dirección de un pueblo no se mezcla con la misma de Sogamoso', () => {
  it('la clave lleva el pueblo', () => {
    expect(claveDeDireccion('Calle 5 # 3-20').clave).toBe('calle 5 # 3-20');
    expect(claveDeDireccion('Calle 5 # 3-20 Nobsa')).toEqual({ clave: 'calle 5 # 3-20 (nobsa)', conNomenclatura: true });
    expect(claveDeDireccion('Cl 5 No. 3-20, Firavitoba').clave).toBe('calle 5 # 3-20 (firavitoba)');
    expect(claveDeDireccion('parque principal de Nobsa').clave).toMatch(/\(nobsa\)$/);
  });

  it('una recogida enseña solo si quedó en el municipio de la dirección', () => {
    expect(enSuMunicipio('calle 5 # 3-20', PLAZA_DE_SOGAMOSO)).toBe(true);
    expect(enSuMunicipio('calle 5 # 3-20', PLAZA_DE_NOBSA)).toBe(false);
    expect(enSuMunicipio('calle 5 # 3-20 Nobsa', PLAZA_DE_NOBSA)).toBe(true);
    expect(enSuMunicipio('calle 5 # 3-20 Nobsa', PLAZA_DE_SOGAMOSO)).toBe(false);
    expect(enSuMunicipio('calle 5 # 3-20 Nazareth', NAZARETH)).toBe(true);
    expect(enSuMunicipio('calle 5 # 3-20 Firavitoba', PLAZA_DE_NOBSA)).toBe(false);
  });
});
