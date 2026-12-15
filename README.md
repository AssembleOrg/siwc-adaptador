# siwc-adaptador

Adaptador open source de **Sign in with ChatGPT** (flujo oficial para apps open source de OpenAI) pensado para usar el plan de ChatGPT de **una sola persona** desde su propia instancia self-hosted de [LibreChat](https://github.com/LibreChat-AI/LibreChat), que hoy no lo soporta ([#15829](https://github.com/LibreChat-AI/LibreChat/issues/15829)).

> *English:* open-source Sign in with ChatGPT adapter (OpenAI's official OSS token-sharing flow) to let a single user use their own ChatGPT plan from a self-hosted LibreChat. No runtime dependencies. MIT.

Estado: **spike / preview**. Sigue la documentación de OpenAI leída el 2026-12-15: <https://developers.openai.com/siwc/token-sharing-open-source>.

## Qué hace
- OAuth OSS oficial: `dynamic_agent_client`, PKCE S256, `state`, `nonce`, callback loopback `127.0.0.1`, validación del ID token contra el JWKS, verificación de `chatgpt.tokens.use.direct`.
- Credenciales en archivo 0600 (carpeta 0700) escrito atómicamente, una por `client_id` emitido; host ID estable por host (`urn:uuid:`).
- Refresh rotativo **serializado**, revocación al cerrar sesión.
- Catálogo `GET /v1/models` (solo `visibility: "list"`) y `POST /v1/responses` con `store:false` + `stream:true`.
- Validador único del contrato de la preview: rechaza campos no soportados (`temperature`, `max_output_tokens`, `user`, `metadata`, `previous_response_id`, …), mensajes `system` y herramientas alojadas no soportadas (generación de imágenes, file search, Code Interpreter, MCP alojado, `tool_search`). Funciones propias agrupadas en `namespace`.
- Errores clasificados según «Errors and recovery». **Nunca** cambia a otro proveedor o método de pago por su cuenta.
- Herramientas propias de solo lectura con registro *deny by default*, validación de argumentos, timeout y tope de pasos.

## Qué NO hace (a propósito)
- No reutiliza credenciales de Codex, cookies de ChatGPT ni endpoints `backend-api`.
- No es un proxy general de OpenAI ni sirve el plan a otras personas: un plan, una persona.
- No hace inferencia en segundo plano.

## Uso
```bash
pnpm install && pnpm verificar   # tsc + tests (sin red ni claves)
pnpm siwc login                  # abre el navegador y autoriza (en la máquina con navegador)
pnpm siwc modelos                # catálogo de la cuenta
pnpm siwc probar                 # texto en streaming
pnpm siwc herramienta            # herramientas de demo (datos sintéticos)
pnpm siwc cancelar | refrescar | salir | seco
```
Modelo por defecto: `gpt-6-luna` (el más barato de la tarifa). Otro: `--modelo <slug>` o `SIWC_MODELO`. Nunca se toma «el primero del catálogo» (suele ser el más caro) ni se sustituye un modelo ausente por otro.

Variables: `SIWC_DIR` (por defecto `~/.config/pistech-siwc`), `SIWC_NOMBRE_APP` (por defecto `Pistech AI`).

Servidor remoto (VM propia): seguir la [guía oficial de VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms): host ID propio de la VM, login local, copiar el archivo de credenciales por SSH y dejar que la VM maneje los refrescos.

## Estructura
`src/dominio` (contrato, errores, credencial, herramientas) · `src/aplicacion` (autorización, sesión, turno) · `src/infra` (HTTP, SSE, JWT, almacén, callback) · `test/`.

## Licencia
MIT. No afiliado a OpenAI. «ChatGPT» es marca de OpenAI.
