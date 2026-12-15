// Registro de herramientas propias (spec §7.1), mínimo para la fase 0.
// - Deny by default: solo se ejecuta lo registrado Y habilitado para el ambiente del contexto.
// - El contexto (usuario, ambiente, requestId) lo pone el servidor, nunca el modelo.
// - Argumentos validados contra el JSON Schema antes de ejecutar.
// - Fase 0 solo admite efecto `read`: lo demás exige aprobación humana (fase posterior).

import type { EspacioHerramientas } from './contrato.ts';

export type Efecto = 'read' | 'write' | 'external_publish' | 'cost';

export type Esquema = {
  type: 'object';
  properties: Record<string, { type: 'string' | 'integer' | 'number' | 'boolean'; enum?: readonly unknown[]; description?: string; pattern?: string }>;
  required: string[];
  additionalProperties: false;
};

export type ContextoEjecucion = {
  usuarioId: string;
  ambienteId: string;
  requestId: string;
  ahora: Date;
};

export type DefinicionHerramienta = {
  espacio: string;
  nombre: string;
  descripcion: string;
  efecto: Efecto;
  esquema: Esquema;
  timeoutMs: number;
  ejecutar: (args: Record<string, unknown>, ctx: ContextoEjecucion, señal: AbortSignal) => Promise<unknown>;
};

export type Resultado =
  | { status: 'ok'; data: unknown }
  | { status: 'denegada' | 'argumentos_invalidos' | 'error' | 'timeout'; motivo: string };

export function validarArgumentos(esquema: Esquema, args: unknown): string | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'los argumentos tienen que ser un objeto';
  const obj = args as Record<string, unknown>;
  for (const r of esquema.required) if (!(r in obj)) return `falta ${r}`;
  for (const [k, v] of Object.entries(obj)) {
    const prop = esquema.properties[k];
    if (!prop) return `argumento no permitido: ${k}`;
    const tipoOk =
      prop.type === 'integer' ? Number.isInteger(v) : prop.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeof v === prop.type;
    if (!tipoOk) return `${k} tiene que ser ${prop.type}`;
    if (prop.enum && !prop.enum.includes(v)) return `${k} fuera de los valores permitidos`;
    if (prop.pattern && typeof v === 'string' && !new RegExp(prop.pattern).test(v)) return `${k} con formato inválido`;
  }
  return null;
}

export class RegistroHerramientas {
  private readonly defs = new Map<string, DefinicionHerramienta>();
  /** ambienteId → nombres habilitados */
  private readonly habilitadas = new Map<string, Set<string>>();

  registrar(def: DefinicionHerramienta): void {
    if (def.efecto !== 'read') throw new Error(`fase 0: solo herramientas de lectura (${def.nombre} es ${def.efecto})`);
    if (this.defs.has(def.nombre)) throw new Error(`herramienta duplicada: ${def.nombre}`);
    this.defs.set(def.nombre, def);
  }

  habilitar(ambienteId: string, nombre: string): void {
    if (!this.defs.has(nombre)) throw new Error(`herramienta inexistente: ${nombre}`);
    const s = this.habilitadas.get(ambienteId) ?? new Set<string>();
    s.add(nombre);
    this.habilitadas.set(ambienteId, s);
  }

  /** Solo las del ambiente: no se anuncia el catálogo entero al modelo. */
  paraModelo(ambienteId: string): EspacioHerramientas[] {
    const nombres = this.habilitadas.get(ambienteId) ?? new Set<string>();
    const porEspacio = new Map<string, EspacioHerramientas>();
    for (const n of nombres) {
      const d = this.defs.get(n)!;
      const e = porEspacio.get(d.espacio) ?? { type: 'namespace' as const, name: d.espacio, description: `Herramientas de ${d.espacio}`, tools: [] };
      e.tools.push({ type: 'function', name: d.nombre, description: d.descripcion, parameters: d.esquema, strict: true });
      porEspacio.set(d.espacio, e);
    }
    return [...porEspacio.values()];
  }

  async ejecutar(nombre: string, argumentosJson: string, ctx: ContextoEjecucion): Promise<Resultado> {
    const def = this.defs.get(nombre);
    if (!def || !this.habilitadas.get(ctx.ambienteId)?.has(nombre)) {
      return { status: 'denegada', motivo: `la herramienta ${nombre} no está habilitada en este ambiente` };
    }
    let args: unknown;
    try {
      args = JSON.parse(argumentosJson);
    } catch {
      return { status: 'argumentos_invalidos', motivo: 'JSON inválido' };
    }
    const problema = validarArgumentos(def.esquema, args);
    if (problema) return { status: 'argumentos_invalidos', motivo: problema };
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const data = await Promise.race([
        def.ejecutar(args as Record<string, unknown>, ctx, ac.signal),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => {
            ac.abort();
            rej(new Error('__timeout__'));
          }, def.timeoutMs);
        }),
      ]);
      return { status: 'ok', data };
    } catch (e) {
      if (e instanceof Error && e.message === '__timeout__') return { status: 'timeout', motivo: `superó ${def.timeoutMs} ms` };
      return { status: 'error', motivo: 'la herramienta falló' };
    } finally {
      clearTimeout(timer);
    }
  }
}
