// Catálogo de modelos y Responses en streaming con el access token de SIWC.
// Todo pedido pasa por validarPedido (contrato de la preview).

import { URL_API, validarPedido, type PedidoResponses } from '../dominio/contrato.ts';
import { FallaSiwc } from '../dominio/errores.ts';
import { leerSse } from './sse.ts';

export type Modelo = { slug: string; display_name: string; [k: string]: unknown };

export type EventoResponses = { type: string; [k: string]: unknown };

export interface ClienteModelos {
  listarModelos(accessToken: string): Promise<Modelo[]>;
  responder(accessToken: string, pedido: PedidoResponses, señal?: AbortSignal): AsyncGenerator<EventoResponses>;
}

type Fetch = typeof fetch;

async function falla(r: Response): Promise<FallaSiwc> {
  const requestId = r.headers.get('x-request-id') ?? undefined;
  const texto = await r.text().catch(() => '');
  let code: string | undefined;
  let param: string | undefined;
  let mensaje: string | undefined;
  try {
    const j = JSON.parse(texto) as { error?: { code?: string; param?: string; message?: string }; detail?: string };
    code = j.error?.code;
    param = j.error?.param;
    mensaje = j.error?.message ?? j.detail;
  } catch {
    mensaje = texto.slice(0, 200) || undefined;
  }
  return new FallaSiwc({ status: r.status, code, param, mensaje, requestId });
}

export class ClienteModelosHttp implements ClienteModelos {
  private readonly f: Fetch;
  private readonly base: string;
  constructor(f: Fetch = fetch, base = URL_API) {
    this.f = f;
    this.base = base;
  }

  async listarModelos(accessToken: string): Promise<Modelo[]> {
    const r = await this.f(`${this.base}/models`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw await falla(r);
    const j = (await r.json()) as { models?: Array<Modelo & { visibility?: string }> };
    // Conserva el orden del servidor y solo los visibles («visibility: list»).
    return (j.models ?? []).filter((m) => m.visibility === 'list');
  }

  async *responder(accessToken: string, pedido: PedidoResponses, señal?: AbortSignal): AsyncGenerator<EventoResponses> {
    validarPedido(pedido as unknown as Record<string, unknown>);
    const r = await this.f(`${this.base}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(pedido),
      signal: señal,
    });
    if (!r.ok || !r.body) throw await falla(r);
    for await (const ev of leerSse(r.body as unknown as AsyncIterable<Uint8Array>)) {
      if (ev.data === '[DONE]') return;
      let j: EventoResponses;
      try {
        j = JSON.parse(ev.data) as EventoResponses;
      } catch {
        continue;
      }
      yield j;
    }
  }
}
