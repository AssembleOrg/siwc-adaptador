// Listener loopback en 127.0.0.1 (nunca «localhost», nunca 0.0.0.0) para el callback OAuth.

import { createServer } from 'node:http';
import { RUTA_CALLBACK } from '../dominio/contrato.ts';

export function esperarCallback(puerto: number, timeoutMs = 10 * 60_000): { listo: Promise<void>; resultado: Promise<URLSearchParams> } {
  let listoRes!: () => void;
  let listoRej!: (e: unknown) => void;
  const listo = new Promise<void>((res, rej) => {
    listoRes = res;
    listoRej = rej;
  });
  const resultado = new Promise<URLSearchParams>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${puerto}`);
      if (req.method !== 'GET' || u.pathname !== RUTA_CALLBACK) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><title>Pistech AI</title><p>Listo. Podés cerrar esta pestaña y volver a la terminal.</p>');
      clearTimeout(timer);
      server.close();
      resolve(u.searchParams);
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('se venció la espera del callback'));
    }, timeoutMs);
    server.on('error', (e) => {
      clearTimeout(timer);
      listoRej(e);
      reject(e);
    });
    server.listen(puerto, '127.0.0.1', () => listoRes());
  });
  return { listo, resultado };
}
