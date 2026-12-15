// Punto de entrada del servicio. Variables:
//   SIWC_DIR                 carpeta de credenciales (0700), con activo.json + <client_id>.json + host.json
//   SIWC_CLAVE_INTERNA       secreto compartido con LibreChat (≥ 32 caracteres)
//   SIWC_USUARIOS            IDs de usuario de LibreChat habilitados, separados por coma (normalmente uno: el propietario)
//   SIWC_PUERTO              por defecto 8790
//   SIWC_MAX_CONCURRENCIA    por defecto 6 (cada chat de LibreChat usa 2: respuesta + título)
//   SIWC_MODELO_POR_DEFECTO  primero en /v1/models; por defecto gpt-6-luna (el más barato)

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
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
const puerto = Number(process.env.SIWC_PUERTO ?? 8790);
const maxConcurrencia = Number(process.env.SIWC_MAX_CONCURRENCIA ?? 6);

const { client_id: clientId } = JSON.parse(await readFile(join(dir, 'activo.json'), 'utf8')) as { client_id: string };
const sesion = new Sesion(new AlmacenArchivo(dir), new ClienteOAuthHttp());

const servidor = crearServidor({
  token: { tokenVigente: () => sesion.tokenVigente(clientId) },
  modelos: new ClienteModelosHttp(),
  config: { claveInterna, usuarios, maxConcurrencia, modeloPorDefecto: process.env.SIWC_MODELO_POR_DEFECTO ?? 'gpt-6-luna' },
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
