import { describe, expect, it } from 'vitest';
import { nombresUsados, recogidasUsadas, type CarreraAnterior } from '../modules/rides/lo-de-siempre';

const HOY = Date.parse('2027-01-01T12:00:00Z');
/** De la más reciente a la más vieja, como salen de la base. */
const carreras = (...c: Partial<CarreraAnterior>[]): CarreraAnterior[] =>
  c.map((x, i) => ({
    nombre: null,
    creada: new Date(HOY - i * 86_400_000),
    texto: 'Calle 11 # 10-45',
    referencia: null,
    lat: 5.71,
    lng: -72.93,
    origen: 'geocodificada',
    ...x,
  }));

describe('los nombres de un celular', () => {
  it('salen los últimos cinco, del más reciente al más viejo y sin repetir', () => {
    const lista = nombresUsados(
      carreras(...['Carlos Gómez', 'Marta Gómez', 'carlos gomez', 'Luz', 'Andrés', 'Rosa', 'Pedro'].map((nombre) => ({ nombre }))),
      'Carlos Gómez',
    );
    expect(lista.map((n) => n.nombre)).toEqual(['Carlos Gómez', 'Marta Gómez', 'Luz', 'Andrés', 'Rosa']);
    expect(lista[0]!.ultima).toBe(new Date(HOY).toISOString());
  });
  it('el del cliente sale aunque ninguna carrera lo tenga, y sin ninguno no sale nada', () => {
    expect(nombresUsados(carreras({}), 'Marta')).toEqual([{ nombre: 'Marta', ultima: null }]);
    expect(nombresUsados(carreras({}, { nombre: '  ' }), null)).toEqual([]);
  });
});

describe('los lugares de un celular', () => {
  it('la misma dirección escrita de otra forma es un solo lugar; con otro apartamento, no', () => {
    const lista = recogidasUsadas(
      carreras({ texto: 'Calle 11 # 10-45' }, { texto: 'cl 11 no 10 45' }, { texto: 'Calle 11 # 10-45 apto 302' }),
    );
    expect(lista.map((l) => [l.texto, l.veces])).toEqual([
      ['Calle 11 # 10-45', 2],
      ['Calle 11 # 10-45 apto 302', 1],
    ]);
  });
  it('el sitio conocido que la API antepone no la vuelve otro lugar, pero otro pueblo sí', () => {
    const lista = recogidasUsadas(
      carreras({ texto: 'Calle 11 # 10-45' }, { texto: 'Plaza de la Villa. Calle 11 # 10-45' }, { texto: 'Nobsa. Calle 11 # 10-45' }),
    );
    expect(lista.map((l) => l.veces)).toEqual([2, 1]);
    // La abreviatura con punto no es un sitio.
    expect(recogidasUsadas(carreras({ texto: 'Cl. 11 # 10-45' }, {}))).toHaveLength(1);
  });
  it('cada uno lleva su última referencia, y dejarla vacía un día no la borra', () => {
    const lista = recogidasUsadas(
      carreras(
        { referencia: ' ' },
        { texto: 'La terminal', referencia: 'puerta 2' },
        { referencia: 'portón verde' },
        { referencia: 'portón azul' },
      ),
    );
    expect(lista.map((l) => l.referencia)).toEqual(['portón verde', 'puerta 2']);
  });
  it('sin ubicar la última vez, usa el punto de antes', () => {
    const [lugar] = recogidasUsadas(carreras({ origen: 'sin_ubicar', lat: 1, lng: 1 }, {}));
    expect(lugar!.punto).toEqual({ lat: 5.71, lng: -72.93 });
  });
  it('un punto del mapa no hereda la referencia de otro punto', () => {
    const [lugar] = recogidasUsadas(
      carreras({ texto: 'Punto marcado en el mapa' }, { texto: 'Punto marcado en el mapa', referencia: 'portón verde' }),
    );
    expect(lugar!.referencia).toBeNull();
  });
});
