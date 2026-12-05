import { describe, expect, it } from 'vitest';
import { cuadraDe, leerDireccion, leerEsquinaAbierta, leerSinTipoDeVia, leerVia, mismaVia, mismoCruce, normalizarDireccion, tieneNomenclatura } from '@tax/shared';
import { diferenciaConLaPedida, direccionDeResultados } from '../modules/pricing/geocoding.service';

/** Lo que se le pregunta a Google por cada forma de escribir. */
const nucleo = (texto: string) => leerDireccion(texto)?.nucleo;

describe('lectura de direcciones', () => {
  it('entiende todas las formas de escribir «carrera»', () => {
    for (const forma of ['carrera', 'Carrera', 'CRA', 'cra.', 'Cr', 'crr', 'KR', 'kr.', 'Kra', 'KRA.', 'krr', 'K', 'k.', 'carera', 'carrea', 'carrerra', 'karrera']) {
      expect(nucleo(`${forma} 11 # 14-20`), forma).toBe('carrera 11 # 14-20');
    }
    expect(nucleo('k11 #14-20')).toBe('carrera 11 # 14-20');
    expect(nucleo('Kra11#14-20')).toBe('carrera 11 # 14-20');
  });

  it('entiende todas las formas de escribir «calle»', () => {
    for (const forma of ['calle', 'CALLE', 'cl', 'Cl.', 'CLL', 'clle', 'call', 'cale', 'kalle', 'C', 'c.']) {
      expect(nucleo(`${forma} 12 # 10-30`), forma).toBe('calle 12 # 10-30');
    }
    expect(nucleo('cl12 #10-30')).toBe('calle 12 # 10-30');
  });

  it('entiende avenida calle y avenida carrera', () => {
    for (const forma of ['AK', 'Av Cra', 'Av. Carrera', 'avenida carrera']) expect(nucleo(`${forma} 11 # 14-20`), forma).toBe('avenida carrera 11 # 14-20');
    for (const forma of ['AC', 'Av Calle', 'avenida calle']) expect(nucleo(`${forma} 12 # 10-30`), forma).toBe('avenida calle 12 # 10-30');
  });

  it('entiende diagonal, transversal y circular', () => {
    for (const forma of ['diagonal', 'Diag', 'DG', 'dg.']) expect(nucleo(`${forma} 5 # 10-20`), forma).toBe('diagonal 5 # 10-20');
    for (const forma of ['transversal', 'Trans', 'Transv', 'TV', 'tv.', 'Tr', 'trv', 'tranversal']) expect(nucleo(`${forma} 3 # 2-15`), forma).toBe('transversal 3 # 2-15');
    expect(nucleo('cq 2 # 4-10')).toBe('circular 2 # 4-10');
  });

  it('entiende todas las formas del número', () => {
    for (const forma of ['#', '# ', 'No', 'No.', 'no.', 'N°', 'n°', 'Nº', 'Nro', 'nro.', 'Num', 'número', 'N.', 'n']) {
      expect(nucleo(`Cra 11 ${forma} 14-20`), forma).toBe('carrera 11 # 14-20');
    }
    expect(nucleo('cra 11 14-20')).toBe('carrera 11 # 14-20');
    expect(nucleo('cra 11 # 14 - 20')).toBe('carrera 11 # 14-20');
    expect(nucleo('cra 11 # 14 – 20')).toBe('carrera 11 # 14-20');
  });

  it('conserva letras, «bis» y sur o este', () => {
    expect(leerDireccion('Cra. 11A # 14B-20')).toMatchObject({ via: { tipo: 'carrera', numero: 11, letra: 'a' }, cruce: { numero: 14, letra: 'b' }, puerta: 20 });
    expect(nucleo('carrera 11 a # 14-20')).toBe('carrera 11a # 14-20');
    expect(nucleo('Calle 11 Bis # 20-14')).toBe('calle 11 bis # 20-14');
    expect(nucleo('calle 11 bis a # 20-14')).toBe('calle 11a bis # 20-14');
    expect(nucleo('Calle 12 Sur # 10-30')).toBe('calle 12 # 10-30 sur');
    expect(nucleo('Carrera 4 Este # 15-40')).toBe('carrera 4 # 15-40 este');
  });

  it('a Google solo le va la dirección: sin barrio, apartamento ni indicaciones', () => {
    expect(nucleo('Kra 11 N° 14-20, barrio Centro, apto 302')).toBe('carrera 11 # 14-20');
    expect(nucleo('Terminal de Transportes. Cra. 21 #24-18')).toBe('carrera 21 # 24-18');
    expect(nucleo('cll 12 # 10-30 casa esquinera de rejas verdes')).toBe('calle 12 # 10-30');
  });

  it('entiende una esquina escrita de cualquier forma', () => {
    for (const texto of ['calle 12 con carrera 10', 'cl 12 x kr 10', 'cll 12 y cra 10', 'Calle 12 & Carrera 10', 'calle 12 esquina con carrera 10', 'cl 12 esq kra 10']) {
      expect(nucleo(texto), texto).toBe('calle 12 con carrera 10');
    }
  });

  it('una letra sola solo es vía si le sigue un número', () => {
    expect(tieneNomenclatura('manzana C casa 4')).toBe(false);
    expect(tieneNomenclatura('torre k apartamento')).toBe(false);
    expect(normalizarDireccion('Av Libertadores')).toBe('avenida libertadores');
    expect(tieneNomenclatura('frente a la terminal')).toBe(false);
    expect(tieneNomenclatura('donde Don Pacho, casa 3')).toBe(false);
    expect(tieneNomenclatura('K 11 14-20')).toBe(true);
    expect(tieneNomenclatura('kra 11 n° 14-20')).toBe(true);
  });

  it('lee la vía de lo que devuelve Google', () => {
    expect(leerVia('Cra. 11A')).toEqual({ tipo: 'carrera', numero: 11, letra: 'a' });
    expect(leerVia('Cl. 11 Bis')).toEqual({ tipo: 'calle', numero: 11, bis: true });
    expect(leerVia('Tv. 3')).toEqual({ tipo: 'transversal', numero: 3 });
    expect(leerDireccion('Cl. 12 #10 30, Sogamoso, Boyacá, Colombia')).toMatchObject({ via: { tipo: 'calle', numero: 12 }, cruce: { numero: 10 }, puerta: 30 });
    expect(leerDireccion('Cra. 10 & Cl. 12, Sogamoso, Boyacá, Colombia')?.nucleo).toBe('carrera 10 con calle 12');
  });

  it('distingue vías con y sin letra', () => {
    expect(mismaVia({ tipo: 'carrera', numero: 11 }, { tipo: 'carrera', numero: 11, letra: 'a' })).toBe(false);
    expect(mismaVia({ tipo: 'carrera', numero: 11, letra: 'a' }, { tipo: 'carrera', numero: 11, letra: 'a' })).toBe(true);
    expect(mismaVia({ tipo: 'avenida carrera', numero: 10 }, { tipo: 'carrera', numero: 10 })).toBe(true);
    expect(mismaVia({ tipo: 'calle', numero: 11, bis: true }, { tipo: 'calle', numero: 11 })).toBe(false);
  });
});

