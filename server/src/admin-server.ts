import { randomBytes } from 'node:crypto';
import { mkdir, open, rename } from 'node:fs/promises';
import http from 'node:http';
import { dirname } from 'node:path';
import { resetRecovery } from './admin.ts';
import { HttpError } from './app.ts';
import type { Db } from './db.ts';
import type { Journal } from './journal.ts';
import { decodeB64, safeEqual } from './util.ts';

/** Gera o segredo (32 bytes) e grava em `path` com modo 0600, por rename atômico. Devolve os bytes. */
export async function writeAdminSecret(path: string): Promise<Buffer> {
  const secret = randomBytes(32);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  const fh = await open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(secret.toString('base64url'));
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
  return secret;
}

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json), 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(json);
}

async function readSmallJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > 4096) throw new HttpError(413, 'too_large');
    chunks.push(c as Buffer);
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* cai no 400 */
  }
  throw new HttpError(400, 'bad_request');
}

/**
 * Listener administrativo: só as rotas abaixo (`POST /admin/reset-recovery`); qualquer outra coisa é 404, inclusive as
 * rotas da API. Autenticado pelo segredo de `writeAdminSecret`, em tempo constante. Quem escuta (127.0.0.1, porta
 * separada, sem publicação no compose) é decidido por quem chama `listen`.
 */
export function createAdminServer(deps: { db: Db; journal: Journal; secret: Buffer }): http.Server {
  const { db, journal, secret } = deps;
  return http.createServer({ headersTimeout: 5_000, requestTimeout: 15_000, maxHeaderSize: 4096 }, (req, res) => {
    const run = async (): Promise<void> => {
      const path = (req.url ?? '').split('?')[0];
      if (path !== '/admin/reset-recovery') return reply(res, 404, { error: 'not_found' });
      if (req.method !== 'POST') return reply(res, 405, { error: 'method_not_allowed' });
      const h = req.headers.authorization;
      const m = typeof h === 'string' ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(h) : null;
      const given = m ? decodeB64(m[1], { exact: 32 }) : null;
      if (!given || !safeEqual(given, secret)) return reply(res, 401, { error: 'unauthorized' });
      const body = await readSmallJson(req);
      await resetRecovery(db, journal, String(body.condoId), String(body.deviceId));
      reply(res, 200, { ok: true });
    };
    run().catch((err: unknown) => {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) return reply(res, err.status, { error: err.code });
      reply(res, 500, { error: 'internal' });
    });
  });
}
