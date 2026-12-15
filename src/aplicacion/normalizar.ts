// Traduce un pedido de Responses tal como lo manda LibreChat (u otro cliente compatible) al contrato de la
// ruta SIWC. Puro: no hace red. Lo que la ruta no admite se QUITA si es inocuo (parámetros) y se RECHAZA si
// cambiaría lo que la persona pidió (herramientas alojadas, generación de imágenes).

import { CAMPOS_NO_SOPORTADOS, HERRAMIENTAS_NO_SOPORTADAS, validarPedido, type HerramientaFuncion, type ItemEntrada, type PedidoResponses } from '../dominio/contrato.ts';

export const ESPACIO_CLIENTE = 'librechat';

export class PedidoRechazado extends Error {
  override name = 'PedidoRechazado';
  readonly codigo: string;
  constructor(codigo: string, mensaje: string) {
    super(mensaje);
    this.codigo = codigo;
  }
}

export type Normalizado = {
  pedido: PedidoResponses;
  /** El cliente pidió respuesta completa (sin streaming): hay que agregar el stream. */
  clienteQuiereStream: boolean;
  /** Campos quitados (solo nombres), para el log. */
  quitados: string[];
};

type Obj = Record<string, unknown>;

function textoDe(contenido: unknown): string {
  if (typeof contenido === 'string') return contenido;
  if (Array.isArray(contenido)) {
    return contenido
      .map((p) => (p && typeof p === 'object' && typeof (p as Obj).text === 'string' ? ((p as Obj).text as string) : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Fecha y hora en una zona IANA, legible (p. ej. «martes 15/12/2026 19:45 (America/Argentina/Buenos_Aires)»). */
export function fechaEnZona(ahora: Date, zona: string): string {
  const f = new Intl.DateTimeFormat('es-AR', { timeZone: zona, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ahora);
  return `${f} (${zona})`;
}

export function normalizar(cuerpo: unknown, opciones: { modelosPermitidos?: ReadonlySet<string>; fechaActual?: string } = {}): Normalizado {
  if (!cuerpo || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) throw new PedidoRechazado('cuerpo_invalido', 'el cuerpo tiene que ser un objeto JSON');
  const c = cuerpo as Obj;
  const quitados: string[] = [];

  const model = c.model;
  if (typeof model !== 'string' || !model) throw new PedidoRechazado('falta_modelo', 'falta model');
  if (opciones.modelosPermitidos && !opciones.modelosPermitidos.has(model)) {
    // Nunca se reemplaza por otro modelo (AC-20).
    throw new PedidoRechazado('modelo_no_disponible', `el modelo ${model} no está disponible en esta cuenta`);
  }

  // Entrada: string suelto → mensaje de usuario.
  const crudo: unknown[] = typeof c.input === 'string' ? [{ type: 'message', role: 'user', content: c.input }] : Array.isArray(c.input) ? c.input : [];
  if (crudo.length === 0) throw new PedidoRechazado('entrada_vacia', 'input vacío');

  const instrucciones: string[] = [];
  if (typeof c.instructions === 'string' && c.instructions.trim()) instrucciones.push(c.instructions);
  const input: ItemEntrada[] = [];
  for (const it of crudo) {
    if (!it || typeof it !== 'object') continue;
    const i = it as Obj;
    // La ruta rechaza role:system → van a `instructions` (LibreChat manda así las instrucciones de proyecto).
    if (i.role === 'system') {
      const t = textoDe(i.content);
      if (t) instrucciones.push(t);
      continue;
    }
    if (i.type === 'reasoning') {
      // Con store:false solo sirve si viene cifrado.
      if (i.encrypted_content) input.push(i as ItemEntrada);
      else quitados.push('input[reasoning]');
      continue;
    }
    if (i.type === 'function_call') {
      input.push({ ...(i as ItemEntrada & Obj), namespace: typeof i.namespace === 'string' ? i.namespace : ESPACIO_CLIENTE } as ItemEntrada);
      continue;
    }
    input.push(i as ItemEntrada);
  }
  if (input.length === 0) throw new PedidoRechazado('entrada_vacia', 'input sin mensajes después de normalizar');
  // La fecha va AL FINAL: así herramientas, instrucciones e historial quedan idénticos entre mensajes y OpenAI
  // reutiliza ese prefijo (entrada en caché, ~10 veces más barata). Ponerla en las instrucciones rompía la caché.
  if (opciones.fechaActual) input.push({ role: 'developer', content: `Fecha y hora actual: ${opciones.fechaActual}. Usala para interpretar «hoy», «esta semana», «el mes pasado».` });

  // Herramientas.
  let tools: PedidoResponses['tools'];
  if (Array.isArray(c.tools) && c.tools.length > 0) {
    const funciones: HerramientaFuncion[] = [];
    const otras: NonNullable<PedidoResponses['tools']> = [];
    for (const t of c.tools as Obj[]) {
      const tipo = String(t?.type);
      if (tipo === 'image_generation') throw new PedidoRechazado('imagenes_deshabilitadas', 'La generación de imágenes no está habilitada (fase futura).');
      if ((HERRAMIENTAS_NO_SOPORTADAS as readonly string[]).includes(tipo)) {
        throw new PedidoRechazado('herramienta_no_soportada', `La herramienta ${tipo} no está disponible con el plan de ChatGPT.`);
      }
      if (tipo === 'function') {
        const f: HerramientaFuncion = {
          type: 'function',
          name: String(t.name),
          description: typeof t.description === 'string' ? t.description : '',
          parameters: (t.parameters as Obj) ?? { type: 'object', properties: {} },
        };
        if (typeof t.strict === 'boolean') f.strict = t.strict;
        funciones.push(f);
      } else if (tipo === 'namespace') {
        otras.push(t as never);
      } else if (tipo === 'web_search' || tipo === 'web_search_preview') {
        otras.push({ type: 'web_search' });
      } else {
        throw new PedidoRechazado('herramienta_no_soportada', `Tipo de herramienta desconocido: ${tipo}`);
      }
    }
    tools = [...(funciones.length ? [{ type: 'namespace' as const, name: ESPACIO_CLIENTE, description: 'Herramientas disponibles en esta conversación', tools: funciones }] : []), ...otras];
  }

  const pedido: PedidoResponses = {
    model,
    input,
    ...(instrucciones.length ? { instructions: instrucciones.join('\n\n') } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(typeof c.tool_choice === 'string' && ['auto', 'none', 'required'].includes(c.tool_choice) && tools?.length ? { tool_choice: c.tool_choice as 'auto' } : {}),
    ...(c.reasoning && typeof c.reasoning === 'object' && typeof (c.reasoning as Obj).effort === 'string' ? { reasoning: { effort: (c.reasoning as Obj).effort as 'low' } } : {}),
    ...(Array.isArray(c.include) && c.include.length ? { include: (c.include as unknown[]).filter((x): x is string => typeof x === 'string') } : {}),
    store: false,
    stream: true,
  };

  const conocidos = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'reasoning', 'include', 'store', 'stream', 'text', 'parallel_tool_calls']);
  for (const k of Object.keys(c)) {
    if ((CAMPOS_NO_SOPORTADOS as readonly string[]).includes(k) || !conocidos.has(k)) quitados.push(k);
  }
  // `text` solo si trae algo (LibreChat manda {}); `parallel_tool_calls` booleano se respeta.
  if (c.text && typeof c.text === 'object' && Object.keys(c.text).length > 0) (pedido as Obj).text = c.text;
  else if ('text' in c) quitados.push('text');
  if (typeof c.parallel_tool_calls === 'boolean' && tools?.length) (pedido as Obj).parallel_tool_calls = c.parallel_tool_calls;

  validarPedido(pedido as unknown as Obj);
  return { pedido, clienteQuiereStream: c.stream === true, quitados };
}

/** Saca `namespace` de las llamadas a función que vuelven al cliente (LibreChat no lo conoce). */
export function limpiarEvento<T>(evento: T): T {
  const visitar = (o: unknown): void => {
    if (Array.isArray(o)) o.forEach(visitar);
    else if (o && typeof o === 'object') {
      const r = o as Obj;
      if (r.type === 'function_call' && 'namespace' in r) delete r.namespace;
      for (const v of Object.values(r)) if (v && typeof v === 'object') visitar(v);
    }
  };
  visitar(evento);
  return evento;
}
