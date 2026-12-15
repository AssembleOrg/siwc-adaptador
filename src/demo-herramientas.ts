// Herramientas de lectura SINTÉTICAS para la prueba de concepto (spec §3.3: «ejecutar una herramienta propia de lectura»).
// No tocan ningún sistema real. No están acopladas a Tus Multas: el piloto llega en la fase 3.

import { RegistroHerramientas } from './dominio/herramientas.ts';

const FECHA = '^\\d{4}-\\d{2}-\\d{2}$';

export function registroDemo(ambienteId: string): RegistroHerramientas {
  const r = new RegistroHerramientas();
  r.registrar({
    espacio: 'reloj',
    nombre: 'hora_oficial',
    descripcion: 'Devuelve la fecha y hora actuales en la zona horaria pedida (IANA). Usala para cualquier pregunta sobre la hora o la fecha de hoy.',
    efecto: 'read',
    timeoutMs: 2000,
    esquema: {
      type: 'object',
      properties: { zona: { type: 'string', enum: ['America/Argentina/Buenos_Aires', 'UTC'], description: 'Zona horaria IANA' } },
      required: ['zona'],
      additionalProperties: false,
    },
    ejecutar: async (args, ctx) => ({
      zona: args.zona,
      ahora: new Intl.DateTimeFormat('es-AR', { timeZone: String(args.zona), dateStyle: 'full', timeStyle: 'long' }).format(ctx.ahora),
      asOf: ctx.ahora.toISOString(),
      fuente: 'reloj del servidor',
    }),
  });
  r.registrar({
    espacio: 'demo_negocio',
    nombre: 'estadisticas_demo',
    descripcion:
      'Estadísticas SINTÉTICAS de consultas de un negocio de prueba entre dos fechas (inicio inclusivo, fin exclusivo). Los valores son ficticios y sirven solo para probar herramientas.',
    efecto: 'read',
    timeoutMs: 2000,
    esquema: {
      type: 'object',
      properties: {
        desde: { type: 'string', pattern: FECHA, description: 'AAAA-MM-DD, inclusivo' },
        hasta: { type: 'string', pattern: FECHA, description: 'AAAA-MM-DD, exclusivo' },
      },
      required: ['desde', 'hasta'],
      additionalProperties: false,
    },
    ejecutar: async (args, ctx) => {
      const dias = Math.max(0, Math.round((Date.parse(String(args.hasta)) - Date.parse(String(args.desde))) / 86_400_000));
      return {
        status: 'ok',
        sintetico: true,
        asOf: ctx.ahora.toISOString(),
        source: 'demo',
        rango: { desde: args.desde, hasta: args.hasta, zona: 'America/Argentina/Buenos_Aires' },
        data: { total: dias * 8, exitosas: dias * 7, fallidas: dias, pendientes: 0 },
      };
    },
  });
  r.habilitar(ambienteId, 'hora_oficial');
  r.habilitar(ambienteId, 'estadisticas_demo');
  return r;
}
