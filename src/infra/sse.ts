// Lector de Server-Sent Events tolerante a cortes arbitrarios de bloque.

export type EventoSse = { event?: string; data: string };

export async function* leerSse(cuerpo: AsyncIterable<Uint8Array>): AsyncGenerator<EventoSse> {
  const dec = new TextDecoder();
  let buf = '';
  let evento: string | undefined;
  let datos: string[] = [];
  const despachar = function* () {
    if (datos.length > 0) yield { event: evento, data: datos.join('\n') };
    evento = undefined;
    datos = [];
  };
  for await (const trozo of cuerpo) {
    buf += dec.decode(trozo, { stream: true });
    let i: number;
    while ((i = buf.search(/\r\n|\r|\n/)) >= 0) {
      const salto = buf.startsWith('\r\n', i) ? 2 : 1;
      const linea = buf.slice(0, i);
      buf = buf.slice(i + salto);
      if (linea === '') {
        yield* despachar();
        continue;
      }
      if (linea.startsWith(':')) continue;
      const dp = linea.indexOf(':');
      const campo = dp < 0 ? linea : linea.slice(0, dp);
      let valor = dp < 0 ? '' : linea.slice(dp + 1);
      if (valor.startsWith(' ')) valor = valor.slice(1);
      if (campo === 'event') evento = valor;
      else if (campo === 'data') datos.push(valor);
    }
  }
  buf += dec.decode();
  if (buf.length > 0 && buf.startsWith('data:')) datos.push(buf.slice(5).replace(/^ /, ''));
  yield* despachar();
}
