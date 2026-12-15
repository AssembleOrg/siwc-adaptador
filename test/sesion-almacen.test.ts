import { mkdtemp, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { crearIntento } from '../src/aplicacion/autorizacion.ts';
import { PlanNoHabilitado, RequiereLogin, Sesion } from '../src/aplicacion/sesion.ts';
import type { Credencial } from '../src/dominio/credencial.ts';
import { AlmacenArchivo } from '../src/infra/almacen-archivo.ts';
import { ErrorOAuth, type ClienteOAuth, type RespuestaToken } from '../src/infra/oauth-http.ts';
import { firmar, jwks } from './ayudas.ts';

const SCOPE = 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke';
const nuevoDir = () => mkdtemp(join(tmpdir(), 'siwc-'));

class OAuthFalso implements ClienteOAuth {
  refrescos = 0;
  revocados: string[] = [];
  nonce = '';
  sub = 'user-1';
  scope = SCOPE;
  errorRefresh?: ErrorOAuth;
  async canjear(p: { clientId: string }): Promise<RespuestaToken> {
    return {
      access_token: 'acc-1',
      refresh_token: 'ref-1',
      id_token: firmar({ iss: 'https://auth.openai.com', aud: p.clientId, sub: this.sub, nonce: this.nonce, exp: Math.floor(Date.now() / 1000) + 600, email: 'a@b.c' }),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: this.scope,
    };
  }
  async refrescar(p: { refreshToken: string }): Promise<RespuestaToken> {
    this.refrescos++;
    await new Promise((r) => setTimeout(r, 20));
    if (this.errorRefresh) throw this.errorRefresh;
    const n = Number(p.refreshToken.split('-')[1]) + 1;
    return { access_token: `acc-${n}`, refresh_token: `ref-${n}`, token_type: 'Bearer', expires_in: 3600, scope: SCOPE };
  }
  async revocar(p: { refreshToken: string }): Promise<void> {
    this.revocados.push(p.refreshToken);
  }
  async jwks() {
    return jwks;
  }
}

async function preparar(reloj = () => Date.now()) {
  const dir = await nuevoDir();
  const almacen = new AlmacenArchivo(dir);
  const oauth = new OAuthFalso();
  const sesion = new Sesion(almacen, oauth, reloj);
  const intento = crearIntento({ hostId: await almacen.hostId(), nombreApp: 'x' });
  oauth.nonce = intento.nonce;
  return { dir, almacen, oauth, sesion, intento };
}

describe('almacén de credenciales', () => {
  it('directorio 0700, archivos 0600, sin temporales sobrantes', async () => {
    const { dir, sesion, intento } = await preparar();
    await sesion.completarLogin(intento, 'code', 'oaiapp_1');
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'oaiapp_1.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'host.json'))).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('host ID estable entre lecturas', async () => {
    const a = new AlmacenArchivo(await nuevoDir());
    expect(await a.hostId()).toBe(await a.hostId());
    expect(await a.hostId()).toMatch(/^urn:uuid:/);
  });

  it('no mezcla registraciones: mismo client_id con otra identidad se rechaza', async () => {
    const a = new AlmacenArchivo(await nuevoDir());
    const c = { client_id: 'oaiapp_1', subject: 's1' } as Credencial;
    await a.guardar(c);
    await expect(a.guardar({ ...c, subject: 's2' })).rejects.toThrow(/otra identidad/);
  });

  it('rechaza client_id con caracteres de ruta', async () => {
    const a = new AlmacenArchivo(await nuevoDir());
    await expect(a.leer('../../etc/passwd')).rejects.toThrow();
  });
});

describe('sesión', () => {
  it('login completo guarda identidad, host ID y scopes', async () => {
    const { sesion, intento, almacen } = await preparar();
    const c = await sesion.completarLogin(intento, 'code', 'oaiapp_1');
    expect(c.subject).toBe('user-1');
    expect(c.ext_agent_host_id).toBe(await almacen.hostId());
    expect(c.scopes).toContain('chatgpt.tokens.use.direct');
  });

  it('nonce distinto = login rechazado', async () => {
    const { sesion, intento, oauth } = await preparar();
    oauth.nonce = 'otro';
    await expect(sesion.completarLogin(intento, 'code', 'oaiapp_1')).rejects.toThrow(/nonce/);
  });

  it('sin chatgpt.tokens.use.direct no se usa el plan', async () => {
    const { sesion, intento, oauth } = await preparar();
    oauth.scope = 'openid profile email offline_access';
    await sesion.completarLogin(intento, 'code', 'oaiapp_1');
    await expect(sesion.tokenVigente('oaiapp_1')).rejects.toBeInstanceOf(PlanNoHabilitado);
  });

  it('refresca cerca del vencimiento y serializa refrescos concurrentes (token rotativo)', async () => {
    let ahora = Date.now();
    const { sesion, intento, oauth, almacen } = await preparar(() => ahora);
    await sesion.completarLogin(intento, 'code', 'oaiapp_1');
    expect((await sesion.tokenVigente('oaiapp_1')).access_token).toBe('acc-1');
    expect(oauth.refrescos).toBe(0);
    ahora += 56 * 60_000;
    const [a, b, c] = await Promise.all([sesion.tokenVigente('oaiapp_1'), sesion.tokenVigente('oaiapp_1'), sesion.tokenVigente('oaiapp_1')]);
    expect(oauth.refrescos).toBe(1);
    expect(new Set([a.access_token, b.access_token, c.access_token])).toEqual(new Set(['acc-2']));
    expect((await almacen.leer('oaiapp_1'))!.refresh_token).toBe('ref-2');
  });

  it('refresh terminal pide login; error de red conserva credenciales', async () => {
    const { sesion, intento, oauth, almacen } = await preparar();
    await sesion.completarLogin(intento, 'code', 'oaiapp_1');
    oauth.errorRefresh = new ErrorOAuth(503, undefined);
    await expect(sesion.refrescar('oaiapp_1')).rejects.toBeInstanceOf(ErrorOAuth);
    expect((await almacen.leer('oaiapp_1'))!.refresh_token).toBe('ref-1');
    oauth.errorRefresh = new ErrorOAuth(400, 'refresh_token_reused');
    await expect(sesion.refrescar('oaiapp_1')).rejects.toBeInstanceOf(RequiereLogin);
  });

  it('cerrar revoca el refresh token y borra tokens conservando client_id y host', async () => {
    const { sesion, intento, oauth, almacen } = await preparar();
    await sesion.completarLogin(intento, 'code', 'oaiapp_1');
    expect(await sesion.cerrar('oaiapp_1')).toEqual({ revocacionConfirmada: true });
    expect(oauth.revocados).toEqual(['ref-1']);
    const c = (await almacen.leer('oaiapp_1'))!;
    expect([c.access_token, c.refresh_token, c.id_token]).toEqual(['', '', '']);
    expect(c.client_id).toBe('oaiapp_1');
    await expect(sesion.tokenVigente('oaiapp_1')).rejects.toBeInstanceOf(RequiereLogin);
  });
});
