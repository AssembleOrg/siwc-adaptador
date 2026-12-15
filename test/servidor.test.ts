import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RequiereLogin } from '../src/aplicacion/sesion.ts';
import type { PedidoResponses } from '../src/dominio/contrato.ts';
import type { Credencial } from '../src/dominio/credencial.ts';
import { FallaSiwc } from '../src/dominio/errores.ts';
import type { ClienteModelos, EventoResponses } from '../src/infra/openai-http.ts';
import { crearServidor, type Config } from '../src/servidor.ts';

const CLAVE = 'k'.repeat(40);
const DUENO = 'usuario-ejemplo-0001';
const cred = { access_token: 'AT', saved_at: new Date().toISOString(), expires_in: 3600, scopes: ['chatgpt.tokens.use.direct'] } as Credencial;

const texto = (t: string): EventoResponses[] => [
  { type: 'response.created', response: { id: 'r1' } },
  { type: 'response.output_text.delta', delta: t },
  { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: t }] }], usage: { total_tokens: 9 } } },
];

class Falso implements ClienteModelos {
  pedidos: PedidoResponses[] = [];
  guion: Array<EventoResponses[] | Error> = [];
  catalogo = [{ slug: 'gpt-6-luna', display_name: 'GPT-6-Luna' }, { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra' }];
  listados = 0;
  demora = 0;
  abortados = 0;
  async listarModelos() {
    this.listados++;
    return this.catalogo;
  }
  async *responder(_t: string, p: PedidoResponses, señal?: AbortSignal) {
    this.pedidos.push(structuredClone(p));
    const paso = this.guion.shift() ?? texto('ok');
    if (paso instanceof Error) throw paso;
    for (const ev of paso) {
      if (this.demora) await new Promise((r) => setTimeout(r, this.demora));
      if (señal?.aborted) {
        this.abortados++;
        throw Object.assign(new Error('abort'), { name: 'AbortError' });
      }
      yield structuredClone(ev);
    }
  }
}

let cerrar: (() => void) | undefined;
afterEach(() => cerrar?.());

async function levantar(op: { falso?: Falso; token?: () => Promise<Credencial>; config?: Partial<Config> } = {}) {
  const falso = op.falso ?? new Falso();
  const logs: Record<string, unknown>[] = [];
  const s = crearServidor({
    token: { tokenVigente: op.token ?? (async () => cred) },
    modelos: falso,
    config: { claveInterna: CLAVE, usuarios: new Set([DUENO]), maxConcurrencia: 3, registrar: (l) => logs.push(l), ...op.config },
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  cerrar = () => s.close();
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const pedir = (ruta: string, init: RequestInit & { usuario?: string; clave?: string } = {}) =>
    fetch(base + ruta, {
      ...init,
      headers: { authorization: `Bearer ${init.clave ?? CLAVE}`, 'x-pistech-usuario': init.usuario ?? DUENO, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
  return { falso, logs, pedir, base };
}

const cuerpo = (o: Record<string, unknown> = {}) => JSON.stringify({ model: 'gpt-6-luna', user: DUENO, stream: true, text: {}, input: [{ type: 'message', role: 'user', content: 'hola' }], ...o });

describe('adaptador HTTP', () => {
  it('solo expone models, responses y salud', async () => {
    const { pedir } = await levantar();
    for (const ruta of ['/v1/chat/completions', '/v1/files', '/v1/images/generations', '/v1/embeddings', '/']) {
      expect((await pedir(ruta, { method: 'POST', body: '{}' })).status).toBe(404);
    }
  });

  it('clave interna incorrecta → 401; usuario no habilitado → 403 sin llegar a OpenAI (AC-19)', async () => {
    const { pedir, falso } = await levantar();
    expect((await pedir('/v1/responses', { method: 'POST', body: cuerpo(), clave: 'otra' })).status).toBe(401);
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo(), usuario: 'empleado-0002' });
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('usuario_no_habilitado');
    expect(falso.pedidos).toHaveLength(0);
  });

  it('catálogo: el modelo por defecto va primero aunque OpenAI empiece por el más caro (AC-20)', async () => {
    const falso = new Falso();
    falso.catalogo = [{ slug: 'gpt-6.3-astra', display_name: 'A' }, { slug: 'gpt-6-luna', display_name: 'L' }, { slug: 'gpt-6-sol', display_name: 'S' }];
    const { pedir } = await levantar({ falso, config: { modeloPorDefecto: 'gpt-6-luna' } });
    const j = await (await pedir('/v1/models')).json();
    expect(j.data.map((m: { id: string }) => m.id)).toEqual(['gpt-6-luna', 'gpt-6.3-astra', 'gpt-6-sol']);
  });

  it('catálogo en formato OpenAI, cacheado', async () => {
    const { pedir, falso } = await levantar();
    const j = await (await pedir('/v1/models')).json();
    expect(j.data.map((m: { id: string }) => m.id)).toEqual(['gpt-6-luna', 'gpt-6.3-astra']);
    await pedir('/v1/models');
    expect(falso.listados).toBe(1);
  });

  it('streaming: reenvía eventos y lo que llega a OpenAI cumple el contrato', async () => {
    const { pedir, falso, logs } = await levantar();
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo() });
    expect(r.headers.get('content-type')).toMatch(/event-stream/);
    const t = await r.text();
    expect(t).toMatch(/event: response.output_text.delta\ndata: \{"type":"response.output_text.delta","delta":"ok"\}/);
    expect(t).toMatch(/response.completed/);
    expect(falso.pedidos[0]).toMatchObject({ model: 'gpt-6-luna', store: false, stream: true });
    expect(falso.pedidos[0]).not.toHaveProperty('user');
    const l = logs.at(-1)!;
    expect(l).toMatchObject({ status: 200, modelo: 'gpt-6-luna', uso: { total: 9, entrada: 0, salida: 0 } });
    expect(JSON.stringify(logs)).not.toMatch(/hola/);
  });

  it('sin streaming (títulos): agrega el stream y devuelve el objeto response', async () => {
    const { pedir, falso } = await levantar();
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo({ stream: false }) });
    expect(r.headers.get('content-type')).toMatch(/json/);
    expect(await r.json()).toMatchObject({ id: 'r1', status: 'completed' });
    expect(falso.pedidos[0]!.stream).toBe(true);
  });

  it('quita namespace de las llamadas a función que vuelven a LibreChat', async () => {
    const falso = new Falso();
    falso.guion.push([
      { type: 'response.output_item.done', item: { type: 'function_call', name: 'add_mcp_demo', namespace: 'librechat', call_id: 'c1', arguments: '{}' } },
      { type: 'response.completed', response: { output: [{ type: 'function_call', name: 'add_mcp_demo', namespace: 'librechat' }] } },
    ]);
    const { pedir } = await levantar({ falso });
    const t = await (await pedir('/v1/responses', { method: 'POST', body: cuerpo() })).text();
    expect(t).toMatch(/add_mcp_demo/);
    expect(t).not.toMatch(/namespace/);
  });

  it('modelo que no está en el catálogo: 400 y nada a OpenAI (AC-20)', async () => {
    const { pedir, falso } = await levantar();
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo({ model: 'gpt-7-ultra' }) });
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe('modelo_no_disponible');
    expect(falso.pedidos).toHaveLength(0);
  });

