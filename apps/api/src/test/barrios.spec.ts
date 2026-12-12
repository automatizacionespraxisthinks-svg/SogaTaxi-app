import { describe, expect, it } from 'vitest';
import { Barrios, TOLERANCIA_DEL_BORDE_M, letrasDeDiferencia, metrosAlBorde } from '../modules/pricing/barrios';

/**
 * Los barrios y su límite (11/12/2026, estándar de direcciones §5), con
 * barrios de mentira: cuadros de unos 220 m de lado, uno junto al otro.
 */

const LAT = 5.7148;
const LNG = -72.9279;
const PASO = 0.002;
const cuadro = (col: number, fila = 0): [number, number][] => [
  [LAT + fila * PASO, LNG + col * PASO],
  [LAT + fila * PASO, LNG + (col + 1) * PASO],
  [LAT + (fila + 1) * PASO, LNG + (col + 1) * PASO],
  [LAT + (fila + 1) * PASO, LNG + col * PASO],
];
const centroDe = (col: number, fila = 0) => ({ lat: LAT + (fila + 0.5) * PASO, lng: LNG + (col + 0.5) * PASO });
const UN_METRO_LNG = 1 / (111_320 * Math.cos((LAT * Math.PI) / 180));

const barrios = new Barrios({
  barrios: [
    { nombre: 'Centro', confiable: true, poligono: cuadro(0) },
    { nombre: 'San Martín', confiable: true, poligono: cuadro(1) },
    { nombre: 'San Martín Centro', confiable: true, poligono: cuadro(2) },
    { nombre: 'La Villita', confiable: true, poligono: cuadro(3), otros: ['Manantial', 'El Espino'] },
    { nombre: 'La Villita II', confiable: true, poligono: cuadro(4) },
    { nombre: 'El Recreo', confiable: false, poligono: cuadro(5) },
    { nombre: 'Santa Bárbara', confiable: true, poligono: cuadro(6) },
    { nombre: 'Universitario', confiable: true, poligono: cuadro(7), otros: ['El Bosque'] },
    { nombre: 'N.T.', confiable: true, poligono: cuadro(8) },
    { nombre: 'Gustavo Jiménez', confiable: true, poligono: cuadro(9) },
    { nombre: 'Olaya Herrera', confiable: true, poligono: cuadro(10), otros: ['Santa Bárbara Alta'] },
    { nombre: 'Benjamín Herrera', confiable: true, poligono: cuadro(11) },
    { nombre: 'Chicamocha', confiable: true, poligono: cuadro(12) },
    { nombre: 'Las Américas', confiable: true, poligono: cuadro(13), otros: ['Santa Bárbara Alta', 'Cataluña'] },
    { nombre: 'Los Libertadores', confiable: true, poligono: cuadro(14), otros: ['Libertador'] },
    { nombre: 'Los Libertadores II', confiable: true, poligono: cuadro(15) },
    // Un sector de las afueras, sin límite en el plano: encima de Centro, para ver quién gana.
    { nombre: 'Los Sauces', confiable: true, aproximado: true, poligono: cuadro(0) },
  ],
});
const nombres = (texto: string) => barrios.nombrados(texto).map((b) => b.nombre);