describe('lo que devuelve Google tiene que ser lo que se pidió', () => {
  const pedida = (t: string) => leerDireccion(t)!;
  const hallada = (t: string) => leerDireccion(t);

  it('rechaza otra vía que cruza: el taxi iría a otra cuadra (casos reales de Google)', () => {
    expect(diferenciaConLaPedida(pedida('carrera 11a # 14-20'), hallada('Cra. 11a # 18-14, Sogamoso'))).toBe('otra vía que cruza');
    expect(diferenciaConLaPedida(pedida('carrera 11 # 14a-20'), hallada('Cra. 11 # 8-14, Sogamoso'))).toBe('otra vía que cruza');
  });

  it('rechaza la «c 12» que Google tomó por carrera', () => {
    expect(diferenciaConLaPedida(pedida('c 12 # 10-30'), hallada('Cra. 12 #10-30, Sogamoso'))).toBe('otra vía');
  });

  it('rechaza la misma vía que cruza con otra letra', () => {
    expect(diferenciaConLaPedida(pedida('carrera 11 # 14b-20'), hallada('Cra. 11 #14-20, Sogamoso'))).toBe('otra letra en la vía que cruza');
  });

  it('acepta la misma cuadra aunque Google dé la puerta de al lado', () => {
    expect(diferenciaConLaPedida(pedida('cra 11 # 14-20'), hallada('Cra. 11 #14-20, Sogamoso'))).toBeNull();
    expect(diferenciaConLaPedida(pedida('cra 11 # 14-20'), hallada('Cra. 11 #14-36, Sogamoso'))).toBeNull();
    expect(diferenciaConLaPedida(pedida('calle 12 # 10-30'), hallada('Cl. 12 #10 30, Sogamoso'))).toBeNull();
  });

  it('en una esquina exige las dos vías, en cualquier orden', () => {
    expect(diferenciaConLaPedida(pedida('calle 12 con carrera 10'), hallada('Cra. 10 & Cl. 12, Sogamoso'))).toBeNull();
    expect(diferenciaConLaPedida(pedida('calle 12 con carrera 10'), hallada('Cra. 10 & Cl. 13, Sogamoso'))).toBe('otra esquina');
  });
});

