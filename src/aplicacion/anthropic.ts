// Traductor Anthropic Messages ⇄ OpenAI Responses (ruta SIWC), para clientes que hablan formato Anthropic
// (la Central IA de Pistech). Puro: no hace red. El resultado pasa después por `normalizar`, que aplica el contrato SIWC.

import { PedidoRechazado } from './normalizar.ts';

type Obj = Record<string, unknown>;
type Bloque = { type: string; [k: string]: unknown };

function textoDeSistema(s: unknown): string {
  if (typeof s === 'string') return s;
  if (Array.isArray(s)) return s.map((b) => (b && typeof b === 'object' && typeof (b as Obj).text === 'string' ? ((b as Obj).text as string) : '')).filter(Boolean).join('\n\n');
  return '';
}

function textoDeResultado(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => ((b as Obj)?.type === 'text' ? String((b as Obj).text ?? '') : (b as Obj)?.type === 'image' ? '[imagen]' : '')).filter(Boolean).join('\n');
  return c == null ? '' : JSON.stringify(c);
}

function imagenAInput(b: Obj): Obj | null {
  const src = b.source as Obj | undefined;
  if (src?.type === 'base64' && typeof src.data === 'string' && typeof src.media_type === 'string') return { type: 'input_image', image_url: `data:${src.media_type};base64,${src.data}`, detail: 'auto' };
  if (src?.type === 'url' && typeof src.url === 'string') return { type: 'input_image', image_url: src.url, detail: 'auto' };
  return null;
}

