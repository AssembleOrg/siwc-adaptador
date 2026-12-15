import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { deAnthropic, TraductorSse } from '../src/aplicacion/anthropic.ts';
import { normalizar } from '../src/aplicacion/normalizar.ts';
import type { PedidoResponses } from '../src/dominio/contrato.ts';
import type { Credencial } from '../src/dominio/credencial.ts';
import type { ClienteModelos, EventoResponses } from '../src/infra/openai-http.ts';
import { crearServidor, type Cliente } from '../src/servidor.ts';

// Pedido como el que arma la Central IA (src/asistente/modelo.ts).
const pedidoCentral = {
  model: 'glm-4.7',
  max_tokens: 1800,
  temperature: 0.5,
  stream: true,
  system: 'Sos el asistente de Mística.',
  tools: [{ name: 'buscar_clientes', description: 'Busca clientes', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }],
  messages: [
    { role: 'user', content: 'Buscá a Pérez' },
    { role: 'assistant', content: [{ type: 'text', text: 'Busco.' }, { type: 'tool_use', id: 'toolu_1', name: 'buscar_clientes', input: { q: 'Pérez' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '[{"id":1,"nombre":"Juan Pérez"}]' }, { type: 'text', text: '¿Y su deuda?' }] },
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }, { type: 'text', text: 'mirá esta foto' }] },
  ],
};

describe('Anthropic → Responses', () => {
  it('traduce sistema, herramientas, llamadas, resultados e imágenes, y cumple el contrato SIWC', () => {
    const { cuerpo, clienteQuiereStream } = deAnthropic(pedidoCentral);
    expect(clienteQuiereStream).toBe(true);
    const { pedido } = normalizar(cuerpo);
    expect(pedido.instructions).toBe('Sos el asistente de Mística.');
    expect(pedido).not.toHaveProperty('temperature');
    expect(pedido).not.toHaveProperty('max_output_tokens');
    expect(pedido.tools![0]).toMatchObject({ type: 'namespace', tools: [{ name: 'buscar_clientes', parameters: { required: ['q'] } }] });
    const tipos = pedido.input.map((i) => (i as { type?: string; role?: string }).type ?? (i as { role: string }).role);
    expect(tipos).toEqual(['message', 'message', 'function_call', 'function_call_output', 'message', 'message']);
    expect(pedido.input[2]).toMatchObject({ type: 'function_call', call_id: 'toolu_1', name: 'buscar_clientes', arguments: '{"q":"Pérez"}', namespace: 'librechat' });
    expect(pedido.input[3]).toMatchObject({ type: 'function_call_output', call_id: 'toolu_1' });
    expect(JSON.stringify(pedido.input[5])).toMatch(/input_image/);
  });

  it('tool_result con error se marca', () => {
    const { cuerpo } = deAnthropic({ model: 'x', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'f', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'falló', is_error: true }] }] });
    expect(JSON.stringify(cuerpo.input)).toMatch(/ERROR: falló/);
  });
});

describe('Responses → eventos Anthropic', () => {
  it('texto y herramienta con los eventos que espera la central', () => {
    const t = new TraductorSse('msg_1', 'gpt-6-luna');
    const ev = [
      ...t.inicio(),
      ...t.traducir({ type: 'response.output_text.delta', delta: 'Ho' }),
      ...t.traducir({ type: 'response.output_text.delta', delta: 'la' }),
      ...t.traducir({ type: 'response.output_item.done', item: { type: 'message' } }),
      ...t.traducir({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'buscar_clientes', arguments: '{"q":"x"}', namespace: 'librechat' } }),
      ...t.traducir({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 4 } } }),
    ];
    expect(ev.map((e) => e.type)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    expect(ev[5]).toMatchObject({ index: 1, content_block: { type: 'tool_use', id: 'c1', name: 'buscar_clientes' } });
    expect(ev[6]).toMatchObject({ delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } });
    expect(ev[8]).toMatchObject({ delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 10, output_tokens: 4 } });
    expect(t.mensaje()).toMatchObject({ content: [{ type: 'text', text: 'Hola' }, { type: 'tool_use', id: 'c1', input: { q: 'x' } }], stop_reason: 'tool_use' });
  });
});

