// Punto de entrada del servicio. Variables:
//   SIWC_DIR                 carpeta de credenciales (0700), con activo.json + <client_id>.json + host.json
//   SIWC_CLAVE_INTERNA       secreto compartido con LibreChat (≥ 32 caracteres)
//   SIWC_USUARIOS            IDs de usuario de LibreChat habilitados, separados por coma (normalmente uno: el propietario)
//   SIWC_PUERTO              por defecto 8790
//   SIWC_MAX_CONCURRENCIA    por defecto 6 (cada chat de LibreChat usa 2: respuesta + título)
//   SIWC_MEDICIONES          archivo de métricas sin contenido (por defecto <SIWC_DIR>/../mediciones.jsonl)
//   SIWC_CLIENTES            otros clientes (JSON): [{nombre, claveVar, cabecera, permitidos}] — p. ej. la Central IA
//   SIWC_IPS_PERMITIDAS      IPs aceptadas cuando el pedido llega por el proxy público (X-Forwarded-For)
//   SIWC_ZONA_HORARIA        fecha y hora que se agrega al final de cada pedido (por defecto America/Argentina/Buenos_Aires)
//   SIWC_MODELO_POR_DEFECTO  primero en /v1/models; por defecto gpt-6-luna (el más barato)

import { appendFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Sesion } from './aplicacion/sesion.ts';
import { AlmacenArchivo } from './infra/almacen-archivo.ts';
import { ClienteOAuthHttp } from './infra/oauth-http.ts';
import { ClienteModelosHttp } from './infra/openai-http.ts';
import { crearServidor } from './servidor.ts';

function requerida(nombre: string): string {
  const v = process.env[nombre];
  if (!v) {
    console.error(`falta la variable ${nombre}`);
    process.exit(1);
  }
  return v;
}

const dir = requerida('SIWC_DIR');
const claveInterna = requerida('SIWC_CLAVE_INTERNA');
if (claveInterna.length < 32) {
  console.error('SIWC_CLAVE_INTERNA tiene que tener al menos 32 caracteres');
  process.exit(1);
}
const usuarios = new Set(requerida('SIWC_USUARIOS').split(',').map((s) => s.trim()).filter(Boolean));
// Clientes extra (p. ej. la Central IA): SIWC_CLIENTES='[{"nombre":"central","claveVar":"SIWC_CLAVE_CENTRAL","cabecera":"x-pistech-correo","permitidos":["a@b.com"]}]'
const clientesExtra = JSON.parse(process.env.SIWC_CLIENTES || '[]') as Array<{ nombre: string; claveVar: string; cabecera: string; permitidos: string[] }>;
const clientes = [
  { nombre: 'librechat', clave: claveInterna, cabecera: 'x-pistech-usuario', permitidos: usuarios },
  ...clientesExtra.map((c) => {
    const clave = process.env[c.claveVar] ?? '';
    if (clave.length < 32) {
      console.error(`cliente ${c.nombre}: falta ${c.claveVar} (≥ 32)`);
      process.exit(1);
    }
    return { nombre: c.nombre, clave, cabecera: c.cabecera.toLowerCase(), permitidos: new Set(c.permitidos.map((x) => x.toLowerCase())) };
  }),
];
const ipsPermitidas = new Set((process.env.SIWC_IPS_PERMITIDAS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
const puerto = Number(process.env.SIWC_PUERTO ?? 8790);
const maxConcurrencia = Number(process.env.SIWC_MAX_CONCURRENCIA ?? 6);

const { client_id: clientId } = JSON.parse(await readFile(join(dir, 'activo.json'), 'utf8')) as { client_id: string };
const archivoMediciones = process.env.SIWC_MEDICIONES ?? join(dirname(dir), 'mediciones.jsonl');
const sesion = new Sesion(new AlmacenArchivo(dir), new ClienteOAuthHttp());

const servidor = crearServidor({
  token: { tokenVigente: () => sesion.tokenVigente(clientId) },
  modelos: new ClienteModelosHttp(),
  config: {
    claveInterna,
    usuarios,
    clientes,
    ipsPermitidas,
    maxConcurrencia,
    // Métricas sin contenido: a stdout y a un archivo en la carpeta persistente (medición de uso, spec §3.3).
    registrar: (linea) => {
      const texto = JSON.stringify(linea) + '\n';
      process.stdout.write(texto);
      if (linea.ruta !== '/salud') appendFile(archivoMediciones, texto, { mode: 0o600 }).catch(() => {});
    },
    modeloPorDefecto: process.env.SIWC_MODELO_POR_DEFECTO ?? 'gpt-6-luna',
    zonaHoraria: process.env.SIWC_ZONA_HORARIA ?? 'America/Argentina/Buenos_Aires',
  },
});
servidor.requestTimeout = 0; // respuestas largas en streaming
servidor.headersTimeout = 30_000;
servidor.listen(puerto, '0.0.0.0', () => console.log(JSON.stringify({ ts: new Date().toISOString(), evento: 'escuchando', puerto, usuarios: usuarios.size })));

for (const s of ['SIGTERM', 'SIGINT'] as const) {
  process.on(s, () => {
    servidor.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
