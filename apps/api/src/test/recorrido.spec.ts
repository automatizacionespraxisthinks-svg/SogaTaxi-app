import { describe, expect, it } from 'vitest';
import {
  huecosDe,
  kilometros,
  lecturaCercana,
  limpiar,
  tocaGuardar,
  lineaDeTiempo,
  paradasLargas,
  simplificar,
  tiempos,
  type Lectura,
} from '../modules/fleet/recorrido';

/*
 * Un turno armado a propósito, en una calle recta hacia el norte desde el
 * centro de Sogamoso. 0,001° de latitud son unos 111 m.
 */
const T0 = Date.UTC(2026, 11, 2, 11, 0, 0);
const MIN = 60_000;
const en = (minuto: number, metrosAlNorte: number, extra: Partial<Lectura> = {}): Lectura => ({
  lat: 5.7156 + metrosAlNorte / 110_540,
  lng: -72.9273,
  t: T0 + minuto * MIN,
  precision: 10,
  rideId: null,
  ...extra,
});

/** Avanza `metrosPorMinuto` con una lectura cada 30 s (o cada 10 s en carrera). */
function andar(desdeMin: number, hastaMin: number, desdeM: number, metrosPorMinuto: number, rideId: string | null = null): Lectura[] {
  const paso = rideId ? 1 / 6 : 0.5;
  const lecturas: Lectura[] = [];
  for (let m = desdeMin; m <= hastaMin + 1e-9; m += paso) {
    lecturas.push(en(m, desdeM + (m - desdeMin) * metrosPorMinuto, { rideId }));
  }
  return lecturas;
}

describe('limpiar', () => {
  it('quita las lecturas imprecisas y los saltos imposibles', () => {
    const lecturas = [
      en(0, 0),
      en(0.5, 100),
      en(1, 150, { precision: 400 }), // imprecisa
      en(1.5, 9000), // 9 km en 60 s desde la última buena: imposible
      en(2, 400),
    ];
    const { buenas, descartadas } = limpiar(lecturas);
    expect(descartadas).toBe(2);
    expect(buenas.map((l) => l.t)).toEqual([T0, T0 + 0.5 * MIN, T0 + 2 * MIN]);
  });

  it('tras un hueco largo, un punto lejano sí vale: ahí apareció', () => {
    const { buenas } = limpiar([en(0, 0), en(20, 30_000)]);
    expect(buenas).toHaveLength(2);
  });

  it('las ordena por hora y deja las que no dicen precisión', () => {
    const { buenas } = limpiar([en(1, 100, { precision: null }), en(0, 0)]);
    expect(buenas.map((l) => l.t)).toEqual([T0, T0 + MIN]);
  });
});

describe('huecos', () => {
  it('un rato sin lecturas es un hueco, y no suma kilómetros', () => {
    // Anda 5 min, desaparece 12 min y reaparece 3 km más allá.
    const lecturas = [...andar(0, 5, 0, 200), ...andar(17, 20, 4000, 200)];
    const { buenas } = limpiar(lecturas);
    const huecos = huecosDe(buenas, T0, T0 + 20 * MIN);
    expect(huecos).toEqual([{ desde: T0 + 5 * MIN, hasta: T0 + 17 * MIN }]);
    const km = kilometros(buenas, huecos);
    // 1 km antes y 0,6 km después: los 3 km del hueco no se inventan.
    expect(km.total).toBeGreaterThan(1.5);
    expect(km.total).toBeLessThan(1.7);
  });

  it('en carrera el hueco se nota antes que libre', () => {
    const enCarrera = [en(0, 0, { rideId: 'r' }), en(2, 500, { rideId: 'r' })];
    const libre = [en(0, 0), en(2, 500)];
    expect(huecosDe(enCarrera, T0, T0 + 2 * MIN)).toHaveLength(1);
    expect(huecosDe(libre, T0, T0 + 2 * MIN)).toHaveLength(0);
  });

  it('sin lecturas al principio o al final del turno también es hueco', () => {
    const { buenas } = limpiar(andar(10, 12, 0, 100));
    const huecos = huecosDe(buenas, T0, T0 + 30 * MIN);
    expect(huecos).toEqual([
      { desde: T0, hasta: T0 + 10 * MIN },
      { desde: T0 + 12 * MIN, hasta: T0 + 30 * MIN },
    ]);
  });
});

