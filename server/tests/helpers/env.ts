import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type Logger } from '../../src/app.ts';
import { createEnrollCode } from '../../src/codes.ts';
import type { Db } from '../../src/db.ts';
import { Journal } from '../../src/journal.ts';
import { runMigrations } from '../../src/migrate.ts';
import { parseCidrs, type TrustProxy } from '../../src/ratelimit.ts';
import { buildRoutes } from '../../src/routes.ts';
import { sha256 } from '../../src/util.ts';
import { createPgliteDb } from './pglite-db.ts';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

export interface EnvOptions {
  /** Banco já migrado (ex.: Postgres real). Sem ele, cria um PGlite novo e migra. */
  db?: Db;
  /** Diário já existente (ex.: o que sobrou de outra instância): usado no lugar de um arquivo novo e não é apagado no `close`. */
  journalPath?: string;
  corsOrigin?: string;
  trustProxy?: TrustProxy;
  /** CIDRs do proxy confiável (padrão: loopback, de onde os testes chamam). */
  trustProxyFrom?: string[];
  ipPerMinute?: number;
  optionsPerMinute?: number;
  condosPerHour?: number;
  devicePerMinute?: number;
  quotaRecords?: number;
  claimsPerHour?: number;
  recoveryPerHour?: number;
  reenrollPerHour?: number;
}

export interface Res {
  status: number;
  json: Record<string, unknown> | null;
  headers: Headers;
}

export interface Account {
  condoId: string;
  deviceId: string;
  token: string;
}

export function newToken() {
  const raw = randomBytes(32);
  const hash = sha256(raw);
  return { token: raw.toString('base64url'), hash, hashB64: hash.toString('base64') };
}

export async function makeEnv(opts: EnvOptions = {}) {
  const db = opts.db ?? createPgliteDb();
  if (!opts.db) await runMigrations(db, MIGRATIONS_DIR);
  const dir = opts.journalPath ? null : mkdtempSync(join(tmpdir(), 'portaria-journal-'));
  const journalPath = opts.journalPath ?? join(dir!, 'security.log');
  const faults = { crashBeforeCommitLine: false, failWrite: false, writeDelayMs: 0, poisoned: 0 };
  const journal = await Journal.open(journalPath, {
    beforeCommitLine: () => {
      if (faults.crashBeforeCommitLine) throw new Error('queda simulada');
    },
    write: async (fh, data) => {
      if (faults.failWrite) throw new Error('disco cheio');
      if (faults.writeDelayMs > 0) await new Promise((ok) => setTimeout(ok, faults.writeDelayMs));
      return fh.write(data);
    },
    onPoison: () => {
      faults.poisoned += 1;
    },
  });
  const lines: string[] = [];
  const logger: Logger = { info: (l) => lines.push(l), error: (l) => lines.push(l) };
  const server = createApp({
    db,
    logger,
    corsOrigin: opts.corsOrigin ?? null,
    trustProxy: opts.trustProxy ?? 'none',
    trustProxyFrom: parseCidrs(opts.trustProxyFrom ?? ['127.0.0.0/8', '::1/128']),
    isHealthy: () => journal.healthy,
    limits: { ipPerMinute: opts.ipPerMinute ?? 100_000, ...(opts.optionsPerMinute ? { optionsPerMinute: opts.optionsPerMinute } : {}) },
    extraRoutes: buildRoutes({
      journal,
      condosPerHour: opts.condosPerHour ?? 100_000,
      ...(opts.devicePerMinute ? { devicePerMinute: opts.devicePerMinute } : {}),
      ...(opts.quotaRecords ? { quotaRecords: opts.quotaRecords } : {}),
      ...(opts.claimsPerHour ? { claimsPerHour: opts.claimsPerHour } : {}),
      ...(opts.recoveryPerHour ? { recoveryPerHour: opts.recoveryPerHour } : {}),
      ...(opts.reenrollPerHour ? { reenrollPerHour: opts.reenrollPerHour } : {}),
    }),
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(
    method: string,
    path: string,
    o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Res> {
    const headers: Record<string, string> = { ...o.headers };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    const init: RequestInit = { method, headers };
    if (o.body !== undefined) {
      init.body = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
      headers['Content-Type'] = 'application/json';
    }
    const r = await fetch(`${base}${path}`, init);
    const text = await r.text();
    return { status: r.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null, headers: r.headers };
  }

  /** Cadastra um condomínio pelo caminho real: código da CLI + POST /v1/condos. */
  async function enroll(): Promise<Account> {
    const code = await createEnrollCode(db);
    const t = newToken();
    const r = await call('POST', '/v1/condos', {
      body: { enrollCode: code, keyId: randomBytes(16).toString('base64'), tokenHash: t.hashB64 },
    });
    if (r.status !== 201) throw new Error(`enroll falhou: ${r.status}`);
    return { condoId: r.json!.condoId as string, deviceId: r.json!.deviceId as string, token: t.token };
  }

  /** Aparelho ativo ou pendente inserido direto no banco (atalho: os fluxos reais estão em tests/helpers/flows.ts). */
  async function addDevice(condoId: string, o: { pending?: boolean } = {}): Promise<Account> {
    const t = newToken();
    const deviceId = randomUUID();
    await db.query('INSERT INTO devices (id, condo_id, token_hash, pending) VALUES ($1, $2, $3, $4)', [
      deviceId,
      condoId,
      t.hash,
      o.pending ?? false,
    ]);
    return { condoId, deviceId, token: t.token };
  }

  async function close(): Promise<void> {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    await journal.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (!opts.db) await db.close();
  }

  return { db, journal, journalPath, faults, base, lines, call, enroll, addDevice, close };
}

export type Env = Awaited<ReturnType<typeof makeEnv>>;