describe('qué barrio nombra un texto', () => {
  it('con la palabra «barrio» delante, como sea que lo escriban', () => {
    expect(nombres('Calle 13 # 10-25, barrio Centro')).toEqual(['Centro']);
    expect(nombres('cra 11 14 20 B/ SANTA BARBARA casa 3')).toEqual(['Santa Bárbara']);
    expect(nombres('calle 5 # 3-10 br. recreo')).toEqual(['El Recreo']);
  });

  it('sin la palabra, solo los nombres que no se confunden con otra cosa', () => {
    expect(nombres('Calle 13 # 10-25 Santa Bárbara')).toEqual(['Santa Bárbara']);
    expect(nombres('frente al centro comercial')).toEqual([]);
    expect(nombres('calle 13 # 10-25 por el centro')).toEqual([]);
    expect(nombres('la casa del recreo')).toEqual([]);
  });

  it('el nombre más largo gana: «San Martín Centro» no es además «San Martín» ni «Centro»', () => {
    expect(nombres('barrio San Martín Centro')).toEqual(['San Martín Centro']);
    expect(nombres('barrio san martin')).toEqual(['San Martín']);
  });

  it('quien dice «La Villita» puede vivir en La Villita II; quien dice la II, no en la primera', () => {
    expect(nombres('barrio la villita').sort()).toEqual(['La Villita', 'La Villita II']);
    expect(nombres('barrio la villita 2')).toEqual(['La Villita II']);
    expect(nombres('barrio La Villita II')).toEqual(['La Villita II']);
  });

  it('un sector lleva a su barrio, pero solo con «barrio» delante', () => {
    expect(nombres('barrio manantial').sort()).toEqual(['La Villita', 'La Villita II']);
    expect(nombres('conjunto el bosque torre 2')).toEqual([]);
    expect(nombres('barrio el bosque')).toEqual(['Universitario']);
  });

  it('un barrio que no está en el plano no se inventa', () => {
    expect(nombres('barrio villa margarita')).toEqual([]);
    expect(nombres('barrio N.T.')).toEqual([]);
  });

  it('pueden ser dos: el de la dirección y el de la referencia', () => {
    expect(nombres('calle 13 # 10-25 barrio Centro. Al lado de Santa Bárbara').sort()).toEqual(['Centro', 'Santa Bárbara']);
  });
});

describe('lo mal escrito y lo dicho a medias, después de «barrio»', () => {
  it('una o dos letras mal no impiden reconocerlo', () => {
    expect(nombres('calle 5 # 3-10 barrio chicamoca')).toEqual(['Chicamocha']);
    expect(nombres('barrio Sta. Barvara')).toEqual(['Santa Bárbara']);
    expect(nombres('cra 11 # 14-20 Sta Barbara')).toEqual(['Santa Bárbara']);
    expect(nombres('barrio santa barvara')).toEqual(['Santa Bárbara']);
    expect(nombres('barrio gustabo jimenes casa 4')).toEqual(['Gustavo Jiménez']);
    expect(nombres('b/ univercitario')).toEqual(['Universitario']);
    expect(nombres('barrio libertadorez').sort()).toEqual(['Los Libertadores', 'Los Libertadores II']);
  });

  it('un nombre corto no se adivina: «sentro» no es Centro', () => {
    expect(nombres('barrio cent')).toEqual([]);
  });

  it('sin «barrio» delante no se perdona nada', () => {
    expect(nombres('calle 5 # 3-10 santa barvara')).toEqual([]);
    expect(nombres('calle 5 # 3-10 chicamoca')).toEqual([]);
  });

  it('una parte del nombre vale si es de un solo barrio', () => {
    expect(nombres('barrio gustavo')).toEqual(['Gustavo Jiménez']);
    expect(nombres('barrio jimenez, casa esquinera')).toEqual(['Gustavo Jiménez']);
    expect(nombres('barrio olaya')).toEqual(['Olaya Herrera']);
    // «Herrera» es de dos; «santa» y «san» no dicen nada.
    expect(nombres('barrio herrera')).toEqual([]);
    expect(nombres('barrio santa')).toEqual([]);
    expect(nombres('barrio san')).toEqual([]);
  });

  it('un barrio que no existe no se arrima a otro parecido', () => {
    expect(nombres('barrio la liberia')).toEqual([]);
    expect(nombres('barrio el rosal')).toEqual([]);
    expect(nombres('barrio villa margarita')).toEqual([]);
  });

  it('cuenta las letras de diferencia, y dos cambiadas de sitio como una', () => {
    expect(letrasDeDiferencia('chicamocha', 'chicamoca')).toBe(1);
    expect(letrasDeDiferencia('recreo', 'rerceo')).toBe(1);
    expect(letrasDeDiferencia('prado', 'prado')).toBe(0);
  });
});

