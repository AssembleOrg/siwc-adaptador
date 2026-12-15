// Inicio de autorización y procesamiento del callback (sign-in.md §2-§3). Puro salvo el azar inyectable.

import { createHash, randomBytes } from 'node:crypto';
import {
  CLIENTE_DINAMICO,
  PUERTO_CALLBACK,
  RECURSO,
  RUTA_CALLBACK,
  SCOPES_IDENTIDAD,
  SCOPES_PLAN,
  URL_AUTORIZAR,
} from '../dominio/contrato.ts';

export type Intento = {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  /** null = registración nueva (dynamic_agent_client). */
  clientIdEsperado: string | null;
};

export type OpcionesIntento = {
  hostId: string;
  nombreApp: string;
  puerto?: number;
  /** Reautorización: client_id emitido guardado. */
  clientId?: string;
  idTokenHint?: string;
  loginHint?: string;
  /** Solo cuando la persona pide habilitar el plan después de haberlo rechazado. */
  pedirConsentimiento?: boolean;
  azar?: (n: number) => Buffer;
};

export const base64url = (b: Buffer): string => b.toString('base64url');

export function desafioPkce(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

const FORMATOS_HOST = [/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, /^urn:ietf:params:oauth:jwk-thumbprint:/, /^did:key:/];

export function hostIdValido(id: string): boolean {
  return FORMATOS_HOST.some((r) => r.test(id));
}

export function crearIntento(o: OpcionesIntento): Intento {
  if (!hostIdValido(o.hostId)) throw new Error('ext_agent_host_id con formato no aceptado');
  const azar = o.azar ?? randomBytes;
  const state = base64url(azar(32));
  const nonce = base64url(azar(32));
  const verifier = base64url(azar(48));
  const redirectUri = `http://127.0.0.1:${o.puerto ?? PUERTO_CALLBACK}${RUTA_CALLBACK}`;
  const p = new URLSearchParams();
  const nuevo = !o.clientId;
  p.set('client_id', nuevo ? CLIENTE_DINAMICO : o.clientId!);
  if (nuevo) p.set('agent_name_hint', o.nombreApp);
  p.set('ext_agent_host_id', o.hostId);
  if (!nuevo && o.idTokenHint) p.set('id_token_hint', o.idTokenHint);
  if (!nuevo && o.loginHint) p.set('login_hint', o.loginHint);
  p.set('response_type', 'code');
  p.set('redirect_uri', redirectUri);
  p.set('scope', [...SCOPES_IDENTIDAD, ...SCOPES_PLAN].join(' '));
  p.set('resource', RECURSO);
  p.set('state', state);
  p.set('nonce', nonce);
  p.set('code_challenge_method', 'S256');
  p.set('code_challenge', desafioPkce(verifier));
  if (o.pedirConsentimiento) p.set('prompt', 'consent');
  return { url: `${URL_AUTORIZAR}?${p.toString()}`, state, nonce, verifier, redirectUri, clientIdEsperado: nuevo ? null : o.clientId! };
}

export type ResultadoCallback =
  | { tipo: 'codigo'; code: string; clientId: string; scope?: string }
  | { tipo: 'rechazado' };

export class CallbackInvalido extends Error {
  override name = 'CallbackInvalido';
}

export function procesarCallback(intento: Intento, q: URLSearchParams): ResultadoCallback {
  // 1) state primero, incluso con error.
  if (q.get('state') !== intento.state) throw new CallbackInvalido('state no coincide');
  const error = q.get('error');
  if (error === 'access_denied') return { tipo: 'rechazado' };
  if (error) throw new CallbackInvalido(`error OAuth: ${error}`);
  const code = q.get('code');
  if (!code) throw new CallbackInvalido('falta code');
  const devuelto = q.get('client_id');
  if (intento.clientIdEsperado === null) {
    if (!devuelto) throw new CallbackInvalido('registración incompleta: el callback no trajo client_id emitido');
    if (devuelto === CLIENTE_DINAMICO) throw new CallbackInvalido('client_id devuelto inválido');
    return { tipo: 'codigo', code, clientId: devuelto, scope: q.get('scope') ?? undefined };
  }
  if (devuelto && devuelto !== intento.clientIdEsperado) throw new CallbackInvalido('el callback trajo otro client_id: no se reemplaza la registración');
  return { tipo: 'codigo', code, clientId: intento.clientIdEsperado, scope: q.get('scope') ?? undefined };
}

/** Para logs: la URL puede llevar id_token_hint. */
export function urlRedactada(url: string): string {
  const u = new URL(url);
  if (u.searchParams.has('id_token_hint')) u.searchParams.set('id_token_hint', '[redactado]');
  return u.toString();
}
