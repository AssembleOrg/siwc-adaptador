import { describe, expect, it } from 'vitest';
import { leerSse } from '../src/infra/sse.ts';
import { clasificar, FallaSiwc, mensajeParaPersona } from '../src/dominio/errores.ts';

async function* trozos(...partes: string[]) {
  const enc = new TextEncoder();
  for (const p of partes) yield enc.encode(p);
}
async function todos(it: AsyncIterable<{ event?: string; data: string }>) {
  const r = [];
  for await (const e of it) r.push(e);
  return r;
}

describe('SSE', () => {
  it('arma eventos cortados en cualquier lugar, con CRLF, comentarios y data multilínea', async () => {
    const r = await todos(
      leerSse(trozos('event: response.output_text.delta\r\nda', 'ta: {"delta":"ho', 'la"}\r\n\r\n: ping\n\nevent: x\ndata: a\ndata: b\n\n', 'data: [DONE]\n\n')),
    );
    expect(r).toEqual([
      { event: 'response.output_text.delta', data: '{"delta":"hola"}' },
      { event: 'x', data: 'a\nb' },
      { event: undefined, data: '[DONE]' },
    ]);
  });
  it('emite el último evento aunque falte la línea en blanco final', async () => {
    expect(await todos(leerSse(trozos('data: {"a":1}')))).toEqual([{ event: undefined, data: '{"a":1}' }]);
  });
  it('respeta UTF-8 partido entre trozos', async () => {
    const b = new TextEncoder().encode('data: ñandú\n\n');
    async function* partido() {
      yield b.slice(0, 7);
      yield b.slice(7);
    }
    expect((await todos(leerSse(partido())))[0]!.data).toBe('ñandú');
  });
});

describe('errores SIWC', () => {
  it.each([
    ['subscription_sharing_usage_limit_exceeded', 'pausar_por_limite'],
    ['subscription_sharing_user_not_eligible', 'no_elegible'],
    ['subscription_sharing_usage_unavailable', 'reintentar_con_espera'],
    ['subscription_sharing_user_unavailable', 'reintentar_con_espera'],
    ['subscription_sharing_unsupported_capability', 'corregir_pedido'],
    ['subscription_sharing_route_not_supported', 'revisar_configuracion'],
    ['subscription_sharing_invalid_user', 'revisar_credencial'],
    ['chatpass_v2_scope_not_authorized', 'revisar_configuracion'],
  ])('%s → %s', (code, accion) => {
    expect(clasificar({ code })).toBe(accion);
  });
  it('admisión directa sin código usa el status', () => {
    expect(clasificar({ status: 401 })).toBe('revisar_credencial');
    expect(clasificar({ status: 403 })).toBe('no_elegible');
    expect(clasificar({ status: 503 })).toBe('reintentar_con_espera');
    expect(clasificar({ status: 418 })).toBe('desconocido');
  });
  it('ningún mensaje promete otro proveedor ni inventa hora de reinicio (AC-10/AC-11)', () => {
    const m = mensajeParaPersona(new FallaSiwc({ code: 'subscription_sharing_usage_limit_exceeded' }).accion);
    expect(m).toMatch(/historial/);
    expect(m).toMatch(/No se cambió a otro proveedor/);
    expect(m).not.toMatch(/\d{1,2}:\d{2}/);
  });
});
