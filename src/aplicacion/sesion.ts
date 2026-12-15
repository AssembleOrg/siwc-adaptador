// Casos de uso de sesión: completar login, obtener token vigente (refresh serializado), cerrar sesión.
// Depende solo de puertos (almacén, cliente OAuth, reloj).

import { EMISOR } from '../dominio/contrato.ts';
import { necesitaRefresh, permitePlan, type Credencial } from '../dominio/credencial.ts';
import { ERRORES_REFRESH_TERMINALES } from '../dominio/errores.ts';
import type { AlmacenCredenciales } from '../infra/almacen-archivo.ts';
import { verificarIdToken } from '../infra/jwt.ts';
import { ErrorOAuth, type ClienteOAuth, type RespuestaToken } from '../infra/oauth-http.ts';
import type { Intento } from './autorizacion.ts';

export class RequiereLogin extends Error {
  override name = 'RequiereLogin';
}
export class PlanNoHabilitado extends Error {
  override name = 'PlanNoHabilitado';
}

type Reloj = () => number;

export class Sesion {
  private refrescando = new Map<string, Promise<Credencial>>();

  private readonly almacen: AlmacenCredenciales;
  private readonly oauth: ClienteOAuth;
  private readonly reloj: Reloj;

  constructor(almacen: AlmacenCredenciales, oauth: ClienteOAuth, reloj: Reloj = Date.now) {
    this.almacen = almacen;
    this.oauth = oauth;
    this.reloj = reloj;
  }

  /** Canje del código + validación del ID token y del permiso de plan + guardado. */
  async completarLogin(intento: Intento, code: string, clientId: string): Promise<Credencial> {
    const t = await this.oauth.canjear({ clientId, code, verifier: intento.verifier, redirectUri: intento.redirectUri });
    if (!t.id_token) throw new Error('la respuesta del token no trajo id_token');
    const reclamos = verificarIdToken(t.id_token, await this.oauth.jwks(), {
      iss: EMISOR,
      aud: clientId,
      nonce: intento.nonce,
      ahoraSeg: Math.floor(this.reloj() / 1000),
    });
    const previa = await this.almacen.leer(clientId);
    if (previa?.subject && previa.subject !== reclamos.sub) throw new Error('la identidad no coincide con la cuenta seleccionada');
    const cred = this.armar(t, {
      email: reclamos.email,
      subject: reclamos.sub,
      client_id: clientId,
      ext_agent_host_id: await this.almacen.hostId(),
      id_token: t.id_token,
    });
    await this.almacen.guardar(cred);
    return cred;
  }

  private armar(t: RespuestaToken, base: Pick<Credencial, 'email' | 'subject' | 'client_id' | 'ext_agent_host_id' | 'id_token'>): Credencial {
    return {
      ...base,
      issuer: EMISOR,
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      token_type: t.token_type ?? 'Bearer',
      expires_in: t.expires_in,
      scopes: (t.scope ?? '').split(' ').filter(Boolean).sort(),
      saved_at: new Date(this.reloj()).toISOString(),
    };
  }

  /** Access token vigente con permiso de plan. Refresca si hace falta; refrescos del mismo cliente serializados. */
  async tokenVigente(clientId: string): Promise<Credencial> {
    const c = await this.almacen.leer(clientId);
    if (!c || !c.refresh_token) throw new RequiereLogin('no hay sesión guardada');
    if (!permitePlan(c)) throw new PlanNoHabilitado('la sesión no tiene permiso para usar el plan (chatgpt.tokens.use.direct)');
    if (!necesitaRefresh(c, this.reloj())) return c;
    return this.refrescar(clientId);
  }

  refrescar(clientId: string): Promise<Credencial> {
    const enCurso = this.refrescando.get(clientId);
    if (enCurso) return enCurso;
    const p = (async () => {
      // Releer dentro de la sección crítica: otro refresh pudo rotar el token.
      const c = await this.almacen.leer(clientId);
      if (!c || !c.refresh_token) throw new RequiereLogin('no hay sesión guardada');
      try {
        const t = await this.oauth.refrescar({ clientId, refreshToken: c.refresh_token });
        // Token, vencimiento, scopes y refresh rotado se reemplazan juntos.
        const nueva = this.armar(t, { email: c.email, subject: c.subject, client_id: c.client_id, ext_agent_host_id: c.ext_agent_host_id, id_token: t.id_token ?? c.id_token });
        await this.almacen.guardar(nueva);
        return nueva;
      } catch (e) {
        if (e instanceof ErrorOAuth && e.codigo && ERRORES_REFRESH_TERMINALES.has(e.codigo)) {
          throw new RequiereLogin(`refresh terminal: ${e.codigo}`);
        }
        throw e; // red/5xx: se conservan las credenciales.
      }
    })().finally(() => this.refrescando.delete(clientId));
    this.refrescando.set(clientId, p);
    return p;
  }

  /** Cierra sesión: intenta revocar y limpia tokens; conserva client_id y host ID. */
  async cerrar(clientId: string): Promise<{ revocacionConfirmada: boolean }> {
    const c = await this.almacen.leer(clientId);
    let confirmada = false;
    if (c?.refresh_token) {
      for (let i = 0; i < 3 && !confirmada; i++) {
        try {
          await this.oauth.revocar({ clientId, refreshToken: c.refresh_token });
          confirmada = true;
        } catch {
          await new Promise((r) => setTimeout(r, 500 * 2 ** i));
        }
      }
    }
    await this.almacen.borrarTokens(clientId);
    return { revocacionConfirmada: confirmada };
  }
}
