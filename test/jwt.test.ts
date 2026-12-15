import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { IdTokenInvalido, verificarIdToken } from '../src/infra/jwt.ts';
import { claves, firmar, jwks } from './ayudas.ts';

const privateKey = claves.privateKey;
const otra = generateKeyPairSync('rsa', { modulusLength: 2048 });

const AHORA = 1_800_000_000;
const ok = { iss: 'https://auth.openai.com', aud: 'oaiapp_1', sub: 'user-1', nonce: 'n1', exp: AHORA + 300, email: 'a@b.c' };
const esp = { iss: 'https://auth.openai.com', aud: 'oaiapp_1', nonce: 'n1', ahoraSeg: AHORA };

describe('ID token', () => {
  it('acepta uno válido', () => {
    expect(verificarIdToken(firmar(ok), jwks, esp).sub).toBe('user-1');
  });
  it.each([
    ['firma', firmar(ok, otra.privateKey)],
    ['iss', firmar({ ...ok, iss: 'https://evil' })],
    ['aud', firmar({ ...ok, aud: 'oaiapp_2' })],
    ['nonce', firmar({ ...ok, nonce: 'n2' })],
    ['vencido', firmar({ ...ok, exp: AHORA - 3600 })],
    ['kid desconocido', firmar(ok, privateKey, 'k9')],
  ])('rechaza %s', (_, tok) => {
    expect(() => verificarIdToken(tok, jwks, esp)).toThrow(IdTokenInvalido);
  });
  it('rechaza alg none', () => {
    const h = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(ok)).toString('base64url');
    expect(() => verificarIdToken(`${h}.${p}.`, jwks, esp)).toThrow(/alg/);
  });
  it('acepta aud como arreglo', () => {
    expect(verificarIdToken(firmar({ ...ok, aud: ['x', 'oaiapp_1'] }), jwks, esp).sub).toBe('user-1');
  });
});
