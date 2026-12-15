// Clasificación de errores de la ruta SIWC según «Errors and recovery».
// Regla de negocio (spec §3.5, AC-11): ningún error dispara un cambio de proveedor ni de facturación.

export type Accion =
  /** Se alcanzó un límite (del plan o de la app). Pausar; mandar a ChatGPT → Uso. Sin hora de reinicio inventada. */
  | 'pausar_por_limite'
  /** Plan no utilizable por usuario/workspace/política. Explicar; no repetir ni re-loguear en bucle. */
  | 'no_elegible'
  /** Temporal: conservar credenciales y reintentar con espera acotada. */
  | 'reintentar_con_espera'
  /** Credencial no aceptada: diagnosticar; pedir login solo si se confirma revocación. */
  | 'revisar_credencial'
  /** El pedido tiene algo que la ruta no acepta: corregir; no reintentar igual. */
  | 'corregir_pedido'
  /** Configuración del cliente/concesión. No reintentar ni cambiar facturación. */
  | 'revisar_configuracion'
  | 'desconocido';

export type ErrorSiwc = {
  status?: number;
  code?: string;
  param?: string;
  requestId?: string;
  mensaje?: string;
};

const POR_CODIGO: Record<string, Accion> = {
  subscription_sharing_user_not_eligible: 'no_elegible',
  subscription_sharing_usage_limit_exceeded: 'pausar_por_limite',
  subscription_sharing_usage_unavailable: 'reintentar_con_espera',
  subscription_sharing_unsupported_capability: 'corregir_pedido',
  subscription_sharing_route_not_supported: 'revisar_configuracion',
  subscription_sharing_invalid_user: 'revisar_credencial',
  chatpass_v2_scope_not_authorized: 'revisar_configuracion',
  chatpass_v2_invalid_authorization_context: 'revisar_configuracion',
  subscription_sharing_user_unavailable: 'reintentar_con_espera',
};

export function clasificar(e: ErrorSiwc): Accion {
  if (e.code && POR_CODIGO[e.code]) return POR_CODIGO[e.code]!;
  // Admisión directa (antes de abrir el stream): el cuerpo puede ser {"detail": "..."} sin código estable.
  switch (e.status) {
    case 401:
      return 'revisar_credencial';
    case 403:
      return 'no_elegible';
    case 429:
      return 'pausar_por_limite';
    case 400:
      return 'corregir_pedido';
    case 500:
    case 502:
    case 503:
    case 504:
      return 'reintentar_con_espera';
    default:
      return 'desconocido';
  }
}

/** Errores de refresh que obligan a repetir OAuth con el client_id guardado. */
export const ERRORES_REFRESH_TERMINALES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

export class FallaSiwc extends Error {
  override name = 'FallaSiwc';
  readonly accion: Accion;
  readonly detalle: ErrorSiwc;
  constructor(detalle: ErrorSiwc) {
    super(`SIWC: ${detalle.code ?? detalle.status ?? 'error'}${detalle.mensaje ? ` — ${detalle.mensaje}` : ''}`);
    this.detalle = detalle;
    this.accion = clasificar(detalle);
  }
}

/** Mensaje para la persona (castellano rioplatense), sin datos sensibles. */
export function mensajeParaPersona(accion: Accion): string {
  switch (accion) {
    case 'pausar_por_limite':
      return 'Se alcanzó el límite de uso de tu plan de ChatGPT para esta app. El historial quedó guardado. Revisá el uso en https://chatgpt.com/settings/usage y reintentá más tarde. No se cambió a otro proveedor.';
    case 'no_elegible':
      return 'Tu cuenta o workspace de ChatGPT no permite usar el plan en esta app. No se reintentó ni se cambió a otro proveedor.';
    case 'reintentar_con_espera':
      return 'OpenAI no está disponible en este momento. Probá de nuevo en un rato.';
    case 'revisar_credencial':
      return 'La conexión con ChatGPT no fue aceptada. Hay que revisar la sesión (puede que haga falta volver a conectarla).';
    case 'corregir_pedido':
      return 'El pedido incluía algo que esta conexión no admite. Es un error nuestro: quedó registrado.';
    case 'revisar_configuracion':
      return 'La configuración de la conexión con ChatGPT no es válida. Es un error nuestro: quedó registrado.';
    default:
      return 'Falló el pedido a ChatGPT. El historial quedó guardado.';
  }
}
