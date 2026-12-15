import { describe, expect, it } from 'vitest';
import { type MemoriaDelRumbo, estadoEnElMapa, idDelDia, rumboConElTelefono, rumboEntre, siguienteRumbo } from './mapa-de-taxis';

describe('mapa de taxis del conductor', () => {
  const sol = { lat: 5.70819, lng: -72.92323 };

  it('el rumbo sale en grados desde el norte', () => {
    expect(rumboEntre(sol, { lat: sol.lat + 0.001, lng: sol.lng })).toBe(0);
    expect(rumboEntre(sol, { lat: sol.lat, lng: sol.lng + 0.001 })).toBe(90);
    expect(rumboEntre(sol, { lat: sol.lat - 0.001, lng: sol.lng })).toBe(180);
    expect(rumboEntre(sol, { lat: sol.lat, lng: sol.lng - 0.001 })).toBe(270);
  });

  describe('rumbo del carro con la posición nueva', () => {
    // Un metro de latitud son unos 0,000009 grados.
    const m = 0.000009;
    const metros = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
      Math.hypot((a.lat - b.lat) / m, ((a.lng - b.lng) / m) * Math.cos((sol.lat * Math.PI) / 180));
    const al = (norte: number, este = 0) => ({
      lat: sol.lat + norte * m,
      lng: sol.lng + (este * m) / Math.cos((sol.lat * Math.PI) / 180),
    });
    type Aviso = { p: { lat: number; lng: number }; s: number; precision?: number };
    /** Avisos con su segundo desde el comienzo. */
    /** Como el servidor: cada aviso lleva el anterior (el primero, el ancla de partida). */
    const andar = (inicio: MemoriaDelRumbo, avisos: Aviso[]) => {
      let previo = inicio.ancla ? { lat: inicio.ancla.lat, lng: inicio.ancla.lng, t: inicio.ancla.t } : null;
      return avisos.reduce((mem, a) => {
        const sig = siguienteRumbo(mem, a.p, a.s * 1000, metros, a.precision, previo);
        previo = { ...a.p, t: a.s * 1000 };
        return sig;
      }, inicio);
    };
    /** Igual, con lo que mide el GPS del teléfono (15/12/2026). */
    const andarConTelefono = (inicio: MemoriaDelRumbo, avisos: (Aviso & { v?: number; r?: number })[]) => {
      let previo = inicio.ancla ? { lat: inicio.ancla.lat, lng: inicio.ancla.lng, t: inicio.ancla.t } : null;
      return avisos.reduce((mem, a) => {
        const sig = rumboConElTelefono({ velocidadMs: a.v, rumbo: a.r }, mem, a.p, a.s * 1000, metros, a.precision, previo);
        previo = { ...a.p, t: a.s * 1000 };
        return sig;
      }, inicio);
    };
    const yendoAlNorte = (s = 0): MemoriaDelRumbo => ({ rumbo: 0, ancla: { ...al(0), t: s * 1000, p: null }, vuelta: null });
    const nuevo: MemoriaDelRumbo = { rumbo: null, ancla: null, vuelta: null };

    it('con el GPS del teléfono: dobla y para a menos de 10 m, y queda bien orientado', () => {
      const avisos = [
        { p: al(2, 5), s: 2, v: 3, r: 88.6 },
        { p: al(2, 8), s: 4, v: 0.2, r: 200 },
        { p: al(3, 8), s: 6, v: 0 },
      ];
      expect(andarConTelefono(yendoAlNorte(), avisos).rumbo).toBe(89);
      // Solo con los puntos no se enteraba: es lo que se corrige.
      expect(andar(yendoAlNorte(), avisos).rumbo).toBe(0);
    });

    it('con el GPS del teléfono: parado no gira aunque el punto se corra', () => {
      const corrido = Array.from({ length: 30 }, (_, i) => ({ p: al(0, (i + 1) * 4), s: (i + 1) * 2, v: 0.3, r: 90 }));
      expect(andarConTelefono(yendoAlNorte(), corrido).rumbo).toBe(0);
    });

    it('un rumbo en cero o que contradice el camino no manda', () => {
      const alOriente = (r: number) => Array.from({ length: 6 }, (_, i) => ({ p: al(0, (i + 1) * 16), s: (i + 1) * 2, v: 8, r }));
      expect(andarConTelefono(nuevo, alOriente(0)).rumbo).toBe(90);
      expect(andarConTelefono(yendoAlNorte(), alOriente(250)).rumbo).toBe(90);
      // Una U de verdad sí: el tramo siguiente ya va con el rumbo.
      expect(andarConTelefono(yendoAlNorte(), [{ p: al(12), s: 2, v: 4, r: 1 }, { p: al(8, 4), s: 4, v: 3, r: 178 }]).rumbo).toBe(178);
    });

    it('un teléfono que siempre dice cero no deja el carro sin girar', () => {
      const avisos = Array.from({ length: 6 }, (_, i) => ({ p: al(0, (i + 1) * 16), s: (i + 1) * 2, v: 0 }));
      expect(andarConTelefono(yendoAlNorte(), avisos).rumbo).toBe(90);
    });

    it('sin velocidad, a paso de persona o con mala precisión sigue la regla de los puntos', () => {
      const avisos = [{ p: al(0, 20), s: 3 }, { p: al(0, 40), s: 6 }];
      expect(andarConTelefono(yendoAlNorte(), avisos)).toEqual(andar(yendoAlNorte(), avisos));
      const paso = avisos.map((a) => ({ ...a, v: 1.5, r: 270 }));
      expect(andarConTelefono(yendoAlNorte(), paso)).toEqual(andar(yendoAlNorte(), avisos));
      expect(andarConTelefono(yendoAlNorte(), [{ p: al(0, 20), s: 3, v: 10, r: 270, precision: 60 }]).rumbo).toBe(0);
      // 359,7° es el norte, no 360.
      expect(andarConTelefono(nuevo, [{ p: al(5), s: 2, v: 8, r: 359.7 }]).rumbo).toBe(0);
    });

    it('un taxi despacio sí gira: los metros se suman aviso tras aviso', () => {
      // 6 m cada 3 s hacia el oriente (7 km/h): ningún par de avisos llega a 15 m.
      const mem = andar(nuevo, [0, 1, 2, 3].map((k) => ({ p: al(0, k * 6), s: k * 3 })));
      expect(mem.rumbo).toBe(90);
    });

    it('en un trancón que avanza y frena, al doblar sí gira', () => {
      const avisos: Aviso[] = [];
      for (let k = 1; k <= 4; k++) {
        avisos.push({ p: al(0, k * 6), s: k * 4 - 2 }, { p: al(0, k * 6), s: k * 4 });
      }
      expect(andar(yendoAlNorte(), avisos).rumbo).toBe(90);
    });

    it('quieto, el GPS que tiembla no lo hace girar', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(3, 2), s: 2 },
        { p: al(-4, -3), s: 4 },
        { p: al(2, 5), s: 6 },
      ]);
      expect(mem.rumbo).toBe(0);
    });

    it('parado, el GPS que se corre poco a poco no lo gira', () => {
      // 3 m cada 10 s hacia el oriente durante un minuto largo.
      const mem = andar(yendoAlNorte(), [1, 2, 3, 4, 5, 6].map((k) => ({ p: al(0, k * 3), s: k * 10 })));
      expect(mem.rumbo).toBe(0);
    });

    it('un salto hacia un lado con mala precisión no lo gira ni mueve el ancla', () => {
      const mem = andar(yendoAlNorte(), [{ p: al(0, 40), s: 2, precision: 60 }]);
      expect(mem).toEqual(yendoAlNorte());
    });

    it('un salto que no pasa del doble de la precisión no lo gira', () => {
      const mem = andar(yendoAlNorte(), [{ p: al(0, 20), s: 2, precision: 12 }]);
      expect(mem.rumbo).toBe(0);
    });

    it('el primer punto del turno, si es impreciso, no sirve de ancla', () => {
      const mem = andar(nuevo, [{ p: al(300), s: 0, precision: 500 }]);
      expect(mem.ancla).toBeNull();
    });

    it('tras un hueco de más de un minuto empieza de nuevo sin girar', () => {
      const mem = andar(yendoAlNorte(), [{ p: al(0, 2000), s: 300 }]);
      expect(mem.rumbo).toBe(0);
      expect(mem.ancla).toEqual({ ...al(0, 2000), t: 300_000, p: null });
    });

    it('un salto del GPS hacia atrás no voltea el carro', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(-25), s: 2 },
        { p: al(20), s: 4 },
      ]);
      expect(mem.rumbo).toBe(0);
      expect(mem.vuelta).toBeNull();
    });

    it('una media vuelta de verdad sí cuenta, al segundo tramo', () => {
      const una = andar(yendoAlNorte(), [{ p: al(-20), s: 3 }]);
      expect(una.rumbo).toBe(0);
      expect(andar(una, [{ p: al(-40), s: 6 }]).rumbo).toBe(180);
    });

    it('una U para arrimarse y parar sí queda mirando al revés', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(-20), s: 8 },
        { p: al(-27), s: 14 },
        { p: al(-27), s: 30 },
      ]);
      expect(mem.rumbo).toBe(180);
    });

    it('dobla la esquina despacio y para enseguida: queda mirando a la calle nueva', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(3, 4), s: 2 },
        { p: al(3, 10), s: 4 },
        { p: al(3, 16), s: 6 },
        { p: al(3, 16), s: 8 },
        { p: al(3, 16), s: 20 },
        { p: al(3, 16), s: 30 },
      ]);
      expect(mem.rumbo).toBeGreaterThan(60);
      expect(mem.rumbo).toBeLessThan(100);
    });

    it('parado, un salto que dura dos lecturas no lo gira', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(0, 22), s: 2, precision: 5 },
        { p: al(0, 22), s: 4, precision: 5 },
        { p: al(0, 0), s: 6, precision: 5 },
        { p: al(0, 1), s: 8, precision: 5 },
      ]);
      expect(mem.rumbo).toBe(0);
    });

    it('un giro pendiente se olvida cuando el GPS vuelve junto al ancla', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(0, 22), s: 2, precision: 5 },
        { p: al(0, 1), s: 4, precision: 5 },
      ]);
      expect(mem.vuelta).toBeNull();
      // Un corrimiento lento después hacia el mismo lado ya no lo gira.
      expect(andar(mem, [{ p: al(0, 16), s: 40, precision: 5 }]).rumbo).toBe(0);
    });

    it('al arrancar tras una parada y doblar, gira en pocos avisos', () => {
      // Parado 40 s mirando al norte; arranca al oriente a 3 m/s.
      const avisos: Aviso[] = [];
      for (let k = 1; k <= 8; k++) avisos.push({ p: al(0, k * 6), s: 40 + k * 2 });
      const mem = andar(yendoAlNorte(), avisos);
      expect(mem.rumbo).toBe(90);
    });

    it('un ancla con precisión regular no lo gira con el temblor', () => {
      // Ancla con 20 m de precisión; luego un punto bueno corrido 20 m.
      const mem = andar({ rumbo: 0, ancla: { ...al(0), t: 0, p: 20 }, vuelta: null }, [{ p: al(0, 20), s: 2, precision: 4 }]);
      expect(mem.rumbo).toBe(0);
    });

    it('una esquina (90°) gira al confirmarla el aviso siguiente', () => {
      const una = andar(yendoAlNorte(), [{ p: al(0, 20), s: 3 }]);
      expect(una.rumbo).toBe(0);
      expect(andar(una, [{ p: al(0, 40), s: 6 }]).rumbo).toBe(90);
    });

    it('una curva suave (menos de 45°) gira de una vez', () => {
      expect(andar(yendoAlNorte(), [{ p: al(20, 10), s: 3 }]).rumbo).toBe(27);
    });

    it('parado, un salto hacia un lado con buena precisión que luego vuelve no lo gira', () => {
      const mem = andar(yendoAlNorte(), [
        { p: al(0, 22), s: 2, precision: 5 },
        { p: al(1, 0), s: 4, precision: 5 },
        { p: al(0, 1), s: 6, precision: 5 },
        { p: al(-1, 0), s: 30, precision: 5 },
      ]);
      expect(mem.rumbo).toBe(0);
    });
  });

  it('el estado sigue a la carrera viva', () => {
    expect(estadoEnElMapa(null)).toBe('libre');
    expect(estadoEnElMapa('NOTIFIED')).toBe('libre');
    expect(estadoEnElMapa('ASSIGNED')).toBe('en_camino');
    expect(estadoEnElMapa('DRIVER_ARRIVED')).toBe('en_el_lugar');
    expect(estadoEnElMapa('IN_PROGRESS')).toBe('en_curso');
  });

  it('el nombre no dice quién es y cambia de un día a otro', () => {
    const id = '01a20000-0000-7000-8000-000000000001';
    expect(idDelDia(id, '2026-12-12')).toHaveLength(12);
    expect(idDelDia(id, '2026-12-12')).toBe(idDelDia(id, '2026-12-12'));
    expect(idDelDia(id, '2026-12-13')).not.toBe(idDelDia(id, '2026-12-12'));
    expect(idDelDia(id, '2026-12-12')).not.toContain('01a2');
  });
});
