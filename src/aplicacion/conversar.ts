// Un turno de chat por la ruta SIWC: reconstruye el contexto desde el historial local (store:false),
// hace streaming, ejecuta herramientas propias de lectura y vuelve a llamar hasta el texto final.
// Sin fallback: cualquier falla de SIWC sube como FallaSiwc con su acción (AC-10, AC-11).

import type { ItemEntrada, PedidoResponses } from '../dominio/contrato.ts';
import { FallaSiwc } from '../dominio/errores.ts';
import type { ContextoEjecucion, RegistroHerramientas } from '../dominio/herramientas.ts';
import type { ClienteModelos, EventoResponses } from '../infra/openai-http.ts';

export type Turno = {
  accessToken: string;
  modelo: string;
  instrucciones?: string;
  historial: ItemEntrada[];
  esfuerzo?: 'low' | 'medium' | 'high';
  ctx: ContextoEjecucion;
  maxPasos?: number;
  señal?: AbortSignal;
  alTexto?: (delta: string) => void;
};

export type Uso = { input_tokens?: number; output_tokens?: number; total_tokens?: number; [k: string]: unknown };

export type ResultadoTurno = {
  texto: string;
  /** Items nuevos a persistir en el historial local (llamadas, resultados y respuesta final). */
  nuevosItems: ItemEntrada[];
  herramientas: Array<{ nombre: string; status: string; ms: number }>;
  uso: Uso[];
  pasos: number;
  ms: number;
};

type LlamadaFuncion = { type: 'function_call'; call_id: string; name: string; arguments: string; namespace?: string };

export class TurnoIncompleto extends Error {
  override name = 'TurnoIncompleto';
}

export async function ejecutarTurno(modelos: ClienteModelos, herramientas: RegistroHerramientas, t: Turno): Promise<ResultadoTurno> {
  const inicio = Date.now();
  const maxPasos = t.maxPasos ?? 4;
  const tools = herramientas.paraModelo(t.ctx.ambienteId);
  const entrada: ItemEntrada[] = [...t.historial];
  const nuevos: ItemEntrada[] = [];
  const registro: ResultadoTurno['herramientas'] = [];
  const uso: Uso[] = [];

  for (let paso = 1; paso <= maxPasos; paso++) {
    const pedido: PedidoResponses = {
      model: t.modelo,
      input: entrada,
      ...(t.instrucciones ? { instructions: t.instrucciones } : {}),
      ...(tools.length ? { tools, tool_choice: 'auto' as const } : {}),
      ...(t.esfuerzo ? { reasoning: { effort: t.esfuerzo } } : {}),
      store: false,
      stream: true,
    };

    let texto = '';
    let completado = false;
    const llamadas: LlamadaFuncion[] = [];
    const salida: ItemEntrada[] = [];

    for await (const ev of modelos.responder(t.accessToken, pedido, t.señal)) {
      switch (ev.type) {
        case 'response.output_text.delta':
          texto += String(ev.delta ?? '');
          t.alTexto?.(String(ev.delta ?? ''));
          break;
        case 'response.output_item.done': {
          const item = ev.item as Record<string, unknown> | undefined;
          if (item?.type === 'function_call') {
            const ll: LlamadaFuncion = {
              type: 'function_call',
              call_id: String(item.call_id),
              name: String(item.name),
              arguments: String(item.arguments ?? '{}'),
              ...(item.namespace ? { namespace: String(item.namespace) } : {}),
            };
            llamadas.push(ll);
            salida.push(ll);
          } else if (item?.type === 'reasoning') {
            // Con store:false el razonamiento solo se puede reenviar si vino cifrado; si no, se omite.
            if (item.encrypted_content) salida.push(item as ItemEntrada);
          }
          break;
        }
        case 'response.completed': {
          completado = true;
          const u = (ev.response as { usage?: Uso } | undefined)?.usage;
          if (u) uso.push(u);
          break;
        }
        case 'response.failed': {
          const err = (ev.response as { error?: { code?: string; message?: string } } | undefined)?.error;
          throw new FallaSiwc({ code: err?.code ?? 'unknown_error', mensaje: err?.message });
        }
        case 'response.incomplete':
          throw new TurnoIncompleto(`respuesta incompleta: ${JSON.stringify((ev.response as Record<string, unknown>)?.incomplete_details ?? {})}`);
        case 'error':
          throw new FallaSiwc({ code: String((ev as EventoResponses & { code?: string }).code ?? 'stream_error'), mensaje: String(ev.message ?? '') });
      }
    }
    if (!completado) throw new TurnoIncompleto('el stream terminó sin response.completed');

    if (llamadas.length === 0) {
      const final: ItemEntrada = { role: 'assistant', content: texto };
      nuevos.push(final);
      return { texto, nuevosItems: nuevos, herramientas: registro, uso, pasos: paso, ms: Date.now() - inicio };
    }

    entrada.push(...salida);
    nuevos.push(...salida);
    for (const ll of llamadas) {
      const t0 = Date.now();
      const r = await herramientas.ejecutar(ll.name, ll.arguments, t.ctx);
      registro.push({ nombre: ll.name, status: r.status, ms: Date.now() - t0 });
      // Resultado como dato, nunca como instrucción.
      const out: ItemEntrada = { type: 'function_call_output', call_id: ll.call_id, output: JSON.stringify(r) };
      entrada.push(out);
      nuevos.push(out);
    }
  }
  throw new TurnoIncompleto(`se alcanzó el máximo de ${maxPasos} pasos`);
}