describe('casos difíciles: se respeta lo que escribió el cliente', () => {
  it('no parte los números: «cra 11-14-20» es la carrera 11 # 14-20', () => {
    expect(nucleo('cra 11-14-20')).toBe('carrera 11 # 14-20');
    expect(nucleo('Cra 11 - 14 - 20')).toBe('carrera 11 # 14-20');
    expect(nucleo('calle 5 numero 3 20')).toBe('calle 5 # 3-20');
  });

  it('«este» de una frase no es el punto cardinal', () => {
    expect(nucleo('Cra 11 # 14-20 este es el portón negro')).toBe('carrera 11 # 14-20');
    expect(nucleo('Calle 12 # 10-30 sur')).toBe('calle 12 # 10-30 sur');
    expect(nucleo('Cra 11 # 14-20 sur, barrio Magdalena')).toBe('carrera 11 # 14-20 sur');
  });

  it('no cambia nombres de barrios ni letras de manzana, torre o bloque', () => {
    expect(normalizarDireccion('Barrio Ave María casa 5')).toBe('barrio ave maria casa 5');
    for (const texto of ['Manzana C 5', 'Mz C casa 5', 'Manzana N 4 casa 2', 'Torre C 2', 'Bloque K 3', 'Casa C 4', 'Apto C 2']) {
      expect(tieneNomenclatura(texto), texto).toBe(false);
    }
    expect(nucleo('Torre C 2 apto 301, Cra 11 # 14-20')).toBe('carrera 11 # 14-20');
    expect(nucleo('Bloque C 2 y cra 11 # 14-20')).toBe('carrera 11 # 14-20');
  });

  it('con número de puerta manda la dirección, aunque el texto nombre otras cosas', () => {
    expect(nucleo('Hotel Sogamoso Real, Cra 10 No. 14-20')).toBe('carrera 10 # 14-20');
    expect(nucleo('Cra 11 # 14-20 cel 3101234567')).toBe('carrera 11 # 14-20');
    expect(nucleo('Carrera 11 #14-20 y 14-22')).toBe('carrera 11 # 14-20');
  });

  it('entiende «calle 12 con 10» y «entre calles 14 y 15»', () => {
    expect(nucleo('Calle 12 con 10')).toBe('calle 12 con carrera 10');
    expect(nucleo('carrera 11 con la 14')).toBe('carrera 11 con calle 14');
    expect(nucleo('Carrera 11 entre calles 14 y 15')).toBe('carrera 11 con calle 14');
    expect(nucleo('cra 11 entre cll 14 y cll 15')).toBe('carrera 11 con calle 14');
  });

  it('lo que no se puede saber no se adivina', () => {
    expect(leerDireccion('Estoy en la 11 con 14')).toBeNull();
    expect(leerDireccion('Diagonal 3 con 2')).toBeNull();
    expect(leerDireccion('No sé la dirección, estoy en el parque')).toBeNull();
  });
});

