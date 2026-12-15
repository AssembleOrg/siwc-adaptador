// Servidor de captura para desarrollo: registra lo que LibreChat manda (sin Authorization) y responde
// como OpenAI con datos falsos. Sirve para armar fixtures de contrato. Nunca habla con OpenAI.
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';

const DIR = process.env.CAPTURAS ?? '/capturas';
mkdirSync(DIR, { recursive: true });
let n = 0;

function sse(res, eventos) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const e of eventos) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

function respuestaTexto(texto) {
  const id = `resp_fake_${++n}`;
  const msg = { id: `msg_${n}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: texto, annotations: [] }] };
  return [
    { type: 'response.created', sequence_number: 0, response: { id, object: 'response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', sequence_number: 2, output_index: 0, content_index: 0, item_id: msg.id, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', sequence_number: 3, output_index: 0, content_index: 0, item_id: msg.id, delta: texto },
    { type: 'response.output_text.done', sequence_number: 4, output_index: 0, content_index: 0, item_id: msg.id, text: texto },
    { type: 'response.content_part.done', sequence_number: 5, output_index: 0, content_index: 0, item_id: msg.id, part: msg.content[0] },
    { type: 'response.output_item.done', sequence_number: 6, output_index: 0, item: msg },
    { type: 'response.completed', sequence_number: 7, response: { id, object: 'response', status: 'completed', model: 'gpt-6-luna', output: [msg], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ];
}

function respuestaLlamada() {
  const id = `resp_fake_${++n}`;
  const fc = { id: `fc_${n}`, type: 'function_call', status: 'completed', call_id: `call_${n}`, name: 'add_mcp_demo', arguments: '{"a":2,"b":3}' };
  return [
    { type: 'response.created', sequence_number: 0, response: { id, object: 'response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...fc, status: 'in_progress', arguments: '' } },
    { type: 'response.function_call_arguments.delta', sequence_number: 2, output_index: 0, item_id: fc.id, delta: fc.arguments },
    { type: 'response.function_call_arguments.done', sequence_number: 3, output_index: 0, item_id: fc.id, arguments: fc.arguments },
    { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: fc },
    { type: 'response.completed', sequence_number: 5, response: { id, object: 'response', status: 'completed', model: 'gpt-6-luna', output: [fc], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ];
}

function chatTexto(texto) {
  const base = { id: `chatcmpl_${++n}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'gpt-6-luna' };
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: texto }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ];
}

createServer((req, res) => {
  let cuerpo = '';
  req.on('data', (c) => (cuerpo += c));
  req.on('end', () => {
    const headers = { ...req.headers };
    if (headers.authorization) headers.authorization = `[${headers.authorization.length} caracteres]`;
    let json;
    try {
      json = JSON.parse(cuerpo);
    } catch {
      json = cuerpo || null;
    }
    const registro = { ts: new Date().toISOString(), method: req.method, url: req.url, headers, body: json };
    appendFileSync(`${DIR}/pedidos.jsonl`, JSON.stringify(registro) + '\n');
    console.log(req.method, req.url, json && typeof json === 'object' ? Object.keys(json).join(',') : '');

    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-6-luna', object: 'model', owned_by: 'captura' }, { id: 'gpt-6.2-sol', object: 'model', owned_by: 'captura' }] }));
      return;
    }
    if (req.method === 'POST' && req.url.endsWith('/responses')) {
      const tieneAdd = (json?.tools ?? []).some((t) => t.name === 'add_mcp_demo');
      const yaRespondio = (json?.input ?? []).some((i) => i.type === 'function_call_output');
      if (json?.stream && tieneAdd && !yaRespondio) return sse(res, respuestaLlamada());
      if (json?.stream) return sse(res, respuestaTexto('Respuesta falsa del servidor de captura.'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(respuestaTexto('Título falso').at(-1).response));
      return;
    }
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      if (json?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const c of chatTexto('Respuesta falsa (chat completions).')) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'gpt-6-luna', choices: [{ index: 0, message: { role: 'assistant', content: 'Título falso' }, finish_reason: 'stop' }] }));
      return;
    }
    res.writeHead(404).end();
  });
}).listen(8787, '0.0.0.0', () => console.log('captura en :8787'));
