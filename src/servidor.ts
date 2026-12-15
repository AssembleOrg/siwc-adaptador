// Servidor interno del adaptador (capa de interfaz). Expone SOLO:
//   GET  /v1/models      → catálogo SIWC de la cuenta, en formato OpenAI
//   POST /v1/responses   → normaliza → valida → OpenAI (store:false, stream:true)
//   GET  /salud          → estado sin secretos
// No es un proxy general: cualquier otra ruta da 404. Pensado para correr en una red interna, sin dominio público.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fechaEnZona, normalizar, limpiarEvento, PedidoRechazado } from './aplicacion/normalizar.ts';
import { deAnthropic, errorAnthropic, TraductorSse, type EventoA } from './aplicacion/anthropic.ts';
import { PlanNoHabilitado, RequiereLogin } from './aplicacion/sesion.ts';
import { PedidoInvalido } from './dominio/contrato.ts';
import type { Credencial } from './dominio/credencial.ts';
import { FallaSiwc, mensajeParaPersona } from './dominio/errores.ts';
import type { ClienteModelos, EventoResponses, Modelo } from './infra/openai-http.ts';

export type FuenteToken = { tokenVigente(): Promise<Credencial> };

/** Cliente autorizado del adaptador: su clave, la cabecera con la identidad de quien pregunta y quiénes pueden. */
export type Cliente = { nombre: string; clave: string; cabecera: string; permitidos: ReadonlySet<string> };

export type Config = {
  /** Clientes (LibreChat, Central IA…). Si no se indica, uno solo armado con claveInterna + usuarios (x-pistech-usuario). */
  clientes?: Cliente[];
  /** IPs desde las que se acepta tráfico que llega por el proxy público (X-Forwarded-For). Vacío = no se acepta por proxy. */
  ipsPermitidas?: ReadonlySet<string>;
  /** Secreto compartido con LibreChat (cabecera Authorization: Bearer …). */
  claveInterna: string;
  /** IDs de usuario de LibreChat habilitados (cabecera x-pistech-usuario). Vacío = nadie. */
  usuarios: ReadonlySet<string>;
  maxConcurrencia: number;
  catalogoTtlMs?: number;
  /** Zona horaria para la fecha y hora que se le pasa al modelo al final de cada pedido. */
  zonaHoraria?: string;
  /** Modelo que va primero en /v1/models (LibreChat elige el primero como predeterminado). */
  modeloPorDefecto?: string;
  /** Tope de tamaño del cuerpo (imágenes en base64 incluidas). */
  maxCuerpoBytes?: number;
  registrar?: (linea: Record<string, unknown>) => void;
  reloj?: () => number;
};

export type Dependencias = { token: FuenteToken; modelos: ClienteModelos; config: Config };

const CABECERA_USUARIO = 'x-pistech-usuario';

function iguales(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function json(res: ServerResponse, status: number, cuerpo: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(cuerpo));
}

/** Error con forma OpenAI para que LibreChat lo muestre. */
function error(res: ServerResponse, status: number, codigo: string, mensaje: string): void {
  json(res, status, { error: { message: mensaje, type: 'siwc_adaptador', code: codigo } });
}

async function leerCuerpo(req: IncomingMessage, max: number): Promise<string> {
  let total = 0;
  const partes: Buffer[] = [];
  for await (const p of req) {
    total += (p as Buffer).length;
    if (total > max) throw new PedidoRechazado('cuerpo_grande', `el pedido supera ${Math.round(max / 1_048_576)} MB`);
    partes.push(p as Buffer);
  }
  return Buffer.concat(partes).toString('utf8');
}

const STATUS_POR_ACCION: Record<string, number> = {
  pausar_por_limite: 429,
  no_elegible: 403,
  reintentar_con_espera: 503,
  revisar_credencial: 401,
  corregir_pedido: 400,
  revisar_configuracion: 500,
  desconocido: 502,
};

type Uso = { input_tokens?: number; output_tokens?: number; total_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } };
/** Solo los totales (el desglose por ítem no sirve para medir y llena los logs). */
export function usoCompacto(u: Uso | Record<string, unknown> | undefined): Record<string, number> | undefined {
  if (!u) return undefined;
  const x = u as Uso;
  return {
    entrada: x.input_tokens ?? 0,
    cache: x.input_tokens_details?.cached_tokens ?? 0,
    salida: x.output_tokens ?? 0,
    razonamiento: x.output_tokens_details?.reasoning_tokens ?? 0,
    total: x.total_tokens ?? 0,
  };
}

