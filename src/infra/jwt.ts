// Validación del ID token (sign-in.md §4) con node:crypto, sin dependencias.

import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';

export type Jwks = { keys: Array<JsonWebKey & { kid?: string; alg?: string }> };

export type ReclamosId = {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  iat?: number;
  nonce?: string;
  email?: string;
  [k: string]: unknown;
};

export class IdTokenInvalido extends Error {
  override name = 'IdTokenInvalido';
}

const ALG: Record<string, string> = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512', ES256: 'sha256', ES384: 'sha384' };

export function verificarIdToken(
  token: string,
  jwks: Jwks,
  esperado: { iss: string; aud: string; nonce: string; ahoraSeg: number; toleranciaSeg?: number },
): ReclamosId {
  const partes = token.split('.');
  if (partes.length !== 3) throw new IdTokenInvalido('formato');
  const [h64, p64, s64] = partes as [string, string, string];
  const cab = JSON.parse(Buffer.from(h64, 'base64url').toString()) as { alg?: string; kid?: string };
  const hash = cab.alg ? ALG[cab.alg] : undefined;
  if (!hash) throw new IdTokenInvalido(`alg no admitido: ${cab.alg}`);
  const candidatas = jwks.keys.filter((k) => !cab.kid || k.kid === cab.kid);
  if (candidatas.length === 0) throw new IdTokenInvalido('kid desconocido');
  const datos = Buffer.from(`${h64}.${p64}`);
  const firma = Buffer.from(s64, 'base64url');
  const ok = candidatas.some((jwk) => {
    try {
      const clave = createPublicKey({ key: jwk, format: 'jwk' });
      return verify(hash, datos, cab.alg!.startsWith('ES') ? { key: clave, dsaEncoding: 'ieee-p1363' } : clave, firma);
    } catch {
      return false;
    }
  });
  if (!ok) throw new IdTokenInvalido('firma');
  const r = JSON.parse(Buffer.from(p64, 'base64url').toString()) as ReclamosId;
  const tol = esperado.toleranciaSeg ?? 60;
  if (r.iss !== esperado.iss) throw new IdTokenInvalido('iss');
  const auds = Array.isArray(r.aud) ? r.aud : [r.aud];
  if (!auds.includes(esperado.aud)) throw new IdTokenInvalido('aud');
  if (typeof r.exp !== 'number' || r.exp + tol < esperado.ahoraSeg) throw new IdTokenInvalido('vencido');
  if (r.nonce !== esperado.nonce) throw new IdTokenInvalido('nonce');
  if (typeof r.sub !== 'string' || !r.sub) throw new IdTokenInvalido('sub');
  return r;
}
