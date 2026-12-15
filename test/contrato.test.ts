import { describe, expect, it } from 'vitest';
import { CAMPOS_NO_SOPORTADOS, HERRAMIENTAS_NO_SOPORTADAS, PedidoInvalido, validarPedido } from '../src/dominio/contrato.ts';
import { registroDemo } from '../src/demo-herramientas.ts';

const base = () => ({ model: 'm', input: [{ role: 'user', content: 'hola' }], store: false, stream: true }) as Record<string, unknown>;

describe('contrato de payload SIWC (preview)', () => {
  it('acepta el pedido mínimo de la documentación', () => {
    expect(() => validarPedido(base())).not.toThrow();
  });

  it('exige store:false y stream:true', () => {
    expect(() => validarPedido({ ...base(), store: true })).toThrow(/store/);
    expect(() => validarPedido({ ...base(), store: undefined })).toThrow(/store/);
    expect(() => validarPedido({ ...base(), stream: false })).toThrow(/stream/);
  });

  it.each(CAMPOS_NO_SOPORTADOS)('rechaza el campo no soportado %s', (campo) => {
    expect(() => validarPedido({ ...base(), [campo]: 1 })).toThrow(PedidoInvalido);
  });

  it('rechaza mensajes role:system (usar instructions o developer)', () => {
    expect(() => validarPedido({ ...base(), input: [{ role: 'system', content: 'x' }] })).toThrow(/system/);
    expect(() => validarPedido({ ...base(), input: [{ role: 'developer', content: 'x' }, { role: 'user', content: 'y' }], instructions: 'z' })).not.toThrow();
  });

  it('exige input como arreglo no vacío', () => {
    expect(() => validarPedido({ ...base(), input: 'hola' })).toThrow(/input/);
    expect(() => validarPedido({ ...base(), input: [] })).toThrow(/input/);
  });

  it.each(HERRAMIENTAS_NO_SOPORTADAS)('rechaza la herramienta alojada %s (incluye generación de imágenes, AC-14)', (tipo) => {
    expect(() => validarPedido({ ...base(), tools: [{ type: tipo }] })).toThrow(PedidoInvalido);
  });

  it('las funciones van dentro de un namespace', () => {
    const f = { type: 'function', name: 'x', description: 'x', parameters: {} };
    expect(() => validarPedido({ ...base(), tools: [f] })).toThrow(/namespace/);
    expect(() => validarPedido({ ...base(), tools: [{ type: 'namespace', name: 'n', description: 'd', tools: [f] }] })).not.toThrow();
    expect(() => validarPedido({ ...base(), tools: [{ type: 'namespace', name: 'n', description: 'd', tools: [] }] })).toThrow();
    expect(() => validarPedido({ ...base(), tools: [{ type: 'namespace', name: 'n', description: 'd', tools: [{ type: 'image_generation' }] }] })).toThrow();
  });

  it('el registro de demo arma herramientas válidas para la ruta', () => {
    const tools = registroDemo('a').paraModelo('a');
    expect(() => validarPedido({ ...base(), tools, tool_choice: 'auto' })).not.toThrow();
    expect(JSON.stringify(tools)).not.toMatch(/image/);
  });
});