export function crearServidor(dep: Dependencias): Server {
  const { config } = dep;
  const reloj = config.reloj ?? Date.now;
  const log = config.registrar ?? ((l) => process.stdout.write(JSON.stringify(l) + '\n'));
  let catalogo: { hasta: number; modelos: Modelo[] } | null = null;
  let enCurso = 0;

  async function modelosVigentes(accessToken: string): Promise<Modelo[]> {
    if (catalogo && catalogo.hasta > reloj()) return catalogo.modelos;
    const modelos = await dep.modelos.listarModelos(accessToken);
    catalogo = { hasta: reloj() + (config.catalogoTtlMs ?? 10 * 60_000), modelos };
    return modelos;
  }

  const clientes: Cliente[] = config.clientes?.length ? config.clientes : [{ nombre: 'librechat', clave: config.claveInterna, cabecera: CABECERA_USUARIO, permitidos: config.usuarios }];

  function autorizado(req: IncomingMessage): { r: 'ok'; cliente: Cliente; quien: string } | { r: 'sin_clave' | 'usuario' | 'origen' } {
    // Lo que entra por el proxy público trae X-Forwarded-For: solo desde IPs permitidas (p. ej. el propio servidor).
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim();
    if (xff && !config.ipsPermitidas?.has(xff)) return { r: 'origen' };
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? String(req.headers['x-api-key'] ?? '');
    const cliente = auth ? clientes.find((c) => c.clave.length >= 32 && iguales(auth, c.clave)) : undefined;
    if (!cliente) return { r: 'sin_clave' };
    const quien = String(req.headers[cliente.cabecera] ?? '').trim().toLowerCase();
    if (!quien || !new Set([...cliente.permitidos].map((x) => x.toLowerCase())).has(quien)) return { r: 'usuario' };
    return { r: 'ok', cliente, quien };
  }

  async function responder(req: IncomingMessage, res: ServerResponse, requestId: string, t0: number, registro: Record<string, unknown>): Promise<void> {
    const n = normalizar(JSON.parse(await leerCuerpo(req, config.maxCuerpoBytes ?? 25 * 1_048_576)), {
      fechaActual: config.zonaHoraria ? fechaEnZona(new Date(reloj()), config.zonaHoraria) : undefined,
    });
    const cred = await dep.token.tokenVigente();
    const permitidos = new Set((await modelosVigentes(cred.access_token)).map((m) => m.slug));
    if (!permitidos.has(n.pedido.model)) throw new PedidoRechazado('modelo_no_disponible', `el modelo ${n.pedido.model} no está disponible en esta cuenta`);
    // Huellas (sin contenido) para diagnosticar la caché de prefijo: qué parte cambia entre pedidos.
    const h = (x: unknown) => createHash('sha256').update(JSON.stringify(x ?? null)).digest('hex').slice(0, 8);
    Object.assign(registro, {
      modelo: n.pedido.model,
      stream: n.clienteQuiereStream,
      herramientas: n.pedido.tools?.length ?? 0,
      quitados: n.quitados,
      huellas: { instrucciones: h(n.pedido.instructions), herramientas: h(n.pedido.tools), primerItem: h(n.pedido.input[0]), items: n.pedido.input.length },
    });

    // Cancelación: si el cliente corta, se corta el pedido a OpenAI.
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) ac.abort();
    });

    let final: EventoResponses | null = null;
    let abierto = false;
    try {
      for await (const ev of dep.modelos.responder(cred.access_token, n.pedido, ac.signal)) {
        limpiarEvento(ev);
        if (ev.type === 'response.completed') {
          final = ev;
          registro.uso = usoCompacto((ev.response as { usage?: Record<string, unknown> } | undefined)?.usage);
        }
        if (ev.type === 'response.failed') {
          const err = (ev.response as { error?: { code?: string; message?: string } } | undefined)?.error;
          registro.accion = new FallaSiwc({ code: err?.code }).accion;
          registro.codigo = err?.code;
        }
        if (n.clienteQuiereStream) {
          if (!abierto) {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
            abierto = true;
          }
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        } else if (ev.type === 'response.failed') {
          throw new FallaSiwc({ code: (ev.response as { error?: { code?: string } }).error?.code ?? 'unknown_error' });
        }
      }
    } catch (e) {
      if (ac.signal.aborted) {
        registro.cancelado = true;
        return;
      }
      if (abierto) {
        // Ya se mandó la cabecera: el error va como evento.
        const accion = e instanceof FallaSiwc ? e.accion : 'desconocido';
        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', code: e instanceof FallaSiwc ? (e.detalle.code ?? 'siwc_error') : 'siwc_error', message: mensajeParaPersona(accion) })}\n\n`);
        res.end();
        registro.accion = accion;
        return;
      }
      throw e;
    }
    registro.ms = reloj() - t0;
    if (n.clienteQuiereStream) {
      res.end();
      return;
    }
    if (!final) throw new FallaSiwc({ code: 'stream_incompleto', mensaje: 'el stream terminó sin response.completed' });
    json(res, 200, final.response);
  }

  /** Formato Anthropic (/v1/messages) → Responses SIWC → formato Anthropic. */
  async function mensajes(req: IncomingMessage, res: ServerResponse, t0: number, registro: Record<string, unknown>): Promise<void> {
    const crudo = JSON.parse(await leerCuerpo(req, config.maxCuerpoBytes ?? 25 * 1_048_576)) as Record<string, unknown>;
    const pedidoModelo = typeof crudo.model === 'string' ? crudo.model : '';
    const cred = await dep.token.tokenVigente();
    const catalogoModelos = (await modelosVigentes(cred.access_token)).map((m) => m.slug);
    // El cliente puede mandar el nombre de su modelo de siempre: si no es del catálogo de ChatGPT, va el predeterminado.
    const modelo = catalogoModelos.includes(pedidoModelo) ? pedidoModelo : (config.modeloPorDefecto ?? catalogoModelos[0] ?? '');
    const { cuerpo, clienteQuiereStream } = deAnthropic({ ...crudo, model: modelo });
    const n = normalizar(cuerpo, { fechaActual: config.zonaHoraria ? fechaEnZona(new Date(reloj()), config.zonaHoraria) : undefined });
    Object.assign(registro, { formato: 'anthropic', modelo: n.pedido.model, stream: clienteQuiereStream, herramientas: n.pedido.tools?.length ?? 0 });
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) ac.abort();
    });
    const t = new TraductorSse(`msg_${randomUUID().replaceAll('-', '')}`, n.pedido.model);
    let abierto = false;
    const escribir = (evs: EventoA[]) => {
      if (!clienteQuiereStream) return;
      if (!abierto) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        abierto = true;
      }
      for (const e of evs) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    try {
      escribir(t.inicio());
      for await (const ev of dep.modelos.responder(cred.access_token, n.pedido, ac.signal)) {
        if (ev.type === 'response.failed') {
          const err = (ev.response as { error?: { code?: string } } | undefined)?.error;
          throw new FallaSiwc({ code: err?.code ?? 'unknown_error' });
        }
        if (ev.type === 'response.completed') registro.uso = usoCompacto((ev.response as { usage?: Record<string, unknown> } | undefined)?.usage);
        escribir(t.traducir(ev));
      }
    } catch (e) {
      if (ac.signal.aborted) {
        registro.cancelado = true;
        return;
      }
      if (abierto) {
        const accion = e instanceof FallaSiwc ? e.accion : 'desconocido';
        registro.accion = accion;
        res.write(`event: error\ndata: ${JSON.stringify(errorAnthropic(STATUS_POR_ACCION[accion] ?? 500, mensajeParaPersona(accion)))}\n\n`);
        res.end();
        return;
      }
      throw e;
    }
    registro.ms = reloj() - t0;
    if (clienteQuiereStream) return void res.end();
    json(res, 200, t.mensaje());
  }

  return createServer(async (req, res) => {
    const requestId = randomUUID();
    const t0 = reloj();
    const ruta = (req.url ?? '/').split('?')[0]!;
    const registro: Record<string, unknown> = { ts: new Date(t0).toISOString(), requestId, metodo: req.method, ruta };
    res.setHeader('x-request-id', requestId);
    try {
      const xffSalud = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim();
      if (req.method === 'GET' && ruta === '/salud' && xffSalud && !config.ipsPermitidas?.has(xffSalud)) return error(res, 404, 'ruta_no_disponible', 'Ruta no disponible.');
      if (req.method === 'GET' && ruta === '/salud') {
        try {
          const c = await dep.token.tokenVigente();
          json(res, 200, { ok: true, permitePlan: true, vence: new Date(Date.parse(c.saved_at) + c.expires_in * 1000).toISOString() });
        } catch (e) {
          json(res, 503, { ok: false, motivo: e instanceof RequiereLogin ? 'requiere_login' : e instanceof PlanNoHabilitado ? 'plan_no_habilitado' : 'error' });
        }
        return;
      }
      const esModelos = req.method === 'GET' && (ruta === '/v1/models' || ruta === '/models');
      const esResponses = req.method === 'POST' && (ruta === '/v1/responses' || ruta === '/responses');
      const esMessages = req.method === 'POST' && (ruta === '/v1/messages' || ruta === '/messages');
      if (!esModelos && !esResponses && !esMessages) return error(res, 404, 'ruta_no_disponible', 'Ruta no disponible en el adaptador.');

      const a = autorizado(req);
      registro.autorizado = a.r;
      if (a.r === 'ok') registro.cliente = a.cliente.nombre;
      const fallo = (status: number, codigo: string, mensaje: string) => (esMessages ? json(res, status, errorAnthropic(status, mensaje)) : error(res, status, codigo, mensaje));
      if (a.r === 'origen') {
        registro.origen = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim();
        return fallo(403, 'origen_no_permitido', 'Origen no permitido.');
      }
      if (a.r === 'sin_clave') return fallo(401, 'no_autorizado', 'Clave interna inválida.');
      if (a.r === 'usuario') return fallo(403, 'usuario_no_habilitado', 'Este usuario no puede usar el plan de ChatGPT del propietario.');

      if (esModelos) {
        const c = await dep.token.tokenVigente();
        const lista = await modelosVigentes(c.access_token);
        // LibreChat toma el primero como predeterminado; el catálogo de OpenAI empieza por el más caro.
        const pd = config.modeloPorDefecto;
        const ordenada = pd && lista.some((m) => m.slug === pd) ? [...lista.filter((m) => m.slug === pd), ...lista.filter((m) => m.slug !== pd)] : lista;
        return json(res, 200, { object: 'list', data: ordenada.map((m) => ({ id: m.slug, object: 'model', owned_by: 'openai', display_name: m.display_name })) });
      }

      if (enCurso >= config.maxConcurrencia) {
        registro.accion = 'concurrencia';
        return error(res, 429, 'demasiados_pedidos', `Hay ${enCurso} respuestas en curso; esperá que termine alguna.`);
      }
      enCurso++;
      try {
        if (esMessages) await mensajes(req, res, t0, registro);
        else await responder(req, res, requestId, t0, registro);
      } finally {
        enCurso--;
      }
    } catch (e) {
      if (ruta.endsWith('/messages') && !res.headersSent) {
        const st = e instanceof PedidoRechazado || e instanceof PedidoInvalido || e instanceof SyntaxError ? 400 : e instanceof RequiereLogin ? 401 : e instanceof PlanNoHabilitado ? 403 : e instanceof FallaSiwc ? (STATUS_POR_ACCION[e.accion] ?? 502) : 500;
        registro.accion = e instanceof FallaSiwc ? e.accion : (e as Error).name;
        const msj = e instanceof FallaSiwc ? mensajeParaPersona(e.accion) : e instanceof Error && st < 500 ? e.message : 'Error interno del adaptador.';
        json(res, st, errorAnthropic(st, msj));
      } else if (e instanceof PedidoRechazado) {
        registro.accion = e.codigo;
        error(res, 400, e.codigo, e.message);
      } else if (e instanceof PedidoInvalido) {
        registro.accion = 'pedido_invalido';
        error(res, 400, 'pedido_invalido', e.message);
      } else if (e instanceof SyntaxError) {
        error(res, 400, 'json_invalido', 'JSON inválido');
      } else if (e instanceof RequiereLogin) {
        registro.accion = 'requiere_login';
        error(res, 401, 'requiere_login', 'La conexión con ChatGPT necesita un login nuevo del propietario.');
      } else if (e instanceof PlanNoHabilitado) {
        registro.accion = 'plan_no_habilitado';
        error(res, 403, 'plan_no_habilitado', 'La sesión de ChatGPT no tiene permiso para usar el plan.');
      } else if (e instanceof FallaSiwc) {
        registro.accion = e.accion;
        registro.codigo = e.detalle.code ?? e.detalle.status;
        registro.openaiRequestId = e.detalle.requestId;
        error(res, STATUS_POR_ACCION[e.accion] ?? 502, e.detalle.code ?? 'siwc_error', mensajeParaPersona(e.accion));
      } else {
        registro.accion = 'error_interno';
        registro.error = (e as Error).name;
        error(res, 500, 'error_interno', 'Error interno del adaptador.');
      }
    } finally {
      registro.status = res.statusCode;
      registro.ms ??= reloj() - t0;
      log(registro);
    }
  });
}