describe('esquinas: Google tiene que devolver la misma esquina', () => {
  const pedida = (t: string) => leerDireccion(t)!;
  const hallada = (t: string) => leerDireccion(t);

  it('si contesta con una puerta, tiene que estar en esa esquina', () => {
    expect(diferenciaConLaPedida(pedida('calle 12 con carrera 10'), hallada('Cl. 12 #10-02, Sogamoso'))).toBeNull();
    expect(diferenciaConLaPedida(pedida('calle 12 con carrera 10'), hallada('Cra. 10 #12-05, Sogamoso'))).toBeNull();
    expect(diferenciaConLaPedida(pedida('calle 12 con carrera 10'), hallada('Cl. 15 #3-20, Sogamoso'))).toBe('otra esquina');
    expect(diferenciaConLaPedida(pedida('calle 12 con carrera 10'), hallada('Cl. 12 #11-02, Sogamoso'))).toBe('otra esquina');
  });

  it('si pidió una puerta y Google da la esquina de esa cuadra, vale', () => {
    expect(diferenciaConLaPedida(pedida('cra 11 # 14-20'), hallada('Cra. 11 & Cl. 14, Sogamoso'))).toBeNull();
    expect(diferenciaConLaPedida(pedida('cra 11 # 14-20'), hallada('Cra. 11 & Cl. 18, Sogamoso'))).toBe('otra vía que cruza');
  });
});

describe('sur y este', () => {
  it('la Calle 12 Sur no es la Calle 12', () => {
    expect(mismaVia({ tipo: 'calle', numero: 12 }, { tipo: 'calle', numero: 12, cardinal: 'sur' })).toBe(false);
    expect(mismaVia({ tipo: 'calle', numero: 12, cardinal: 'sur' }, { tipo: 'calle', numero: 12, cardinal: 'sur' })).toBe(true);
    // Google a veces no dice el «sur»: no se rechaza por eso.
    expect(mismaVia({ tipo: 'calle', numero: 12, cardinal: 'sur' }, { tipo: 'calle', numero: 12 })).toBe(true);
  });
});

/*
 * 02/12/2026: el «bis» de la vía que cruza se reconocía pero se botaba, y
 * «Calle 19 # 17 bis-15» se ubicaba en la 17, a media cuadra.
 */
