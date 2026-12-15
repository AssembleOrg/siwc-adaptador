// Contrato de la ruta «ChatGPT plan usage» de Sign in with ChatGPT (preview).
// Fuente: developers.openai.com/siwc/token-sharing-open-source/* (leído 2026-12-15).
// Todo lo que el adaptador manda a OpenAI pasa por `validarPedido`: si la documentación cambia,
// se cambia acá y en sus tests, no en cada llamada.

export const EMISOR = 'https://auth.openai.com';
export const URL_AUTORIZAR = 'https://auth.openai.com/api/accounts/authorize';
export const URL_TOKEN = 'https://auth.openai.com/api/accounts/oauth/token';
export const URL_CONFIG_OIDC = 'https://auth.openai.com/.well-known/openid-configuration';
export const RECURSO = 'https://api.openai.com/v1';
export const URL_API = 'https://api.openai.com/v1';
export const CLIENTE_DINAMICO = 'dynamic_agent_client';
export const SCOPES_IDENTIDAD = ['openid', 'profile', 'email'] as const;
export const SCOPES_PLAN = ['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'] as const;
export const SCOPE_PERMISO_PLAN = 'chatgpt.tokens.use.direct';
export const RUTA_CALLBACK = '/auth/callback';
export const PUERTO_CALLBACK = 1455;

/** Campos de Responses que la preview rechaza («Unsupported fields: Omit …»). */
export const CAMPOS_NO_SOPORTADOS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  // «Omit previous_response_id over HTTP and send the required history in input».
  'previous_response_id',
] as const;

/** Herramientas alojadas que la ruta no acepta (y la generación de imágenes, excluida del MVP). */
export const HERRAMIENTAS_NO_SOPORTADAS = [
  'image_generation',
  'file_search',
  'code_interpreter',
  'computer_use_preview',
  'computer',
  'mcp',
  'tool_search',
  'programmatic_tool_calling',
  'local_shell',
  'shell',
] as const;

export type HerramientaFuncion = {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
};

/** «Group function/custom tools in namespaces». */
export type EspacioHerramientas = {
  type: 'namespace';
  name: string;
  description: string;
  tools: HerramientaFuncion[];
};

export type HerramientaPedido = EspacioHerramientas | { type: 'web_search' };

export type ItemEntrada =
  | { type?: 'message'; role: 'user' | 'assistant' | 'developer'; content: string | unknown[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string; namespace?: string }
  | { type: 'function_call_output'; call_id: string; output: string }
  | { type: 'reasoning'; [k: string]: unknown };

export type PedidoResponses = {
  model: string;
  input: ItemEntrada[];
  instructions?: string;
  tools?: HerramientaPedido[];
  tool_choice?: 'auto' | 'none' | 'required';
  reasoning?: { effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' };
  include?: string[];
  store: false;
  stream: true;
};

export class PedidoInvalido extends Error {
  override name = 'PedidoInvalido';
}

/**
 * Valida el cuerpo antes de mandarlo. Tira `PedidoInvalido` con el motivo: nunca «arregla» en silencio,
 * porque un campo inesperado indica un error de quien arma el pedido.
 */
export function validarPedido(pedido: Record<string, unknown>): asserts pedido is PedidoResponses {
  if (typeof pedido.model !== 'string' || pedido.model.length === 0) throw new PedidoInvalido('falta model');
  if (pedido.store !== false) throw new PedidoInvalido('store tiene que ser false');
  if (pedido.stream !== true) throw new PedidoInvalido('stream tiene que ser true');
  for (const campo of CAMPOS_NO_SOPORTADOS) {
    if (campo in pedido) throw new PedidoInvalido(`campo no soportado por la ruta SIWC: ${campo}`);
  }
  if (!Array.isArray(pedido.input) || pedido.input.length === 0) throw new PedidoInvalido('input tiene que ser un arreglo no vacío');
  for (const item of pedido.input as Array<Record<string, unknown>>) {
    if (item?.role === 'system') throw new PedidoInvalido('los mensajes role:system se rechazan: usar instructions o developer');
  }
  if (pedido.tools !== undefined) {
    if (!Array.isArray(pedido.tools)) throw new PedidoInvalido('tools tiene que ser un arreglo');
    for (const h of pedido.tools as Array<Record<string, unknown>>) {
      const tipo = String(h?.type);
      if ((HERRAMIENTAS_NO_SOPORTADAS as readonly string[]).includes(tipo)) {
        throw new PedidoInvalido(`herramienta no soportada en la ruta SIWC: ${tipo}`);
      }
      if (tipo === 'function') throw new PedidoInvalido('las funciones van agrupadas en un namespace');
      if (tipo === 'namespace') {
        const internas = h.tools;
        if (!Array.isArray(internas) || internas.length === 0) throw new PedidoInvalido('namespace sin herramientas');
        for (const f of internas as Array<Record<string, unknown>>) {
          if (f?.type !== 'function') throw new PedidoInvalido(`dentro de un namespace solo van funciones, vino ${String(f?.type)}`);
        }
        continue;
      }
      if (tipo === 'web_search') continue;
      throw new PedidoInvalido(`tipo de herramienta desconocido: ${tipo}`);
    }
  }
}
