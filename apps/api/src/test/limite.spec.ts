import { describe, expect, it } from 'vitest';
import { claveDeLimite, esAcceso, esPosicion, rutaDeLimite, topePorMinuto } from '../common/limite';

const IP = '181.52.10.7';
const TOKEN_A = 'a'.repeat(43);
const TOKEN_B = 'b'.repeat(43);

describe('a nombre de quién se cuenta el límite de tasa', () => {
  it('dos conductores detrás de la misma IP no comparten el tope', () => {
    const uno = claveDeLimite({ url: '/v1/driver/rides/me', ip: IP, authorization: `Bearer ${TOKEN_A}` });
    const otro = claveDeLimite({ url: '/v1/driver/rides/me', ip: IP, authorization: `Bearer ${TOKEN_B}` });
    expect(uno).not.toBe(otro);
    expect(uno).not.toBe(IP);
  });

  it('el mismo conductor cae siempre en el mismo cubo, cambie o no de red', () => {
    const enWifi = claveDeLimite({ url: '/v1/driver/rides/x/accept', ip: '10.0.0.4', authorization: `Bearer ${TOKEN_A}` });
    const enDatos = claveDeLimite({ url: '/v1/driver/shift/open', ip: IP, authorization: `Bearer ${TOKEN_A}` });
    expect(enWifi).toBe(enDatos);
  });

  it('las posiciones tienen su propio cubo: no le quitan cupo a «Aceptar»', () => {
    const posicion = claveDeLimite({ url: '/v1/driver/position', ip: IP, authorization: `Bearer ${TOKEN_A}` });
    const aceptar = claveDeLimite({ url: '/v1/driver/rides/x/accept', ip: IP, authorization: `Bearer ${TOKEN_A}` });
    expect(posicion).not.toBe(aceptar);
    expect(posicion.startsWith('pos:')).toBe(true);
    // Y siguen siendo por conductor, no por IP.
    expect(posicion).not.toBe(claveDeLimite({ url: '/v1/driver/position', ip: IP, authorization: `Bearer ${TOKEN_B}` }));
    expect(esPosicion('/v1/driver/position?x=1')).toBe(true);
    expect(esPosicion('/v1/driver/rides/me')).toBe(false);
  });

  it('el token no queda escrito en la clave', () => {
    expect(claveDeLimite({ url: '/v1/driver/rides/me', ip: IP, authorization: `Bearer ${TOKEN_A}` })).not.toContain(TOKEN_A);
    expect(claveDeLimite({ url: '/v1/rides', ip: IP, apiKey: 'tax_secreta' })).not.toContain('tax_secreta');
  });

  it('los accesos van siempre por IP, traigan lo que traigan', () => {
    const conductor = `acceso-conductor:${IP}`;
    expect(claveDeLimite({ url: '/v1/auth/driver', ip: IP })).toBe(conductor);
    expect(claveDeLimite({ url: '/v1/auth/driver?x=1', ip: IP, authorization: `Bearer ${TOKEN_A}` })).toBe(conductor);
    expect(claveDeLimite({ url: '/v1/auth/session', ip: IP, apiKey: 'inventada' })).toBe(`acceso:${IP}`);
  });

  it('sin token ni clave, o con un token que no lo parece, se cuenta por IP', () => {
    expect(claveDeLimite({ url: '/v1/admin/rides', ip: IP })).toBe(IP);
    expect(claveDeLimite({ url: '/v1/driver/rides/me', ip: IP, authorization: 'Bearer corto' })).toBe(IP);
    expect(claveDeLimite({ url: '/v1/driver/rides/me', ip: IP, authorization: 'Basic abcdefghijklmnopqrstuvwxyz' })).toBe(IP);
  });

  it('la clave de API manda sobre el token', () => {
    const conClave = claveDeLimite({ url: '/v1/rides', ip: IP, apiKey: 'tax_una', authorization: `Bearer ${TOKEN_A}` });
    expect(conClave.startsWith('k:')).toBe(true);
  });

  it('reconoce las dos rutas de acceso y nada más', () => {
    expect(esAcceso('/v1/auth/driver')).toBe(true);
    expect(esAcceso('/v1/auth/session?next=/')).toBe(true);
    expect(esAcceso('/v1/auth/me')).toBe(false);
    expect(esAcceso('/v1/driver/position')).toBe(false);
  });

  it('los registros de clientes no gastan el cupo con que entran los conductores de esa red', () => {
    const registro = claveDeLimite({ url: '/v1/cliente/registro', ip: IP });
    expect(esAcceso('/v1/cliente/registro')).toBe(true);
    expect(registro).toBe(`registro:${IP}`);
    expect(claveDeLimite({ url: '/v1/auth/driver', ip: IP })).not.toBe(registro);
  });

  it('decide con la ruta resuelta, no con la url codificada', () => {
    // `POST /v1/auth/%73ession` llega al acceso de la oficina: debe contarse como acceso.
    const peticion = { url: '/v1/auth/%73ession', routeOptions: { url: '/v1/auth/session' } };
    expect(esAcceso(peticion.url)).toBe(false);
    expect(rutaDeLimite(peticion)).toBe('/v1/auth/session');
    expect(claveDeLimite({ url: rutaDeLimite(peticion), ip: IP })).toBe(`acceso:${IP}`);
    const posicion = { url: '/v1/driver/%70osition', routeOptions: { url: '/v1/driver/position' } };
    expect(esPosicion(rutaDeLimite(posicion))).toBe(true);
    // Sin ruta resuelta (un 404), queda la url.
    expect(rutaDeLimite({ url: '/no/existe' })).toBe('/no/existe');
    expect(rutaDeLimite({ url: '/no/existe', routeOptions: {} })).toBe('/no/existe');
  });

  it('el día que se anuncie la aplicación, los de una misma red alcanzan a registrarse', () => {
    const registro = '/v1/cliente/registro';
    expect(topePorMinuto(registro, claveDeLimite({ url: registro, ip: IP }))).toBe(150);
    // Donde se prueban claves ajenas, el tope sigue siendo bajo.
    // Los conductores, más: media flota entra por la misma red. Sus fallos se cuentan aparte.
    expect(topePorMinuto('/v1/auth/driver', `acceso-conductor:${IP}`)).toBe(60);
    expect(topePorMinuto('/v1/auth/session', `acceso:${IP}`)).toBe(20);
  });

  it('mirar un viaje compartido no le gasta el cupo a lo demás de esa red', () => {
    const ruta = '/v1/cliente/compartido/:enlace';
    const clave = claveDeLimite({ url: ruta, ip: IP });
    expect(clave).toBe(`compartido:${IP}`);
    expect(topePorMinuto(ruta, clave)).toBe(1200);
  });

  it('la clave de n8n tiene más cupo, y una inventada no', () => {
    expect(topePorMinuto('/v1/rides', claveDeLimite({ url: '/v1/rides', ip: IP, apiKey: 'tax_una' }))).toBe(600);
    expect(topePorMinuto('/v1/rides', claveDeLimite({ url: '/v1/rides', ip: IP }))).toBe(240);
    // Tres pestañas del panel en hora pico comparten la sesión (31/12/2026).
    expect(topePorMinuto('/v1/admin/rides', claveDeLimite({ url: '/v1/admin/rides', ip: IP, cookie: `tax_session=${'x'.repeat(43)}` }))).toBe(600);
    expect(topePorMinuto('/v1/driver/position', `pos:${IP}`)).toBe(120);
  });
});