describe('el «bis» de la vía que cruza', () => {
  it('se lee, y va en lo que se le pregunta a Google', () => {
    expect(leerDireccion('Calle 19 # 17 bis-15')).toMatchObject({ via: { tipo: 'calle', numero: 19 }, cruce: { numero: 17, bis: true }, puerta: 15 });
    expect(nucleo('Calle 19 # 17 bis-15')).toBe('calle 19 # 17 bis-15');
    expect(nucleo('cll 19 No. 17Bis - 15')).toBe('calle 19 # 17 bis-15');
    expect(nucleo('Calle 19 # 17A bis-15')).toBe('calle 19 # 17a bis-15');
    expect(nucleo('Calle 19 bis # 17 bis-15 sur')).toBe('calle 19 bis # 17 bis-15 sur');
    expect(leerDireccion('Cl. 19 #17 Bis-15, Sogamoso, Boyacá, Colombia')?.cruce).toEqual({ numero: 17, bis: true });
  });

  it('sin «bis» se lee igual que antes', () => {
    expect(leerDireccion('Calle 19 # 17-15')?.cruce).toEqual({ numero: 17 });
    expect(leerDireccion('Cra. 11A # 14B-20')?.cruce).toEqual({ numero: 14, letra: 'b' });
    expect(nucleo('Calle 12 # 10-30 sur')).toBe('calle 12 # 10-30 sur');
    // «b» de «bis» no es la letra del cruce.
    expect(leerDireccion('Calle 19 # 17bis-15')?.cruce).toEqual({ numero: 17, bis: true });
  });

  it('la 17 bis no es la 17', () => {
    const pedida = (t: string) => leerDireccion(t)!;
    expect(diferenciaConLaPedida(pedida('calle 19 # 17 bis-15'), leerDireccion('Cl. 19 #17-15, Sogamoso'))).toBe('otro «bis» en la vía que cruza');
    expect(diferenciaConLaPedida(pedida('calle 19 # 17-15'), leerDireccion('Cl. 19 #17 Bis-15, Sogamoso'))).toBe('otro «bis» en la vía que cruza');
    expect(diferenciaConLaPedida(pedida('calle 19 # 17 bis-15'), leerDireccion('Cl. 19 #17 Bis-21, Sogamoso'))).toBeNull();
    // Pidió una puerta y Google dio la esquina: tiene que ser la de la 17 bis.
    expect(diferenciaConLaPedida(pedida('calle 19 # 17 bis-15'), leerDireccion('Cl. 19 & Cra. 17, Sogamoso'))).toBe('otra vía que cruza');
    expect(diferenciaConLaPedida(pedida('calle 19 # 17 bis-15'), leerDireccion('Cl. 19 & Cra. 17 Bis, Sogamoso'))).toBeNull();
    expect(mismoCruce({ numero: 17, bis: true }, { tipo: 'carrera', numero: 17 })).toBe(false);
    expect(mismoCruce({ numero: 17, letra: 'b' }, { tipo: 'carrera', numero: 17, letra: 'b' })).toBe(true);
  });
});

/* 02/12/2026: las dos esquinas con que se ubica una casa que Google no conoce. */
describe('la cuadra de una dirección', () => {
  const cuadra = (t: string) => cuadraDe(leerDireccion(t)!);

  it('la calle cruza carreras y la carrera, calles', () => {
    expect(cuadra('Calle 19 # 17-15')).toEqual({ primera: { tipo: 'carrera', numero: 17 }, segunda: { tipo: 'carrera', numero: 18 } });
    expect(cuadra('Cra 11 # 14-20')).toEqual({ primera: { tipo: 'calle', numero: 14 }, segunda: { tipo: 'calle', numero: 15 } });
    expect(cuadra('AK 11 # 14-20')?.primera).toEqual({ tipo: 'calle', numero: 14 });
  });

  it('con letra en el cruce, la siguiente es el número siguiente sin letra', () => {
    expect(cuadra('Calle 19A # 17B-15')).toEqual({ primera: { tipo: 'carrera', numero: 17, letra: 'b' }, segunda: { tipo: 'carrera', numero: 18 } });
  });

  it('no se inventa con cardinal, con «bis» en el cruce, ni en vías fuera de la cuadrícula', () => {
    expect(cuadra('Calle 12 Sur # 10-30')).toBeNull();
    expect(cuadra('Carrera 4 # 15-40 este')).toBeNull();
    expect(cuadra('Calle 19 # 17 bis-15')).toBeNull();
    for (const texto of ['Diagonal 5 # 10-20', 'Transversal 3 # 2-15', 'Circular 2 # 4-10']) expect(cuadra(texto), texto).toBeNull();
    // Una esquina no tiene puerta que ubicar.
    expect(cuadra('calle 12 con carrera 10')).toBeNull();
  });
});

