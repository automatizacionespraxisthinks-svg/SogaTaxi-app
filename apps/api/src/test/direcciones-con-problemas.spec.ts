import { describe, expect, it } from 'vitest';
import { queEnsenaLaRecogida, queHacerEnElRegistro } from '../modules/rides/direcciones-con-problemas';
import { estabaDetenido } from '../modules/rides/direcciones-aprendidas';

/**
 * El registro de direcciones con problemas (11/12/2026, estándar §6): qué se
 * anota, qué sale de la lista y qué no pasa por ella.
 */
describe('qué se hace en el registro con una dirección recién ubicada', () => {
  it('una aproximada o en duda se anota', () => {
    expect(queHacerEnElRegistro('Calle 13 # 10-25', 'aproximada')).toMatchObject({ accion: 'anotar', conNomenclatura: true });
    expect(queHacerEnElRegistro('Edificio Los Arrayanes', 'en_duda')).toMatchObject({ accion: 'anotar', conNomenclatura: false });
  });

  it('una precisa no se anota: si estaba en la lista, sale', () => {
    expect(queHacerEnElRegistro('Calle 13 # 10-25', 'verificada')).toMatchObject({ accion: 'resolver' });
    expect(queHacerEnElRegistro('Calle 13 # 10-25', 'confiable')).toMatchObject({ accion: 'resolver' });
  });

  it('la ubicación compartida no dice nada de la dirección escrita', () => {
    expect(queHacerEnElRegistro('Calle 13 # 10-25', 'exacta')).toEqual({ accion: 'nada' });
  });

  it('la misma dirección escrita de varias maneras es una sola fila', () => {
    const claves = ['Calle 13 # 10-25', 'cll 13 No 10 - 25', 'CALLE 13 #10-25 casa azul'].map((t) => {
      const que = queHacerEnElRegistro(t, 'aproximada');
      return que.accion === 'nada' ? null : que.clave;
    });
    expect(new Set(claves).size).toBe(1);
    expect(claves[0]).toBeTruthy();
  });

  it('«sur» hace otra dirección', () => {
    const sin = queHacerEnElRegistro('Calle 13 # 10-25', 'aproximada');
    const sur = queHacerEnElRegistro('Calle 13 sur # 10-25', 'aproximada');
    expect(sin.accion !== 'nada' && sur.accion !== 'nada' && sin.clave !== sur.clave).toBe(true);
  });

  it('un texto que no identifica un sitio no se anota', () => {
    expect(queHacerEnElRegistro('casa', 'en_duda')).toEqual({ accion: 'nada' });
    expect(queHacerEnElRegistro('aquí', 'en_duda')).toEqual({ accion: 'nada' });
  });

  it('lo aprendido de un solo cliente no saca de la lista lo que escriben otros', () => {
    expect(queHacerEnElRegistro('donde la señora de la tienda', 'verificada', true)).toEqual({ accion: 'nada' });
    // Con nomenclatura la dirección es de la ciudad: sí sale.
    expect(queHacerEnElRegistro('Calle 13 # 10-25', 'verificada', true)).toMatchObject({ accion: 'resolver' });
    // Y un lugar del catálogo con ese nombre vale para todos.
    expect(queHacerEnElRegistro('donde la señora de la tienda', 'verificada')).toMatchObject({ accion: 'resolver' });
  });
});

describe('qué enseña una recogida real', () => {
  const PUNTO = { lat: 5.7148, lng: -72.9279 };
  /** Unos 20 m al norte. */
  const AL_LADO = { lat: 5.71498, lng: -72.9279 };
  /** Unos 220 m al norte. */
  const LEJOS = { lat: 5.7168, lng: -72.9279 };
  const base = { pickupSource: 'geocodificada', pickupNivel: 'confiable', pickup: PUNTO, llegoDetenido: true as boolean | null };

  it('donde el sistema no ubicó bien, el sitio de la recogida es una sugerencia', () => {
    expect(queEnsenaLaRecogida({ ...base, pickupNivel: 'aproximada', llegue: LEJOS, aBordo: LEJOS })).toMatchObject({ accion: 'sugerir', punto: LEJOS });
    expect(queEnsenaLaRecogida({ ...base, pickupSource: 'sin_ubicar', pickupNivel: 'en_duda', llegue: LEJOS, aBordo: LEJOS })).toMatchObject({ accion: 'sugerir' });
  });

  it('una dirección precisa con la recogida a más de 150 m queda señalada', () => {
    expect(queEnsenaLaRecogida({ ...base, llegue: LEJOS, aBordo: LEJOS })).toMatchObject({ accion: 'lejos', punto: LEJOS });
    expect(queEnsenaLaRecogida({ ...base, pickupNivel: 'verificada', llegue: LEJOS, aBordo: LEJOS })).toMatchObject({ accion: 'lejos' });
  });

  it('si se recogió donde decía el punto, nada', () => {
    expect(queEnsenaLaRecogida({ ...base, llegue: AL_LADO, aBordo: PUNTO })).toEqual({ accion: 'nada' });
  });

  it('un «Llegué» marcado andando no enseña nada; si no se sabe, sí cuenta', () => {
    expect(queEnsenaLaRecogida({ ...base, llegoDetenido: false, llegue: LEJOS, aBordo: LEJOS })).toEqual({ accion: 'nada' });
    expect(queEnsenaLaRecogida({ ...base, llegoDetenido: null, llegue: LEJOS, aBordo: LEJOS })).toMatchObject({ accion: 'lejos' });
  });

  it('hacen falta las dos marcas, y que coincidan', () => {
    expect(queEnsenaLaRecogida({ ...base, llegue: null, aBordo: LEJOS })).toEqual({ accion: 'nada' });
    expect(queEnsenaLaRecogida({ ...base, llegue: PUNTO, aBordo: LEJOS })).toEqual({ accion: 'nada' });
  });

  it('la ubicación del cliente y los lugares del catálogo no se vigilan por aquí', () => {
    expect(queEnsenaLaRecogida({ ...base, pickupSource: 'compartida', pickupNivel: 'exacta', llegue: LEJOS, aBordo: LEJOS })).toEqual({ accion: 'nada' });
    expect(queEnsenaLaRecogida({ ...base, pickupSource: 'catalogo', pickupNivel: 'verificada', llegue: LEJOS, aBordo: LEJOS })).toEqual({ accion: 'nada' });
  });
});

describe('si el taxi estaba detenido al marcar «Llegué»', () => {
  const MARCA = { lat: 5.7148, lng: -72.9279 };
  it('con sus últimas posiciones junto a la marca, sí', () => {
    expect(estabaDetenido(MARCA, [{ lat: 5.71482, lng: -72.9279 }, { lat: 5.71475, lng: -72.92792 }])).toBe(true);
  });
  it('si venía andando, no', () => {
    expect(estabaDetenido(MARCA, [{ lat: 5.71482, lng: -72.9279 }, { lat: 5.7154, lng: -72.9279 }])).toBe(false);
  });
  it('sin posiciones o sin marca, no se sabe', () => {
    expect(estabaDetenido(MARCA, [])).toBeNull();
    expect(estabaDetenido(undefined, [MARCA])).toBeNull();
  });
});
