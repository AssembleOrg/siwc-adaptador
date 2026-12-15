// Credenciales en archivo local (sign-in.md §5): escritura atómica, 0600, directorio 0700,
// un archivo por client_id emitido. Nunca se loguea el contenido.

import { mkdir, open, readFile, readdir, rename, rm, chmod } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Credencial } from '../dominio/credencial.ts';

export interface AlmacenCredenciales {
  leer(clientId: string): Promise<Credencial | null>;
  guardar(c: Credencial): Promise<void>;
  borrarTokens(clientId: string): Promise<void>;
  listar(): Promise<string[]>;
  hostId(): Promise<string>;
}

const SEGURO = /^[A-Za-z0-9_.-]+$/;

export class AlmacenArchivo implements AlmacenCredenciales {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  private async asegurarDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
  }

  private ruta(clientId: string): string {
    if (!SEGURO.test(clientId)) throw new Error('client_id con caracteres no permitidos');
    return join(this.dir, `${clientId}.json`);
  }

  private async escribirAtomico(destino: string, contenido: string): Promise<void> {
    await this.asegurarDir();
    const tmp = `${destino}.${randomUUID()}.tmp`;
    const fh = await open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(contenido);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, destino);
  }

  async leer(clientId: string): Promise<Credencial | null> {
    try {
      return JSON.parse(await readFile(this.ruta(clientId), 'utf8')) as Credencial;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async guardar(c: Credencial): Promise<void> {
    const actual = await this.leer(c.client_id);
    // Nunca mezclar registraciones: mismo client_id tiene que ser la misma identidad.
    if (actual && actual.subject && actual.subject !== c.subject) throw new Error('el client_id ya pertenece a otra identidad');
    await this.escribirAtomico(this.ruta(c.client_id), JSON.stringify(c, null, 2));
  }

  async borrarTokens(clientId: string): Promise<void> {
    const c = await this.leer(clientId);
    if (!c) return;
    // Conserva la relación cuenta/cliente y el host ID para un login posterior (profiles-and-sessions.md).
    await this.escribirAtomico(this.ruta(clientId), JSON.stringify({ ...c, access_token: '', refresh_token: '', id_token: '' }, null, 2));
  }

  async listar(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((f) => f.endsWith('.json') && f !== 'host.json').map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }

  /** Host ID estable de ESTE host (urn:uuid v4), creado una vez antes del primer login. */
  async hostId(): Promise<string> {
    const ruta = join(this.dir, 'host.json');
    try {
      return (JSON.parse(await readFile(ruta, 'utf8')) as { ext_agent_host_id: string }).ext_agent_host_id;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const id = `urn:uuid:${randomUUID()}`;
    await this.escribirAtomico(ruta, JSON.stringify({ ext_agent_host_id: id }));
    return id;
  }

  async borrarTodo(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}
