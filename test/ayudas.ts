import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { Jwks } from '../src/infra/jwt.ts';

export const claves = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const jwks: Jwks = { keys: [{ ...claves.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] };

export function firmar(payload: Record<string, unknown>, clave: KeyObject = claves.privateKey, kid = 'k1'): string {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), clave).toString('base64url')}`;
}