// --- Servidor ---
const CLAVE_LC = 'l'.repeat(40);
const CLAVE_CENTRAL = 'c'.repeat(40);
const cred = { access_token: 'AT', saved_at: new Date().toISOString(), expires_in: 3600, scopes: ['chatgpt.tokens.use.direct'] } as Credencial;
class Falso implements ClienteModelos {
  pedidos: PedidoResponses[] = [];
  guion: EventoResponses[] = [
    { type: 'response.output_text.delta', delta: 'Hola' },
    { type: 'response.output_item.done', item: { type: 'message' } },
    { type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 2 } } },
  ];
  async listarModelos() {
    return [{ slug: 'gpt-6-luna', display_name: 'L' }];
  }
  async *responder(_t: string, p: PedidoResponses) {
    this.pedidos.push(p);
    for (const e of this.guion) yield e;
  }
}
let cerrar: (() => void) | undefined;
afterEach(() => cerrar?.());
async function levantar(ips: string[] = []) {
  const falso = new Falso();
  const clientes: Cliente[] = [
    { nombre: 'librechat', clave: CLAVE_LC, cabecera: 'x-pistech-usuario', permitidos: new Set(['u1']) },
    { nombre: 'central', clave: CLAVE_CENTRAL, cabecera: 'x-pistech-correo', permitidos: new Set(['duenio@ejemplo.com']) },
  ];
  const s = crearServidor({ token: { tokenVigente: async () => cred }, modelos: falso, config: { claveInterna: CLAVE_LC, usuarios: new Set(['u1']), clientes, ipsPermitidas: new Set(ips), maxConcurrencia: 3, modeloPorDefecto: 'gpt-6-luna', registrar: () => {} } });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  cerrar = () => s.close();
  return { falso, base: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}
const msj = (base: string, h: Record<string, string>, cuerpo: object = { ...pedidoCentral, stream: false }) =>
  fetch(base + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(cuerpo) });

describe('/v1/messages', () => {
  it('cliente central con x-api-key y correo permitido: mensaje Anthropic; el modelo de la central se reemplaza por el de ChatGPT', async () => {
    const { base, falso } = await levantar();
    const r = await msj(base, { 'x-api-key': CLAVE_CENTRAL, 'x-pistech-correo': 'Duenio@Ejemplo.com' });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hola' }], stop_reason: 'end_turn' });
    expect(falso.pedidos[0]).toMatchObject({ model: 'gpt-6-luna', store: false, stream: true });
  });

  it('streaming en formato Anthropic', async () => {
    const { base } = await levantar();
    const t = await (await msj(base, { 'x-api-key': CLAVE_CENTRAL, 'x-pistech-correo': 'duenio@ejemplo.com' }, pedidoCentral)).text();
    expect(t).toMatch(/event: message_start/);
    expect(t).toMatch(/"type":"text_delta","text":"Hola"/);
    expect(t).toMatch(/event: message_stop/);
  });

  it('correo no habilitado, clave de otro cliente o sin clave: errores en formato Anthropic sin llegar a OpenAI', async () => {
    const { base, falso } = await levantar();
    const r1 = await msj(base, { 'x-api-key': CLAVE_CENTRAL, 'x-pistech-correo': 'empleado@ejemplo.com' });
    expect(r1.status).toBe(403);
    expect(await r1.json()).toMatchObject({ type: 'error', error: { type: 'permission_error' } });
    // La clave de LibreChat exige su propia cabecera (id de LibreChat), no la de la central.
    expect((await msj(base, { 'x-api-key': CLAVE_LC, 'x-pistech-correo': 'duenio@ejemplo.com' })).status).toBe(403);
    expect((await msj(base, {})).status).toBe(401);
    expect(falso.pedidos).toHaveLength(0);
  });

  it('por el proxy público solo desde IPs permitidas', async () => {
    const { base } = await levantar(['57.129.196.71']);
    const h = { 'x-api-key': CLAVE_CENTRAL, 'x-pistech-correo': 'duenio@ejemplo.com' };
    expect((await msj(base, { ...h, 'x-forwarded-for': '1.2.3.4' })).status).toBe(403);
    expect((await msj(base, { ...h, 'x-forwarded-for': '57.129.196.71' })).status).toBe(200);
    expect((await msj(base, h)).status).toBe(200);
  });

  it('salud: no se ve desde internet', async () => {
    const { base } = await levantar(['172.18.0.1']);
    expect((await fetch(base + '/salud', { headers: { 'x-forwarded-for': '1.2.3.4' } })).status).toBe(404);
    expect((await fetch(base + '/salud')).status).toBe(200);
  });

  it('LibreChat sigue funcionando por /v1/responses con su clave', async () => {
    const { base } = await levantar();
    const r = await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${CLAVE_LC}`, 'x-pistech-usuario': 'u1' } });
    expect(r.status).toBe(200);
  });
});
