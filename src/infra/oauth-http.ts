// Endpoints OAuth de OpenAI (token, refresh, revocación, JWKS). Cliente público: sin secreto.

import { EMISOR, RECURSO, URL_CONFIG_OIDC, URL_TOKEN } from '../dominio/contrato.ts';
import type { Jwks } from './jwt.ts';

export type RespuestaToken = {
  access_token: string;
  refresh_token: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
  scope: string;
  earliest_refresh_at?: number | string;
};

export class ErrorOAuth extends Error {
  override name = 'ErrorOAuth';
  readonly status: number;
  readonly codigo: string | undefined;
  constructor(status: number, codigo: string | undefined) {
    super(`OAuth ${status}${codigo ? ` ${codigo}` : ''}`);
    this.status = status;
    this.codigo = codigo;
  }
}

export interface ClienteOAuth {
  canjear(p: { clientId: string; code: string; verifier: string; redirectUri: string }): Promise<RespuestaToken>;
  refrescar(p: { clientId: string; refreshToken: string }): Promise<RespuestaToken>;
  revocar(p: { clientId: string; refreshToken: string }): Promise<void>;
  jwks(): Promise<Jwks>;
}

type Fetch = typeof fetch;

export class ClienteOAuthHttp implements ClienteOAuth {
  private configOidc?: Promise<{ jwks_uri: string; revocation_endpoint: string; issuer: string }>;
  private readonly f: Fetch;
  constructor(f: Fetch = fetch) {
    this.f = f;
  }

  private async form(url: string, campos: Record<string, string>): Promise<Response> {
    return this.f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(campos).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  }

  private async token(campos: Record<string, string>): Promise<RespuestaToken> {
    const r = await this.form(URL_TOKEN, campos);
    const cuerpo = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new ErrorOAuth(r.status, typeof cuerpo.error === 'string' ? cuerpo.error : undefined);
    return cuerpo as unknown as RespuestaToken;
  }

  canjear(p: { clientId: string; code: string; verifier: string; redirectUri: string }): Promise<RespuestaToken> {
    return this.token({
      grant_type: 'authorization_code',
      client_id: p.clientId,
      code: p.code,
      code_verifier: p.verifier,
      redirect_uri: p.redirectUri,
      resource: RECURSO,
    });
  }

  refrescar(p: { clientId: string; refreshToken: string }): Promise<RespuestaToken> {
    // Sin `scope`: conserva la concesión.
    return this.token({ grant_type: 'refresh_token', client_id: p.clientId, refresh_token: p.refreshToken, resource: RECURSO });
  }

  private oidc() {
    this.configOidc ??= this.f(URL_CONFIG_OIDC, { signal: AbortSignal.timeout(15_000) }).then(async (r) => {
      if (!r.ok) throw new ErrorOAuth(r.status, 'openid_configuration');
      const c = (await r.json()) as { jwks_uri: string; revocation_endpoint: string; issuer: string };
      if (c.issuer !== EMISOR) throw new Error(`issuer inesperado: ${c.issuer}`);
      return c;
    });
    return this.configOidc;
  }

  async revocar(p: { clientId: string; refreshToken: string }): Promise<void> {
    const { revocation_endpoint } = await this.oidc();
    const r = await this.form(revocation_endpoint, { token: p.refreshToken, token_type_hint: 'refresh_token', client_id: p.clientId });
    if (r.status !== 200) throw new ErrorOAuth(r.status, 'revocation');
  }

  async jwks(): Promise<Jwks> {
    const { jwks_uri } = await this.oidc();
    const r = await this.f(jwks_uri, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new ErrorOAuth(r.status, 'jwks');
    return (await r.json()) as Jwks;
  }
}