/** Cuerpo Anthropic → cuerpo Responses «crudo» (después se normaliza y valida). */
export function deAnthropic(c: unknown): { cuerpo: Obj; clienteQuiereStream: boolean } {
  if (!c || typeof c !== 'object') throw new PedidoRechazado('cuerpo_invalido', 'el cuerpo tiene que ser un objeto JSON');
  const a = c as Obj;
  if (!Array.isArray(a.messages) || a.messages.length === 0) throw new PedidoRechazado('entrada_vacia', 'messages vacío');
  const input: Obj[] = [];
  for (const m of a.messages as Obj[]) {
    const rol = m?.role;
    if (rol !== 'user' && rol !== 'assistant') continue;
    if (typeof m.content === 'string') {
      if (m.content) input.push({ type: 'message', role: rol, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    const partes: Obj[] = [];
    const vaciar = () => {
      if (!partes.length) return;
      if (rol === 'assistant') input.push({ type: 'message', role: 'assistant', content: partes.map((p) => p.text).join('\n') });
      else input.push({ type: 'message', role: 'user', content: [...partes] });
      partes.length = 0;
    };
    for (const b of m.content as Bloque[]) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text) partes.push(rol === 'assistant' ? { text: b.text } : { type: 'input_text', text: b.text });
      else if (b.type === 'image' && rol === 'user') {
        const img = imagenAInput(b);
        if (img) partes.push(img);
      } else if (b.type === 'tool_use' && rol === 'assistant') {
        vaciar();
        // Sin namespace: `normalizar` le pone el mismo con el que agrupa las funciones.
        input.push({ type: 'function_call', call_id: String(b.id), name: String(b.name), arguments: JSON.stringify(b.input ?? {}) });
      } else if (b.type === 'tool_result' && rol === 'user') {
        vaciar();
        const out = textoDeResultado(b.content);
        input.push({ type: 'function_call_output', call_id: String(b.tool_use_id), output: b.is_error ? `ERROR: ${out}` : out });
      }
      // thinking, redacted_thinking, document y otros bloques: no aplican a esta ruta y se omiten.
    }
    vaciar();
  }
  const tools = Array.isArray(a.tools)
    ? (a.tools as Obj[]).filter((t) => typeof t?.name === 'string').map((t) => ({ type: 'function', name: t.name, description: typeof t.description === 'string' ? t.description : '', parameters: (t.input_schema as Obj) ?? { type: 'object', properties: {} } }))
    : [];
  const sistema = textoDeSistema(a.system);
  const tc = a.tool_choice as Obj | undefined;
  return {
    cuerpo: {
      model: a.model,
      input,
      ...(sistema ? { instructions: sistema } : {}),
      ...(tools.length ? { tools } : {}),
      ...(tools.length && tc?.type === 'any' ? { tool_choice: 'required' } : tools.length && tc?.type === 'none' ? { tool_choice: 'none' } : {}),
      stream: a.stream === true,
    },
    clienteQuiereStream: a.stream === true,
  };
}

type EventoR = { type: string; [k: string]: unknown };
export type EventoA = { type: string; [k: string]: unknown };

/** Eventos Responses → eventos Anthropic (en vivo). Lleva la cuenta de bloques abiertos. */
export class TraductorSse {
  private indice = -1;
  private textoAbierto = false;
  private huboHerramienta = false;
  private salida = 0;
  private entrada = 0;
  readonly bloques: Bloque[] = [];
  private readonly id: string;
  private readonly modelo: string;

  constructor(id: string, modelo: string) {
    this.id = id;
    this.modelo = modelo;
  }

  inicio(): EventoA[] {
    return [{ type: 'message_start', message: { id: this.id, type: 'message', role: 'assistant', model: this.modelo, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }];
  }

  private cerrarTexto(): EventoA[] {
    if (!this.textoAbierto) return [];
    this.textoAbierto = false;
    return [{ type: 'content_block_stop', index: this.indice }];
  }

  traducir(e: EventoR): EventoA[] {
    if (e.type === 'response.output_text.delta' && typeof e.delta === 'string' && e.delta) {
      const r: EventoA[] = [];
      if (!this.textoAbierto) {
        this.indice++;
        this.textoAbierto = true;
        this.bloques[this.indice] = { type: 'text', text: '' };
        r.push({ type: 'content_block_start', index: this.indice, content_block: { type: 'text', text: '' } });
      }
      (this.bloques[this.indice] as unknown as { text: string }).text += e.delta;
      r.push({ type: 'content_block_delta', index: this.indice, delta: { type: 'text_delta', text: e.delta } });
      return r;
    }
    if (e.type === 'response.output_item.done') {
      const item = e.item as Obj | undefined;
      if (item?.type === 'message') return this.cerrarTexto();
      if (item?.type === 'function_call') {
        const r = this.cerrarTexto();
        this.indice++;
        this.huboHerramienta = true;
        let entrada: unknown = {};
        try {
          entrada = JSON.parse(String(item.arguments ?? '{}'));
        } catch {
          entrada = {};
        }
        this.bloques[this.indice] = { type: 'tool_use', id: String(item.call_id), name: String(item.name), input: entrada };
        r.push(
          { type: 'content_block_start', index: this.indice, content_block: { type: 'tool_use', id: String(item.call_id), name: String(item.name), input: {} } },
          { type: 'content_block_delta', index: this.indice, delta: { type: 'input_json_delta', partial_json: String(item.arguments ?? '{}') } },
          { type: 'content_block_stop', index: this.indice },
        );
        return r;
      }
      return [];
    }
    if (e.type === 'response.completed') {
      const u = ((e.response as Obj | undefined)?.usage ?? {}) as { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
      this.entrada = u.input_tokens ?? 0;
      this.salida = u.output_tokens ?? 0;
      return [
        ...this.cerrarTexto(),
        { type: 'message_delta', delta: { stop_reason: this.huboHerramienta ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { input_tokens: this.entrada, output_tokens: this.salida, cache_read_input_tokens: u.input_tokens_details?.cached_tokens ?? 0 } },
        { type: 'message_stop' },
      ];
    }
    return [];
  }

  /** Mensaje completo (para clientes sin streaming). */
  mensaje(): Obj {
    return {
      id: this.id,
      type: 'message',
      role: 'assistant',
      model: this.modelo,
      content: this.bloques.filter(Boolean),
      stop_reason: this.huboHerramienta ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: this.entrada, output_tokens: this.salida },
    };
  }
}

/** Error en formato Anthropic. */
export function errorAnthropic(status: number, mensaje: string): Obj {
  const tipo = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 429 ? 'rate_limit_error' : status === 400 ? 'invalid_request_error' : status === 404 ? 'not_found_error' : 'api_error';
  return { type: 'error', error: { type: tipo, message: mensaje } };
}
