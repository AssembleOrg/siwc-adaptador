import { describe, expect, it } from 'vitest';
import { ejecutarTurno, TurnoIncompleto } from '../src/aplicacion/conversar.ts';
import type { PedidoResponses } from '../src/dominio/contrato.ts';
import { FallaSiwc } from '../src/dominio/errores.ts';
import { RegistroHerramientas } from '../src/dominio/herramientas.ts';
import { registroDemo } from '../src/demo-herramientas.ts';
import { ClienteModelosHttp, type ClienteModelos, type EventoResponses } from '../src/infra/openai-http.ts';

const ctx = (ambienteId = 'a') => ({ usuarioId: 'u', ambienteId, requestId: 'r', ahora: new Date('2026-12-15T15:00:00Z') });
const texto = (t: string): EventoResponses[] => [
  { type: 'response.created' },
  { type: 'response.output_text.delta', delta: t },
  { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 3 } } },
];
const llamada = (name: string, args: object, call_id = 'c1'): EventoResponses[] => [
  { type: 'response.output_item.done', item: { type: 'function_call', call_id, name, arguments: JSON.stringify(args), namespace: 'x' } },
  { type: 'response.completed', response: {} },
];

class ModelosFalsos implements ClienteModelos {
  pedidos: PedidoResponses[] = [];
  private guion: EventoResponses[][];
  constructor(guion: EventoResponses[][]) {
    this.guion = guion;
  }
  async listarModelos() {
    return [];
  }
  async *responder(_t: string, p: PedidoResponses, señal?: AbortSignal) {
    this.pedidos.push(structuredClone(p));
    for (const ev of this.guion.shift() ?? []) {
      if (señal?.aborted) throw Object.assign(new Error('abortado'), { name: 'AbortError' });
      yield ev;
    }
  }
}

describe('turno', () => {
  it('texto simple: un paso, historial nuevo = respuesta, pedido con store:false/stream:true', async () => {
    const m = new ModelosFalsos([texto('hola')]);
    const r = await ejecutarTurno(m, new RegistroHerramientas(), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() });
    expect(r.texto).toBe('hola');
    expect(r.pasos).toBe(1);
    expect(r.nuevosItems).toEqual([{ role: 'assistant', content: 'hola' }]);
    expect(m.pedidos[0]).toMatchObject({ store: false, stream: true });
    expect(m.pedidos[0]).not.toHaveProperty('previous_response_id');
    expect(m.pedidos[0]).not.toHaveProperty('tools');
  });

  it('herramienta de lectura: ejecuta, devuelve function_call_output y reenvía el historial completo', async () => {
    const m = new ModelosFalsos([llamada('estadisticas_demo', { desde: '2026-12-01', hasta: '2026-12-08' }), texto('fallaron 7')]);
    const r = await ejecutarTurno(m, registroDemo('a'), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() });
    expect(r.pasos).toBe(2);
    expect(r.herramientas).toMatchObject([{ nombre: 'estadisticas_demo', status: 'ok' }]);
    const segundo = m.pedidos[1]!.input;
    expect(segundo[0]).toEqual({ role: 'user', content: 'h' });
    expect(segundo[1]).toMatchObject({ type: 'function_call', call_id: 'c1' });
    const out = segundo[2] as { type: string; call_id: string; output: string };
    expect(out.type).toBe('function_call_output');
    expect(JSON.parse(out.output)).toMatchObject({ status: 'ok', data: { data: { fallidas: 7 }, sintetico: true } });
    expect(m.pedidos[0]!.tools?.[0]).toMatchObject({ type: 'namespace' });
  });

  it('herramienta no habilitada en el ambiente (o inventada) = denegada, no se ejecuta (AC-06)', async () => {
    const registro = registroDemo('otro-ambiente');
    const m = new ModelosFalsos([llamada('estadisticas_demo', { desde: '2026-12-01', hasta: '2026-12-08' }), texto('no puedo')]);
    const r = await ejecutarTurno(m, registro, { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx('a') });
    expect(r.herramientas).toMatchObject([{ status: 'denegada' }]);
    expect(m.pedidos[0]).not.toHaveProperty('tools');
  });

  it('argumentos fuera del esquema = rechazados antes de ejecutar', async () => {
    const m = new ModelosFalsos([llamada('estadisticas_demo', { desde: 'ayer', hasta: '2026-12-08', sql: 'drop' }), texto('x')]);
    const r = await ejecutarTurno(m, registroDemo('a'), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() });
    expect(r.herramientas).toMatchObject([{ status: 'argumentos_invalidos' }]);
  });

  it('tope de pasos', async () => {
    const bucle = Array.from({ length: 5 }, (_, i) => llamada('hora_oficial', { zona: 'UTC' }, `c${i}`));
    const m = new ModelosFalsos(bucle);
    await expect(ejecutarTurno(m, registroDemo('a'), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx(), maxPasos: 3 })).rejects.toBeInstanceOf(TurnoIncompleto);
    expect(m.pedidos).toHaveLength(3);
  });

  it('límite de uso a mitad del stream: FallaSiwc pausar_por_limite, sin segundo pedido (AC-10/11)', async () => {
    const m = new ModelosFalsos([
      [{ type: 'response.output_text.delta', delta: 'ho' }, { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }],
      texto('no debería pedirse'),
    ]);
    const e = await ejecutarTurno(m, new RegistroHerramientas(), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() }).catch((x) => x);
    expect(e).toBeInstanceOf(FallaSiwc);
    expect((e as FallaSiwc).accion).toBe('pausar_por_limite');
    expect(m.pedidos).toHaveLength(1);
  });

  it('stream sin response.completed = falla', async () => {
    const m = new ModelosFalsos([[{ type: 'response.output_text.delta', delta: 'x' }]]);
    await expect(ejecutarTurno(m, new RegistroHerramientas(), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() })).rejects.toThrow(/completed/);
  });

  it('response.incomplete = falla explícita', async () => {
    const m = new ModelosFalsos([[{ type: 'response.incomplete', response: { incomplete_details: { reason: 'x' } } }]]);
    await expect(ejecutarTurno(m, new RegistroHerramientas(), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() })).rejects.toBeInstanceOf(TurnoIncompleto);
  });

  it('dos turnos en paralelo no mezclan texto; cancelar uno no afecta al otro (AC-02)', async () => {
    const a = new ModelosFalsos([texto('AAA')]);
    const b = new ModelosFalsos([texto('BBB')]);
    const ac = new AbortController();
    ac.abort();
    const [ra, rb] = await Promise.allSettled([
      ejecutarTurno(a, new RegistroHerramientas(), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx(), señal: ac.signal }),
      ejecutarTurno(b, new RegistroHerramientas(), { accessToken: 't', modelo: 'm', historial: [{ role: 'user', content: 'h' }], ctx: ctx() }),
    ]);
    expect(ra.status).toBe('rejected');
    expect(rb).toMatchObject({ status: 'fulfilled', value: { texto: 'BBB' } });
  });
});

