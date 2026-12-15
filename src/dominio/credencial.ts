import { SCOPE_PERMISO_PLAN } from './contrato.ts';

/** Registro de credenciales de una registración (un client_id emitido + una identidad validada). */
export type Credencial = {
  email?: string;
  issuer: string;
  subject: string;
  client_id: string;
  ext_agent_host_id: string;
  id_token: string;
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scopes: string[];
  /** ISO UTC del momento en que se recibió la respuesta del token. */
  saved_at: string;
};

export function permitePlan(c: Pick<Credencial, 'scopes'>): boolean {
  return c.scopes.includes(SCOPE_PERMISO_PLAN);
}

export function venceEnMs(c: Pick<Credencial, 'saved_at' | 'expires_in'>): number {
  return Date.parse(c.saved_at) + c.expires_in * 1000;
}

/** Refrescar con margen (por defecto 5 min antes del vencimiento de 1 h). */
export function necesitaRefresh(c: Pick<Credencial, 'saved_at' | 'expires_in'>, ahoraMs: number, margenMs = 5 * 60_000): boolean {
  return ahoraMs >= venceEnMs(c) - margenMs;
}

/** Copia segura para mostrar/loguear: nunca tokens. */
export function resumen(c: Credencial): Record<string, unknown> {
  return {
    email: c.email,
    subject: c.subject,
    client_id: c.client_id,
    ext_agent_host_id: c.ext_agent_host_id,
    scopes: c.scopes,
    permite_plan: permitePlan(c),
    vence: new Date(venceEnMs(c)).toISOString(),
  };
}