describe('sectores y urbanizaciones', () => {
  it('un sector puede ser de dos barrios, y basta caer en uno', () => {
    const dichos = barrios.nombrados('urbanización cataluña');
    expect(dichos.map((d) => d.nombre)).toEqual(['Las Américas']);
    const alta = barrios.nombrados('barrio santa barbara alta');
    expect(alta.map((d) => d.nombre).sort()).toEqual(['Las Américas', 'Olaya Herrera']);
    expect(barrios.comprobar(centroDe(10), alta)).toMatchObject({ resultado: 'coincide', barrio: 'Olaya Herrera' });
    expect(barrios.comprobar(centroDe(13), alta)).toMatchObject({ resultado: 'coincide', barrio: 'Las Américas' });
    // Y no es Santa Bárbara, aunque el nombre la traiga dentro.
    expect(barrios.comprobar(centroDe(6), alta)).toMatchObject({ resultado: 'fuera' });
  });

  it('la forma corta de un barrio con etapas trae también la segunda', () => {
    expect(nombres('barrio libertador').sort()).toEqual(['Los Libertadores', 'Los Libertadores II']);
    expect(nombres('barrio el libertador').sort()).toEqual(['Los Libertadores', 'Los Libertadores II']);
  });

  it('un sector de las afueras se comprueba, pero no le pone nombre a un punto ni vale sin «barrio»', () => {
    expect(nombres('barrio los sauces')).toEqual(['Los Sauces']);
    expect(nombres('finca los sauces')).toEqual([]);
    expect(barrios.comprobar(centroDe(0), barrios.nombrados('barrio los sauces'))).toMatchObject({ resultado: 'coincide' });
    expect(barrios.comprobar(centroDe(6), barrios.nombrados('barrio los sauces'))).toMatchObject({ resultado: 'fuera' });
    expect(barrios.barrioDe(centroDe(0))).toBe('Centro');
  });

  it('el centro de un barrio queda dentro de él', () => {
    const c = barrios.centroDe('Chicamocha')!;
    expect(Math.abs(c.lat - centroDe(12).lat)).toBeLessThan(1e-6);
    expect(Math.abs(c.lng - centroDe(12).lng)).toBeLessThan(1e-6);
    expect(barrios.centroDe('No Existe')).toBeNull();
  });
});

describe('el punto contra el barrio', () => {
  const dichos = (texto: string) => barrios.nombrados(texto);

  it('dentro coincide', () => {
    expect(barrios.comprobar(centroDe(0), dichos('barrio Centro'))).toEqual({ resultado: 'coincide', barrio: 'Centro' });
  });

  it('a menos de 40 m del borde también: el límite pasa por el eje de la calle', () => {
    const justoAfuera = { lat: LAT + PASO / 2, lng: LNG - 30 * UN_METRO_LNG };
    const masAfuera = { lat: LAT + PASO / 2, lng: LNG - 80 * UN_METRO_LNG };
    expect(barrios.comprobar(justoAfuera, dichos('barrio Centro'))).toMatchObject({ resultado: 'coincide' });
    const r = barrios.comprobar(masAfuera, dichos('barrio Centro'));
    expect(r).toMatchObject({ resultado: 'fuera', barrio: 'Centro' });
    expect(r.resultado === 'fuera' && Math.abs(r.metros - 80)).toBeLessThan(3);
    expect(TOLERANCIA_DEL_BORDE_M).toBe(40);
  });

  it('con dos barrios dichos basta con caer en uno', () => {
    expect(barrios.comprobar(centroDe(6), dichos('barrio Centro, cerca de Santa Bárbara'))).toMatchObject({ resultado: 'coincide', barrio: 'Santa Bárbara' });
  });

  it('sin barrio dicho, o con el límite mal trazado, no dice nada', () => {
    expect(barrios.comprobar(centroDe(0), [])).toEqual({ resultado: 'sin_barrio' });
    expect(barrios.comprobar(centroDe(0), dichos('barrio El Recreo'))).toEqual({ resultado: 'sin_barrio' });
  });

  it('en qué barrio cae un punto, también con los de límite dudoso', () => {
    expect(barrios.barrioDe(centroDe(1))).toBe('San Martín');
    expect(barrios.barrioDe(centroDe(5))).toBe('El Recreo');
    expect(barrios.barrioDe(centroDe(0, 5))).toBeNull();
  });

  it('la distancia al borde se mide en metros', () => {
    expect(Math.abs(metrosAlBorde({ lat: LAT + PASO / 2, lng: LNG - 100 * UN_METRO_LNG }, cuadro(0).map(([lat, lng]) => ({ lat, lng }))) - 100)).toBeLessThan(2);
  });
});