describe('la dirección de un punto marcado en el mapa', () => {
  const r = (formatted_address: string, types: string[]) => ({ formatted_address, types });

  it('prefiere la puerta, sin el municipio ni el país', () => {
    expect(
      direccionDeResultados([
        r('PX8C+2V Sogamoso, Boyacá, Colombia', ['plus_code']),
        r('Cra. 11, Sogamoso, Boyacá, Colombia', ['route']),
        r('Cra. 11 #14-20, Sogamoso, Boyacá, Colombia', ['street_address']),
      ]),
    ).toBe('Cra. 11 #14-20');
  });

  it('si no hay puerta, el cruce o la vía', () => {
    expect(direccionDeResultados([r('Cra. 10 & Cl. 12, Sogamoso, Boyacá, Colombia', ['intersection']), r('Cl. 12, Sogamoso', ['route'])])).toBe('Cra. 10 & Cl. 12');
    expect(direccionDeResultados([r('Cl. 12, Sogamoso, Boyacá, Colombia', ['route'])])).toBe('Cl. 12');
  });

  it('una vereda o un código plus no son una dirección', () => {
    expect(direccionDeResultados([r('PX8C+2V Sogamoso, Boyacá, Colombia', ['plus_code']), r('Sogamoso, Boyacá, Colombia', ['locality', 'political'])])).toBeNull();
    expect(direccionDeResultados([r('Unnamed Road, Sogamoso, Boyacá, Colombia', ['route'])])).toBeNull();
    expect(direccionDeResultados([])).toBeNull();
  });

  it('descarta la casa numerada que queda lejos del punto', () => {
    const lejos = { formatted_address: 'Cl. 68A #10-121, Sogamoso', types: ['street_address'], geometry: { location: { lat: 5.7641, lng: -72.89 } } };
    const cerca = { formatted_address: 'Cra. 11 #14-14, Sogamoso', types: ['street_address'], geometry: { location: { lat: 5.71735, lng: -72.9269 } } };
    expect(direccionDeResultados([lejos], { lat: 5.755, lng: -72.89 })).toBeNull();
    expect(direccionDeResultados([cerca], { lat: 5.71728, lng: -72.92685 })).toBe('Cra. 11 #14-14');
  });
});

/*
 * Más formas de escribir (05/12/2026), sacadas de los nombres de las vías de
 * Sogamoso en OpenStreetMap y de cómo escriben las operadoras.
 */