describe('kilómetros', () => {
  it('un taxi quieto no recorre nada aunque el GPS baile', () => {
    const quieto: Lectura[] = [];
    for (let m = 0; m <= 60; m += 0.5) quieto.push(en(m, (m * 2) % 2 === 0 ? 0 : 12));
    expect(kilometros(quieto, []).total).toBe(0);
  });

  it('un GPS con 80 m de error que baila 60 m tampoco suma', () => {
    // Pasa el filtro de precisión (hasta 100 m), pero el salto es menor que su propio error.
    const bailando: Lectura[] = [];
    for (let m = 0; m <= 60; m += 0.5) bailando.push(en(m, (m * 2) % 2 === 0 ? 0 : 60, { precision: 80 }));
    expect(kilometros(bailando, []).total).toBe(0);
    // Con buena señal, esos mismos 60 m sí son camino.
    const firme = bailando.map((l) => ({ ...l, precision: 8 }));
    expect(kilometros(firme, []).total).toBeGreaterThan(5);
  });

  it('separa los kilómetros con pasajero de los vacíos', () => {
    // 10 min libre a 300 m/min (3 km) y 10 min con pasajero a 400 m/min (4 km).
    const lecturas = [...andar(0, 10, 0, 300), ...andar(10, 20, 3000, 400, 'r1')];
    const { buenas } = limpiar(lecturas);
    const km = kilometros(buenas, [], [{ desde: T0 + 10 * MIN, hasta: T0 + 20 * MIN }]);
    expect(km.total).toBeCloseTo(7, 0);
    expect(km.conPasajero).toBeCloseTo(4, 0);
  });
});

describe('paradas largas', () => {
  const turno = [
    ...andar(0, 5, 0, 200), // llega a 1000 m
    ...andar(5, 33, 1000, 0), // quieto 28 min
    ...andar(33, 36, 1000, 200),
    ...andar(36, 42, 1600, 0), // quieto 6 min: no cuenta
    ...andar(42, 45, 1600, 200),
  ];

  it('quieto más de diez minutos y libre es una parada, con su sitio', () => {
    const { buenas } = limpiar(turno);
    const paradas = paradasLargas(buenas, [], []);
    expect(paradas).toHaveLength(1);
    expect(Math.round((paradas[0]!.hasta - paradas[0]!.desde) / MIN)).toBeGreaterThanOrEqual(27);
    expect(paradas[0]!.lat).toBeCloseTo(5.7156 + 1000 / 110_540, 3);
  });

  it('quieto en pausa o esperando al pasajero no es una parada larga', () => {
    const { buenas } = limpiar(turno);
    const paradas = paradasLargas(buenas, [], [{ desde: T0 + 4 * MIN, hasta: T0 + 34 * MIN }]);
    expect(paradas).toHaveLength(0);
  });

  it('un hueco corta la parada: sin lecturas no se sabe si siguió ahí', () => {
    const conHueco = [...andar(0, 6, 1000, 0), ...andar(20, 26, 1000, 0)];
    const { buenas } = limpiar(conHueco);
    const huecos = huecosDe(buenas, T0, T0 + 26 * MIN);
    expect(huecos).toHaveLength(1);
    expect(paradasLargas(buenas, huecos, [])).toHaveLength(0);
  });
});

describe('línea de tiempo', () => {
  it('parte el turno en tramos seguidos y lo que no es nada queda libre', () => {
    const tramos = lineaDeTiempo(T0, T0 + 60 * MIN, [
      { tipo: 'en_camino', desde: T0 + 10 * MIN, hasta: T0 + 15 * MIN, rideId: 'r1' },
      { tipo: 'en_lugar', desde: T0 + 15 * MIN, hasta: T0 + 17 * MIN, rideId: 'r1' },
      { tipo: 'en_curso', desde: T0 + 17 * MIN, hasta: T0 + 30 * MIN, rideId: 'r1' },
      { tipo: 'pausa', desde: T0 + 40 * MIN, hasta: T0 + 50 * MIN },
    ]);
    expect(tramos.map((t) => t.tipo)).toEqual(['libre', 'en_camino', 'en_lugar', 'en_curso', 'libre', 'pausa', 'libre']);
    expect(tramos[0]!.desde).toBe(T0);
    expect(tramos.at(-1)!.hasta).toBe(T0 + 60 * MIN);
    // Sin huecos ni solapes entre un tramo y el siguiente.
    for (let i = 1; i < tramos.length; i += 1) expect(tramos[i]!.desde).toBe(tramos[i - 1]!.hasta);
    const suma = tiempos(tramos);
    expect(suma.en_curso).toBe(13 * MIN);
    expect(suma.pausa).toBe(10 * MIN);
    expect(Object.values(suma).reduce((a, b) => a + b, 0)).toBe(60 * MIN);
  });

  it('ocupado por su cuenta no es pausa ni libre (15/12/2026)', () => {
    const suma = tiempos(lineaDeTiempo(T0, T0 + 60 * MIN, [{ tipo: 'ocupado', desde: T0 + 10 * MIN, hasta: T0 + 30 * MIN }]));
    expect(suma).toMatchObject({ ocupado: 20 * MIN, pausa: 0, libre: 40 * MIN });
  });

  it('una carrera manda sobre un hueco, y un hueco sobre una parada', () => {
    const tramos = lineaDeTiempo(T0, T0 + 30 * MIN, [
      { tipo: 'hueco', desde: T0 + 5 * MIN, hasta: T0 + 20 * MIN },
      { tipo: 'en_curso', desde: T0 + 10 * MIN, hasta: T0 + 15 * MIN, rideId: 'r1' },
      { tipo: 'parada', desde: T0 + 18 * MIN, hasta: T0 + 28 * MIN },
    ]);
    expect(tramos.map((t) => t.tipo)).toEqual(['libre', 'hueco', 'en_curso', 'hueco', 'parada', 'libre']);
  });

  it('recorta lo que se sale del turno (uno que cruza la medianoche se mide entero)', () => {
    const inicio = Date.UTC(2026, 11, 3, 3, 0, 0); // 10 p. m. en Sogamoso
    const fin = inicio + 5 * 60 * MIN; // 3 a. m. del día siguiente
    const tramos = lineaDeTiempo(inicio, fin, [{ tipo: 'pausa', desde: inicio - 30 * MIN, hasta: inicio + 30 * MIN }]);
    expect(tramos[0]).toMatchObject({ tipo: 'pausa', desde: inicio, hasta: inicio + 30 * MIN });
    expect(tiempos(tramos).libre).toBe(4.5 * 60 * MIN);
  });
});