  it('generación de imágenes: 400 claro, cero pedidos a OpenAI (AC-14)', async () => {
    const { pedir, falso } = await levantar();
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo({ tools: [{ type: 'image_generation' }] }) });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toMatch(/no está habilitada/);
    expect(falso.pedidos).toHaveLength(0);
  });

  it('límite del plan antes del stream: 429 con mensaje, sin otro proveedor (AC-10/11)', async () => {
    const falso = new Falso();
    falso.guion.push(new FallaSiwc({ status: 429, code: 'subscription_sharing_usage_limit_exceeded' }));
    const { pedir } = await levantar({ falso });
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo() });
    expect(r.status).toBe(429);
    const j = await r.json();
    expect(j.error.code).toBe('subscription_sharing_usage_limit_exceeded');
    expect(j.error.message).toMatch(/No se cambió a otro proveedor/);
    expect(falso.pedidos).toHaveLength(1);
  });

  it('límite a mitad del stream: se reenvía response.failed tal cual', async () => {
    const falso = new Falso();
    falso.guion.push([
      { type: 'response.output_text.delta', delta: 'ho' },
      { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } },
    ]);
    const { pedir, logs } = await levantar({ falso });
    const t = await (await pedir('/v1/responses', { method: 'POST', body: cuerpo() })).text();
    expect(t).toMatch(/response.failed/);
    expect(logs.at(-1)).toMatchObject({ accion: 'pausar_por_limite' });
  });

  it('sesión vencida sin refresh posible: 401 requiere_login (AC-10)', async () => {
    const { pedir } = await levantar({ token: async () => Promise.reject(new RequiereLogin('x')) });
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo() });
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe('requiere_login');
  });

  it('tope de concurrencia: el excedente recibe 429 y no llega a OpenAI', async () => {
    const falso = new Falso();
    falso.demora = 60;
    const { pedir } = await levantar({ falso, config: { maxConcurrencia: 1 } });
    const [a, b] = await Promise.all([pedir('/v1/responses', { method: 'POST', body: cuerpo() }), new Promise((r) => setTimeout(r, 20)).then(() => pedir('/v1/responses', { method: 'POST', body: cuerpo() }))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(429);
    await a.text();
    expect(falso.pedidos).toHaveLength(1);
  });

  it('dos streams en paralelo no se mezclan; cortar uno corta su pedido a OpenAI y no el otro (AC-02)', async () => {
    const falso = new Falso();
    falso.demora = 30;
    const largo = (t: string): EventoResponses[] => [...Array.from({ length: 8 }, () => ({ type: 'response.output_text.delta', delta: t })), { type: 'response.completed', response: { id: t } }];
    falso.guion.push(largo('A'), largo('B'));
    const { pedir } = await levantar({ falso });
    const ac = new AbortController();
    const ra = await pedir('/v1/responses', { method: 'POST', body: cuerpo(), signal: ac.signal });
    const pb = pedir('/v1/responses', { method: 'POST', body: cuerpo() });
    const lector = ra.body!.getReader();
    await lector.read();
    ac.abort();
    const tb = await (await pb).text();
    expect(tb).not.toMatch(/"delta":"A"/);
    expect((tb.match(/"delta":"B"/g) ?? []).length).toBe(8);
    await new Promise((r) => setTimeout(r, 100));
    expect(falso.abortados).toBe(1);
  });

  it('cuerpo demasiado grande: 400 sin llegar a OpenAI', async () => {
    const { pedir, falso } = await levantar({ config: { maxCuerpoBytes: 1000 } });
    const r = await pedir('/v1/responses', { method: 'POST', body: cuerpo({ relleno: 'x'.repeat(5000) }) });
    expect(r.status).toBe(400);
    expect(falso.pedidos).toHaveLength(0);
  });

  it('salud no expone secretos', async () => {
    const { base } = await levantar();
    const t = await (await fetch(base + '/salud')).text();
    expect(t).toMatch(/"ok":true/);
    expect(t).not.toMatch(/AT/);
  });
});
