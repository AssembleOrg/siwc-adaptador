import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fechaEnZona, limpiarEvento, normalizar, PedidoRechazado } from '../src/aplicacion/normalizar.ts';
import { CAMPOS_NO_SOPORTADOS } from '../src/dominio/contrato.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/librechat-0.8.9/${n}.json`, import.meta.url), 'utf8'));
const todas = ['titulo', 'chat-simple', 'chat-historial', 'herramientas-llamada', 'herramientas-resultado', 'imagen', 'proyecto-instrucciones'];

describe('normalizar pedidos reales de LibreChat 0.8.9', () => {
  it.each(todas)('%s cumple el contrato SIWC', (n) => {
    const { pedido } = normalizar(fx(n));
    expect(pedido.store).toBe(false);
    expect(pedido.stream).toBe(true);
    for (const campo of CAMPOS_NO_SOPORTADOS) expect(pedido).not.toHaveProperty(campo);
    expect(JSON.stringify(pedido.input)).not.toMatch(/"role":"system"/);
  });

  it('quita user y text vacío, y lo informa', () => {
    const r = normalizar(fx('chat-simple'));
    expect(r.quitados).toEqual(expect.arrayContaining(['user', 'text']));
    expect(r.pedido).not.toHaveProperty('text');
    expect(r.clienteQuiereStream).toBe(true);
  });

  it('título: el cliente pidió sin streaming, a OpenAI va en streaming', () => {
    const r = normalizar(fx('titulo'));
    expect(r.clienteQuiereStream).toBe(false);
    expect(r.pedido.stream).toBe(true);
  });

  it('instrucciones de proyecto (role:system) pasan a instructions', () => {
    const { pedido } = normalizar(fx('proyecto-instrucciones'));
    expect(pedido.instructions).toMatch(/INSTRUCCION_DE_PROYECTO/);
    expect(pedido.input).toHaveLength(1);
    expect(pedido.input[0]).toMatchObject({ role: 'user' });
  });

  it('une instructions previas y varios system en orden', () => {
    const { pedido } = normalizar({
      model: 'm',
      instructions: 'A',
      input: [{ role: 'system', content: [{ type: 'input_text', text: 'B' }] }, { role: 'system', content: 'C' }, { role: 'user', content: 'hola' }],
    });
    expect(pedido.instructions).toBe('A\n\nB\n\nC');
  });

  it('herramientas sueltas de LibreChat → un namespace, sin strict:null', () => {
    const { pedido } = normalizar(fx('herramientas-llamada'));
    expect(pedido.tools).toHaveLength(1);
    const ns = pedido.tools![0] as { type: string; name: string; tools: Array<Record<string, unknown>> };
    expect(ns).toMatchObject({ type: 'namespace', name: 'librechat' });
    expect(ns.tools.map((t) => t.name)).toContain('add_mcp_demo');
    expect(ns.tools.every((t) => !('strict' in t))).toBe(true);
  });

  it('reenvío de resultado: la function_call recibe el namespace y se conserva la salida', () => {
    const { pedido } = normalizar(fx('herramientas-resultado'));
    const fc = pedido.input.find((i) => (i as { type?: string }).type === 'function_call') as Record<string, unknown>;
    expect(fc).toMatchObject({ name: 'add_mcp_demo', namespace: 'librechat' });
    expect(pedido.input.some((i) => (i as { type?: string }).type === 'function_call_output')).toBe(true);
  });

  it('imagen adjunta pasa como input_image', () => {
    const { pedido } = normalizar(fx('imagen'));
    expect(JSON.stringify(pedido.input)).toMatch(/input_image/);
  });

  it('generación de imágenes: rechazo explícito (AC-14)', () => {
    expect(() => normalizar({ model: 'm', input: 'hola', tools: [{ type: 'image_generation' }] })).toThrow(/no está habilitada/);
  });

  it.each(['file_search', 'code_interpreter', 'mcp', 'computer_use_preview', 'tool_search', 'local_shell'])('herramienta alojada %s: rechazo', (tipo) => {
    expect(() => normalizar({ model: 'm', input: 'hola', tools: [{ type: tipo }] })).toThrow(PedidoRechazado);
  });

  it('web_search se permite', () => {
    expect(normalizar({ model: 'm', input: 'hola', tools: [{ type: 'web_search_preview' }] }).pedido.tools).toEqual([{ type: 'web_search' }]);
  });

  it('modelo fuera de la lista permitida: rechazo, nunca sustitución (AC-20)', () => {
    expect(() => normalizar({ model: 'caro', input: 'hola' }, { modelosPermitidos: new Set(['gpt-6-luna']) })).toThrow(/no está disponible/);
  });

  it('descarta razonamiento sin cifrar y conserva el cifrado', () => {
    const { pedido } = normalizar({
      model: 'm',
      input: [{ role: 'user', content: 'a' }, { type: 'reasoning', id: 'rs_1', summary: [] }, { type: 'reasoning', id: 'rs_2', encrypted_content: 'x', summary: [] }],
    });
    expect(pedido.input).toHaveLength(2);
  });

  it('input string suelto', () => {
    expect(normalizar({ model: 'm', input: 'hola' }).pedido.input).toEqual([{ type: 'message', role: 'user', content: 'hola' }]);
  });

  it('cuerpo inválido o vacío', () => {
    expect(() => normalizar(null)).toThrow(PedidoRechazado);
    expect(() => normalizar({ model: 'm', input: [] })).toThrow(/vacío/);
    expect(() => normalizar({ model: 'm', input: [{ role: 'system', content: 'x' }] })).toThrow(/sin mensajes/);
  });
});

describe('fecha al final (caché de prefijo)', () => {
  it('se agrega como último mensaje developer y no toca instrucciones', () => {
    const { pedido } = normalizar(fx('proyecto-instrucciones'), { fechaActual: 'martes 15/12/2026 19:45 (America/Argentina/Buenos_Aires)' });
    expect(pedido.input.at(-1)).toMatchObject({ role: 'developer' });
    expect(JSON.stringify(pedido.input.at(-1))).toMatch(/15\/12\/2026 19:45/);
    expect(pedido.instructions).not.toMatch(/2026/);
  });
  it('mismo pedido, distinta hora: el prefijo (instrucciones + herramientas + historial) es idéntico', () => {
    const a = normalizar(fx('herramientas-resultado'), { fechaActual: 'A' }).pedido;
    const b = normalizar(fx('herramientas-resultado'), { fechaActual: 'B' }).pedido;
    expect(JSON.stringify({ ...a, input: a.input.slice(0, -1) })).toBe(JSON.stringify({ ...b, input: b.input.slice(0, -1) }));
  });
  it('fechaEnZona en Buenos Aires', () => {
    expect(fechaEnZona(new Date('2026-12-15T22:45:00Z'), 'America/Argentina/Buenos_Aires')).toMatch(/15\/12\/2026.*19:45/);
  });
});

describe('limpiarEvento', () => {
  it('saca namespace de function_call en cualquier nivel', () => {
    const ev = { type: 'response.completed', response: { output: [{ type: 'function_call', name: 'x', namespace: 'librechat' }, { type: 'message', namespace: 'queda' }] } };
    expect(limpiarEvento(ev)).toEqual({ type: 'response.completed', response: { output: [{ type: 'function_call', name: 'x' }, { type: 'message', namespace: 'queda' }] } });
  });
});