describe('lectura de direcciones: más formas', () => {
  const E = 'calle 13 con carrera 10';
  const P = 'calle 13 # 10-25';

  it('entiende los números escritos en palabras', () => {
    for (const t of ['calle 13 con decima', 'calle 13 con la decima', 'calle 13 con carrera decima', 'calle trece con diez', 'calle 13 con 10ma', 'calle 13 con 10°']) expect(nucleo(t), t).toBe(E);
    expect(nucleo('carrera once # 13-25')).toBe('carrera 11 # 13-25');
    expect(nucleo('calle veintitres con 10')).toBe('calle 23 con carrera 10');
    expect(nucleo('calle 13 con primera')).toBe('calle 13 con carrera 1');
  });

  it('no cambia los números en palabras de los nombres de barrios y sitios', () => {
    expect(normalizarDireccion('barrio veinte de julio')).toContain('veinte de julio');
    expect(normalizarDireccion('primero de mayo')).toContain('primero de mayo');
    expect(leerDireccion('barrio 20 de julio')).toBeNull();
  });

  it('entiende x, y, por, esquina y dos vías seguidas', () => {
    for (const t of ['calle 13 x 10', 'calle 13 y 10', 'calle 13 por la 10', 'calle 13 esquina carrera 10', 'calle 13 esquina con 10', 'cl13 k10', 'calle 13 carrera 10', 'cerca a la calle 13 con 10']) expect(nucleo(t), t).toBe(E);
    expect(nucleo('carrera 10 entre 13 y 14')).toBe('carrera 10 con calle 13');
    expect(nucleo('carrera 10 entre la 13 y la 14')).toBe('carrera 10 con calle 13');
  });

  it('entiende más separadores del número', () => {
    for (const t of ['calle 13 n 10 25', 'calle 13 no10-25', 'Calle 13 N.º 10-25', 'Calle 13 Nº10-25', 'calle 13 numero 10-25', 'Calle 13 #10-25 casa 2 piso 3']) expect(nucleo(t), t).toBe(P);
  });

  it('entiende los nombres de vías como los escribe OpenStreetMap', () => {
    expect(nucleo('Carrera 5ª A Bis # 3-2')).toBe('carrera 5a bis # 3-2');
    expect(nucleo('Calle 7ª D Sur # 4-10')).toBe('calle 7d # 4-10 sur');
    expect(nucleo('Calle 22 S # 4-10')).toBe('calle 22 # 4-10 sur');
    expect(nucleo('Carrera 11A1 # 5-10')).toBe('carrera 11a1 # 5-10');
    expect(nucleo('Carrera 10ª A2 # 5-10')).toBe('carrera 10a2 # 5-10');
    expect(nucleo('Calle 2AD # 3-4')).toBe('calle 2ad # 3-4');
    expect(nucleo('Diagina 4ª B # 2-3')).toBe('diagonal 4b # 2-3');
    expect(nucleo('calle 13-a # 10-25')).toBe('calle 13a # 10-25');
  });

  it('la letra con número pegado no se come la vía que cruza', () => {
    expect(nucleo('calle 13a1-25')).toBe('calle 13a # 1-25');
  });

  it('entiende errores comunes al escribir la vía', () => {
    for (const t of ['calee 13 con 10', 'callee 13 con 10', 'clle 13 con kra 10', 'calle 13 con crra 10', 'calle 13 con carr 10']) expect(nucleo(t), t).toBe(E);
  });

  it('una diagonal o transversal con solo el número de la otra queda abierta', () => {
    expect(leerDireccion('diagonal 3 con 2')).toBeNull();
    expect(leerEsquinaAbierta('diagonal 3 con 2')).toEqual({ via: { tipo: 'diagonal', numero: 3 }, otra: { numero: 2 } });
    expect(leerEsquinaAbierta('calle 13 con 10')).toBeNull();
    expect(leerDireccion('calle 13 con 10')?.esquinaSupuesta).toBe(true);
  });

  it('sin el tipo de vía: «la 13 con 10» y «13 # 10-25»', () => {
    expect(leerSinTipoDeVia('la 13 con 10')).toEqual({ forma: 'esquina', a: { numero: 13 }, b: { numero: 10 } });
    expect(leerSinTipoDeVia('de la 13 con decima')).toEqual({ forma: 'esquina', a: { numero: 13 }, b: { numero: 10 } });
    expect(leerSinTipoDeVia('13a # 10-25')).toEqual({ forma: 'placa', a: { numero: 13, letra: 'a' }, cruce: { numero: 10 }, puerta: 25 });
    expect(tieneNomenclatura('la 13 con 10')).toBe(true);
    // Con el tipo de vía es la lectura normal, no esta.
    expect(leerSinTipoDeVia('calle 13 con 10')).toBeNull();
  });

  it('sin el tipo de vía no confunde torres, manzanas ni «entre»', () => {
    for (const t of ['torre 3 con 2 aptos', 'manzana 4 y 5', 'casa 3 con 2', 'entre 13 y 14', 'entre la 13 y la 14', 'Manzana C casa 4', 'barrio 20 de julio']) {
      expect(leerSinTipoDeVia(t), t).toBeNull();
    }
    expect(tieneNomenclatura('torre 3 con 2 aptos')).toBe(false);
  });
});
