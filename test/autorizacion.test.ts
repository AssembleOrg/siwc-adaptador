import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CallbackInvalido, crearIntento, desafioPkce, hostIdValido, procesarCallback, urlRedactada } from '../src/aplicacion/autorizacion.ts';

const HOST = 'urn:uuid:3f1c2b4a-9d8e-4c7b-a6f5-1e2d3c4b5a69';
let n = 0;
const azar = (k: number) => Buffer.alloc(k, ++n);

describe('inicio de autorización', () => {
  it('registración nueva: dynamic_agent_client + agent_name_hint + todos los parámetros del contrato', () => {
    const i = crearIntento({ hostId: HOST, nombreApp: 'Pistech AI', azar });
    const u = new URL(i.url);
    expect(u.origin + u.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
    const q = u.searchParams;
    expect(q.get('client_id')).toBe('dynamic_agent_client');
    expect(q.get('agent_name_hint')).toBe('Pistech AI');
    expect(q.get('ext_agent_host_id')).toBe(HOST);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('redirect_uri')).toBe('http://127.0.0.1:1455/auth/callback');
    expect(q.get('scope')).toBe('openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
    expect(q.get('resource')).toBe('https://api.openai.com/v1');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toBe(desafioPkce(i.verifier));
    expect(q.get('state')).toBe(i.state);
    expect(q.get('nonce')).toBe(i.nonce);
    expect(q.has('id_token_hint')).toBe(false);
    expect(q.has('prompt')).toBe(false);
    expect(i.clientIdEsperado).toBeNull();
  });

  it('nunca usa localhost y solo varía el puerto', () => {
    const i = crearIntento({ hostId: HOST, nombreApp: 'x', puerto: 54321 });
    expect(i.redirectUri).toBe('http://127.0.0.1:54321/auth/callback');
    expect(i.url).not.toMatch(/localhost/);
  });

  it('reautorización: client_id emitido, sin agent_name_hint, con hints', () => {
    const i = crearIntento({ hostId: HOST, nombreApp: 'x', clientId: 'oaiapp_123', idTokenHint: 'tok', loginHint: 'a@b.c' });
    const q = new URL(i.url).searchParams;
    expect(q.get('client_id')).toBe('oaiapp_123');
    expect(q.has('agent_name_hint')).toBe(false);
    expect(q.get('id_token_hint')).toBe('tok');
    expect(q.get('login_hint')).toBe('a@b.c');
    expect(i.clientIdEsperado).toBe('oaiapp_123');
  });

  it('state, nonce y verifier frescos en cada intento', () => {
    const a = crearIntento({ hostId: HOST, nombreApp: 'x' });
    const b = crearIntento({ hostId: HOST, nombreApp: 'x' });
    expect(a.state).not.toBe(b.state);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.verifier.length).toBeGreaterThanOrEqual(43);
  });

  it('PKCE S256 = base64url(sha256(verifier)) sin relleno', () => {
    const v = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(desafioPkce(v)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(desafioPkce(v)).toBe(createHash('sha256').update(v).digest('base64url'));
  });

  it('valida el formato del host ID', () => {
    expect(hostIdValido(HOST)).toBe(true);
    expect(hostIdValido('urn:ietf:params:oauth:jwk-thumbprint:sha-256:abc')).toBe(true);
    expect(hostIdValido('did:key:z6Mk')).toBe(true);
    expect(hostIdValido('usuario@ejemplo')).toBe(false);
    expect(() => crearIntento({ hostId: 'mi-laptop', nombreApp: 'x' })).toThrow();
  });

  it('redacta id_token_hint para logs', () => {
    const i = crearIntento({ hostId: HOST, nombreApp: 'x', clientId: 'oaiapp_1', idTokenHint: 'secreto' });
    expect(urlRedactada(i.url)).not.toMatch(/secreto/);
  });
});

describe('callback', () => {
  const nuevo = () => crearIntento({ hostId: HOST, nombreApp: 'x' });
  const q = (o: Record<string, string>) => new URLSearchParams(o);

  it('valida state antes que nada (incluso con error)', () => {
    const i = nuevo();
    expect(() => procesarCallback(i, q({ state: 'otro', code: 'c', client_id: 'oaiapp_1' }))).toThrow(CallbackInvalido);
    expect(() => procesarCallback(i, q({ state: 'otro', error: 'access_denied' }))).toThrow(CallbackInvalido);
  });

  it('access_denied corta sin canje', () => {
    const i = nuevo();
    expect(procesarCallback(i, q({ state: i.state, error: 'access_denied' }))).toEqual({ tipo: 'rechazado' });
  });

  it('registración nueva sin client_id emitido = incompleta', () => {
    const i = nuevo();
    expect(() => procesarCallback(i, q({ state: i.state, code: 'c' }))).toThrow(/incompleta/);
    expect(() => procesarCallback(i, q({ state: i.state, code: 'c', client_id: 'dynamic_agent_client' }))).toThrow();
  });

  it('registración nueva OK devuelve el client_id emitido', () => {
    const i = nuevo();
    expect(procesarCallback(i, q({ state: i.state, code: 'c', client_id: 'oaiapp_9', scope: 'openid' }))).toEqual({ tipo: 'codigo', code: 'c', clientId: 'oaiapp_9', scope: 'openid' });
  });

  it('reautorización: rechaza otro client_id y tolera que falte', () => {
    const i = crearIntento({ hostId: HOST, nombreApp: 'x', clientId: 'oaiapp_1' });
    expect(() => procesarCallback(i, q({ state: i.state, code: 'c', client_id: 'oaiapp_2' }))).toThrow(/otro client_id/);
    expect(procesarCallback(i, q({ state: i.state, code: 'c' }))).toMatchObject({ clientId: 'oaiapp_1' });
  });
});
