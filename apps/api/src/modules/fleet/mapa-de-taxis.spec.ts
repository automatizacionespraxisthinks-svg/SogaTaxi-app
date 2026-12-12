import { describe, expect, it } from 'vitest';
import { estadoEnElMapa, idDelDia, rumboEntre } from './mapa-de-taxis';

describe('mapa de taxis del conductor', () => {
  const sol = { lat: 5.70819, lng: -72.92323 };

  it('el rumbo sale en grados desde el norte', () => {
    expect(rumboEntre(sol, { lat: sol.lat + 0.001, lng: sol.lng })).toBe(0);
    expect(rumboEntre(sol, { lat: sol.lat, lng: sol.lng + 0.001 })).toBe(90);
    expect(rumboEntre(sol, { lat: sol.lat - 0.001, lng: sol.lng })).toBe(180);
    expect(rumboEntre(sol, { lat: sol.lat, lng: sol.lng - 0.001 })).toBe(270);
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
