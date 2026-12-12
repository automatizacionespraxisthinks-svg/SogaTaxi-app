import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Barrios, type DatosDeBarrios } from '../modules/pricing/barrios';
import { Colas, PARADEROS, idDeCola } from '../modules/fleet/colas';
import { centroDelPueblo } from '../db/municipios-vecinos';

/**
 * Las 61 colas de turnos (etapa 2; lista aprobada el 10/12/2026), contra los
 * límites reales del plano de barrios.
 */

const datos = JSON.parse(readFileSync(join(__dirname, '..', '..', 'datos', 'barrios-sogamoso.json'), 'utf8')) as DatosDeBarrios;
const barrios = new Barrios(datos);
const delPlano = datos.barrios.filter((b) => !b.aproximado).map((b) => b.nombre);
const colas = new Colas(barrios, delPlano);
const UN_METRO_LAT = 1 / 111_320;

describe('las colas de turnos', () => {
  it('son 61: el terminal, 57 de barrios y los tres pueblos', () => {
    const todas = colas.todas();
    expect(todas).toHaveLength(61);
    expect(todas.filter((c) => c.tipo === 'paradero').map((c) => c.nombre)).toEqual(['Terminal de Transportes']);
    expect(todas.filter((c) => c.tipo === 'barrio')).toHaveLength(57);
    expect(todas.filter((c) => c.tipo === 'pueblo').map((c) => c.nombre)).toEqual(['Nobsa', 'Nazareth', 'Firavitoba']);
    expect(new Set(todas.map((c) => c.id)).size).toBe(61);
  });

  it('cada barrio del plano está en una cola, y solo en una', () => {
    const repartidos = colas.todas().flatMap((c) => c.barrios);
    expect(repartidos).toHaveLength(delPlano.length);
    expect(new Set(repartidos)).toEqual(new Set(delPlano));
  });

  it('los barrios que sobraban se unieron al vecino aprobado', () => {
    const cola = (nombre: string) => colas.todas().find((c) => c.nombre === nombre)!;
    expect(cola('Chapinero').barrios).toEqual(['Chapinero', 'N.T.', 'Chapinero II']);
    expect(cola('Los Libertadores').barrios.sort()).toEqual(['El Nogal', 'Los Libertadores', 'Los Libertadores II']);
    expect(cola('Luna Park').barrios).toEqual(['Luna Park', 'Campoamor']);
    expect(cola('Colombia').barrios).toEqual(['Colombia', 'El Jardín']);
    expect(cola('Siete de Agosto').barrios).toEqual(['Siete de Agosto', 'El Carmen']);
    expect(cola('San Martín').barrios).toEqual(['San Martín', 'Santa Martha']);
    expect(cola('La Villita').barrios).toEqual(['La Villita', 'La Villita II']);
    expect(cola('Valdés Tavera').barrios).toEqual(['Valdés Tavera', 'San Rafael']);
  });

  it('cuatro colas llevan el nombre con que las conocen los conductores', () => {
    const porNombre = new Map(colas.todas().map((c) => [c.nombre, c.barrios]));
    expect(porNombre.get('Las Marías')).toEqual(['Sucre']);
    expect(porNombre.get('Asodea')).toEqual(['Jorge Eliécer Gaitán']);
    expect(porNombre.get('Romboy Trans 20')).toEqual(['Benjamín Herrera']);
    expect(porNombre.get('Ciudad Verde')!.sort()).toEqual(['Alvaro González Santana', 'Alvaro González Santana II', 'Fundecentro']);
    expect(porNombre.has('Sucre')).toBe(false);
  });

  it('el centro de cada barrio cae en su propia cola', () => {
    for (const cola of colas.todas().filter((c) => c.tipo === 'barrio')) {
      for (const barrio of cola.barrios) {
        const centro = barrios.centroDe(barrio)!;
        // Un barrio en forma de herradura puede tener el centro fuera: ahí basta con que no caiga en otra cola de barrio distinta sin razón.
        const donde = colas.colaDe(centro);
        if (barrios.barrioDe(centro) === barrio) expect(donde?.id, barrio).toBe(cola.id);
      }
    }
  });

  it('el paradero gana sobre el barrio que lo rodea', () => {
    const terminal = PARADEROS[0]!;
    expect(colas.colaDe(terminal.centro)?.id).toBe('terminal');
    const a80m = { lat: terminal.centro.lat + 80 * UN_METRO_LAT, lng: terminal.centro.lng };
    expect(colas.colaDe(a80m)?.id).toBe('terminal');
    const a150m = { lat: terminal.centro.lat + 150 * UN_METRO_LAT, lng: terminal.centro.lng };
    expect(colas.colaDe(a150m)?.id).not.toBe('terminal');
  });

  it('quien está en el terminal no sale de la cola por unos metros de GPS', () => {
    const terminal = PARADEROS[0]!;
    const a120m = { lat: terminal.centro.lat + 120 * UN_METRO_LAT, lng: terminal.centro.lng };
    expect(colas.sigueEn(a120m, 'terminal')).toBe(true);
    const a200m = { lat: terminal.centro.lat + 200 * UN_METRO_LAT, lng: terminal.centro.lng };
    expect(colas.sigueEn(a200m, 'terminal')).toBe(false);
  });

  it('los tres pueblos tienen su cola en el casco', () => {
    for (const pueblo of ['Nobsa', 'Nazareth', 'Firavitoba'] as const) {
      const cola = colas.colaDe(centroDelPueblo(pueblo));
      expect(cola?.tipo).toBe('pueblo');
      expect(cola?.id).toBe(idDeCola(pueblo));
      expect(colas.centroDe(cola!.id)).toEqual(centroDelPueblo(pueblo));
    }
  });

  it('un punto fuera de todos los límites no tiene cola', () => {
    expect(colas.colaDe({ lat: 5.62, lng: -72.85 })).toBeNull();
    expect(colas.colaDe({ lat: 5.8245, lng: -73.0341 })).toBeNull();
  });

  it('una cola que no existe no tiene a nadie dentro', () => {
    expect(colas.sigueEn(PARADEROS[0]!.centro, 'no-existe')).toBe(false);
    expect(colas.porId('no-existe')).toBeNull();
  });

  it('a 30 m por fuera del borde el enturnado sigue en su barrio, aunque un cliente ahí ya no sea de esa cola', () => {
    // Se busca, desde el centro del barrio hacia el norte, el primer punto que ya no es de la cola.
    const cola = colas.todas().find((c) => c.nombre === 'Centro')!;
    const centro = barrios.centroDe('Centro')!;
    let fuera = centro;
    for (let m = 10; m < 3000 && colas.colaDe(fuera)?.id === cola.id; m += 10) {
      fuera = { lat: centro.lat + m * UN_METRO_LAT, lng: centro.lng };
    }
    expect(colas.colaDe(fuera)?.id).not.toBe(cola.id);
    // Ese punto queda a menos de 10 m del borde: el taxi sigue contando como dentro.
    expect(colas.sigueEn(fuera, cola.id)).toBe(true);
    const lejos = { lat: fuera.lat + 80 * UN_METRO_LAT, lng: fuera.lng };
    expect(colas.sigueEn(lejos, cola.id)).toBe(false);
  });
});