describe('dibujo', () => {
  it('simplifica una recta sin perder los extremos ni los bordes de un hueco', () => {
    const lecturas = [...andar(0, 10, 0, 200), ...andar(25, 35, 5000, 200)];
    const { buenas } = limpiar(lecturas);
    const huecos = huecosDe(buenas, T0, T0 + 35 * MIN);
    const puntos = simplificar(buenas, huecos);
    expect(puntos.length).toBeLessThan(buenas.length / 4);
    expect(puntos[0]!.t).toBe(T0);
    expect(puntos.at(-1)!.t).toBe(T0 + 35 * MIN);
    const tiemposDePuntos = puntos.map((p) => p.t);
    expect(tiemposDePuntos).toContain(huecos[0]!.desde);
    expect(tiemposDePuntos).toContain(huecos[0]!.hasta);
  });

  it('conserva las esquinas', () => {
    const esquina: Lectura[] = [
      ...andar(0, 5, 0, 200),
      ...Array.from({ length: 10 }, (_, i) => ({ ...en(5.5 + i * 0.5, 1000), lng: -72.9273 + (i + 1) * 0.001 })),
    ];
    const puntos = simplificar(limpiar(esquina).buenas, []);
    expect(puntos.length).toBe(3);
  });

  it('la lectura más cercana a una hora, si la hay cerca', () => {
    const { buenas } = limpiar(andar(0, 5, 0, 100));
    expect(lecturaCercana(buenas, T0 + 2 * MIN + 4000)?.t).toBe(T0 + 2 * MIN);
    expect(lecturaCercana(buenas, T0 + 30 * MIN)).toBeNull();
  });
});

describe('qué lectura se guarda', () => {
  const ultima = { t: 0, lat: 5.715, lng: -72.933 };
  /** `m` metros al norte del último punto guardado. */
  const alNorte = (m: number) => ({ lat: ultima.lat + m / 111_320, lng: ultima.lng });
  const base = { ultima, cadaSegundos: 30, cadaMetros: 20 };

  it('la primera siempre', () => {
    expect(tocaGuardar({ ...base, ultima: null, ahora: 0, punto: alNorte(0) })).toBe(true);
  });
  it('quieto, solo cuando pasa el tiempo', () => {
    expect(tocaGuardar({ ...base, ahora: 2_000, punto: alNorte(3) })).toBe(false);
    expect(tocaGuardar({ ...base, ahora: 29_000, punto: alNorte(3) })).toBe(false);
    expect(tocaGuardar({ ...base, ahora: 30_000, punto: alNorte(3) })).toBe(true);
  });
  it('andando, cada 20 metros aunque no haya pasado el tiempo', () => {
    expect(tocaGuardar({ ...base, ahora: 2_000, punto: alNorte(19) })).toBe(false);
    expect(tocaGuardar({ ...base, ahora: 2_000, punto: alNorte(21) })).toBe(true);
  });
  it('un GPS impreciso no cuenta como movimiento si no se alejó más que su error', () => {
    expect(tocaGuardar({ ...base, ahora: 2_000, punto: alNorte(30), precision: 45 })).toBe(false);
    expect(tocaGuardar({ ...base, ahora: 2_000, punto: alNorte(50), precision: 45 })).toBe(true);
    expect(tocaGuardar({ ...base, ahora: 2_000, punto: alNorte(400), precision: 300 })).toBe(false);
  });
  it('con cero metros vuelve al guardado solo por tiempo', () => {
    expect(tocaGuardar({ ...base, cadaMetros: 0, ahora: 2_000, punto: alNorte(500) })).toBe(false);
  });
});