describe('cliente HTTP (contrato con fetch falso)', () => {
  const sse = (evs: object[]) =>
    new Response(evs.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

  it('manda POST /v1/responses con Bearer y el cuerpo validado', async () => {
    let visto: { url: string; init: RequestInit } | undefined;
    const f = (async (url: string, init: RequestInit) => {
      visto = { url, init };
      return sse(texto('ok'));
    }) as unknown as typeof fetch;
    const c = new ClienteModelosHttp(f);
    const evs = [];
    for await (const e of c.responder('TOKEN', { model: 'm', input: [{ role: 'user', content: 'h' }], store: false, stream: true })) evs.push(e.type);
    expect(visto!.url).toBe('https://api.openai.com/v1/responses');
    expect((visto!.init.headers as Record<string, string>).authorization).toBe('Bearer TOKEN');
    expect(JSON.parse(String(visto!.init.body))).toEqual({ model: 'm', input: [{ role: 'user', content: 'h' }], store: false, stream: true });
    expect(evs).toEqual(['response.created', 'response.output_text.delta', 'response.completed']);
  });

  it('no manda nada si el pedido viola el contrato', async () => {
    let llamadas = 0;
    const f = (async () => {
      llamadas++;
      return sse([]);
    }) as unknown as typeof fetch;
    const c = new ClienteModelosHttp(f);
    const it = c.responder('T', { model: 'm', input: [{ role: 'user', content: 'h' }], store: false, stream: true, temperature: 0.2 } as unknown as PedidoResponses);
    await expect(it.next()).rejects.toThrow(/temperature/);
    expect(llamadas).toBe(0);
  });

  it('error de admisión {"detail"} y error estructurado conservan status, código y request id', async () => {
    const f1 = (async () => new Response('{"detail":"region"}', { status: 403, headers: { 'x-request-id': 'req_1' } })) as unknown as typeof fetch;
    const e1 = await new ClienteModelosHttp(f1).listarModelos('T').catch((x) => x);
    expect(e1).toMatchObject({ accion: 'no_elegible', detalle: { status: 403, mensaje: 'region', requestId: 'req_1' } });
    const f2 = (async () =>
      new Response(JSON.stringify({ error: { code: 'subscription_sharing_unsupported_capability', param: 'tools[0]' } }), { status: 400 })) as unknown as typeof fetch;
    const it = new ClienteModelosHttp(f2).responder('T', { model: 'm', input: [{ role: 'user', content: 'h' }], store: false, stream: true });
    await expect(it.next()).rejects.toMatchObject({ accion: 'corregir_pedido', detalle: { param: 'tools[0]' } });
  });

  it('catálogo: solo visibility=list y en el orden del servidor', async () => {
    const f = (async () =>
      Response.json({ models: [{ slug: 'b', display_name: 'B', visibility: 'list' }, { slug: 'x', display_name: 'X', visibility: 'hide' }, { slug: 'a', display_name: 'A', visibility: 'list' }] })) as unknown as typeof fetch;
    expect((await new ClienteModelosHttp(f).listarModelos('T')).map((m) => m.slug)).toEqual(['b', 'a']);
  });
});
