import { HttpError, readBody, type Ctx, type Route } from './app.ts';
import { reply, type AuthDevice } from './auth.ts';
import type { Db, Queryable } from './db.ts';
import type { Journal } from './journal.ts';
import { assertActorActive, lockCondo } from './limits.ts';
import { decodeB64, safeEqual, toBuffer } from './util.ts';

// Limites da seção 7 de docs/arquitetura-sync.md.
export const MAX_BATCH_ITEMS = 100;
export const TOMBSTONE_BYTES = 284;
export const LIVE_MIN_BYTES = 540;
export const LIVE_MAX_BYTES = 262_172;
export const QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
export const QUOTA_RECORDS = 300_000;
export const PULL_MAX_ITEMS = 1000;
export const PULL_DEFAULT_ITEMS = 500;
export const PULL_MAX_BASE64_BYTES = 4 * 1024 * 1024;
export const TOMBSTONE_RETENTION_DAYS = 90;

const RID_RE = /^[0-9a-f]{32}$/;
// Teto de caracteres base64 de um blob vivo (262 172 B => 349 563 caracteres, com folga para o padding).
const BLOB_MAX_CHARS = Math.ceil(LIVE_MAX_BYTES / 3) * 4;

export type Reason = 'size' | 'tombstone_size' | 'duplicate_rid' | 'quota' | 'invalid';

type ItemResult =
  | { rid: string | null; status: 'ok'; rev: number }
  | { rid: string | null; status: 'conflict'; current: { rev: number; blob: string; deleted: boolean } | null }
  // Sem blob: o orçamento de 4 MiB da resposta acabou ou o baseRev passa da rev atual. O cliente busca pelo pull.
  | { rid: string | null; status: 'conflict'; current: { rev: number; deleted: boolean }; truncated: true }
  | { rid: string | null; status: 'rejected'; reason: Reason };

type ParsedItem =
  | { valid: false; ridText: string | null }
  | { valid: true; ridText: string; rid: Buffer; baseRev: number; deleted: boolean; blob: Buffer | null };

function parseItem(raw: unknown): ParsedItem {
  const it = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const ridText = typeof it.rid === 'string' && it.rid.length <= 64 ? it.rid : null;
  if (ridText === null || !RID_RE.test(ridText)) return { valid: false, ridText };
  const baseRev = it.baseRev;
  if (typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0) return { valid: false, ridText };
  if (it.deleted !== undefined && typeof it.deleted !== 'boolean') return { valid: false, ridText };
  // Blob grande demais: nem decodifica; o tamanho nulo cai em size/tombstone_size.
  const tooBig = typeof it.blob === 'string' && it.blob.length > BLOB_MAX_CHARS;
  const blob = tooBig ? null : decodeB64(it.blob, { maxChars: BLOB_MAX_CHARS });
  if (!tooBig && !blob) return { valid: false, ridText };
  return { valid: true, ridText, rid: Buffer.from(ridText, 'hex'), baseRev, deleted: it.deleted === true, blob };
}

/** `X-Key-Id`: 16 bytes em base64. Ausente ou malformado: 400. Diferente de `sync_condos.key_id`: 409 `key_mismatch`. */
export function readKeyId(ctx: Ctx): Buffer {
  const h = ctx.req.headers['x-key-id'];
  const keyId = typeof h === 'string' ? decodeB64(h, { exact: 16 }) : null;
  if (!keyId) throw new HttpError(400, 'bad_request');
  return keyId;
}

export interface CondoState {
  epoch: string;
  key_id: Uint8Array;
  rev: string;
  gc_rev: string;
  bytes_used: string;
  records_count: string;
}

export function assertKeyId(c: Pick<CondoState, 'epoch' | 'key_id' | 'rev'>, keyId: Buffer): void {
  if (!safeEqual(toBuffer(c.key_id), keyId)) {
    // `epoch` e `head` no erro: o cliente distingue "chave trocada" de "servidor restaurado" (4.2).
    throw new HttpError(409, 'key_mismatch', { epoch: c.epoch, head: Number(c.rev) });
  }
}

async function readJsonBody(ctx: Ctx): Promise<Record<string, unknown>> {
  const buf = await readBody(ctx.req); // teto de 2 MiB (MAX_BODY_BYTES)
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'bad_request');
  return parsed as Record<string, unknown>;
}

const CONDO_COLS = 'SELECT epoch, key_id, rev::text AS rev, gc_rev::text AS gc_rev, bytes_used::text AS bytes_used, records_count::text AS records_count FROM sync_condos WHERE id = $1';

function b64Size(len: number): number {
  return Math.ceil(len / 3) * 4;
}

async function push(ctx: Ctx, auth: AuthDevice, journal: Journal, quotaRecords: number): Promise<void> {
  const keyId = readKeyId(ctx);
  const body = await readJsonBody(ctx);
  const changes = body.changes;
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_BATCH_ITEMS) throw new HttpError(400, 'bad_request');
  const items = changes.map(parseItem);

  const out = await ctx.db.transaction(async (tx) => {
    // Ordem: condomínio (rev sem buraco), depois o aparelho que age.
    await lockCondo(tx, auth.condoId);
    await assertActorActive(tx, auth.deviceId);
    const { rows } = await tx.query<CondoState>(CONDO_COLS, [auth.condoId]);
    const condo = rows[0];
    if (!condo) throw new HttpError(401, 'unauthorized');
    assertKeyId(condo, keyId);
    await tx.query('UPDATE devices SET synced = true WHERE id = $1 AND NOT synced', [auth.deviceId]);

    // Um só SELECT para todos os rids do lote (sem N+1). Só metadados: o blob é lido, no máximo, em conflito.
    const wanted = items.flatMap((it) => (it.valid ? [it.rid.toString('hex')] : []));
    const found = await tx.query<{ rid: Uint8Array; rev: string; deleted: boolean; len: number }>(
      `SELECT rid, rev::text AS rev, deleted, length(blob)::int AS len FROM records
        WHERE condo_id = $1 AND rid = ANY(ARRAY(SELECT decode(x, 'hex') FROM unnest($2::text[]) AS x))`,
      [auth.condoId, wanted],
    );
    const existingByRid = new Map(found.rows.map((r) => [toBuffer(r.rid).toString('hex'), { rev: Number(r.rev), deleted: r.deleted, len: r.len }]));

    const startRev = Number(condo.rev);
    const startBytes = Number(condo.bytes_used);
    const startCount = Number(condo.records_count);
    let rev = startRev;
    let bytes = startBytes;
    let count = startCount;
    let conflictBudget = PULL_MAX_BASE64_BYTES; // base64 devolvido em blobs de conflito, por resposta
    const seen = new Set<string>();
    const results: ItemResult[] = [];

    for (const it of items) {
      if (!it.valid) {
        results.push({ rid: it.ridText, status: 'rejected', reason: 'invalid' }); // rid, baseRev, deleted ou base64 malformado
        continue;
      }
      const echo = it.ridText;
      const reject = (reason: Reason): void => void results.push({ rid: echo, status: 'rejected', reason });
      const ridHex = it.rid.toString('hex');
      if (seen.has(ridHex)) {
        reject('duplicate_rid');
        continue;
      }
      seen.add(ridHex);
      const blob = it.blob;
      const len = blob?.length ?? 0;
      if (!blob || (it.deleted ? len !== TOMBSTONE_BYTES : len < LIVE_MIN_BYTES || len > LIVE_MAX_BYTES)) {
        reject(it.deleted ? 'tombstone_size' : 'size');
        continue;
      }

      const existing = existingByRid.get(ridHex);
      if (existing ? existing.rev !== it.baseRev : it.baseRev > 0) {
        if (!existing) {
          results.push({ rid: echo, status: 'conflict', current: null });
        } else if (it.baseRev > existing.rev || b64Size(existing.len) > conflictBudget) {
          results.push({ rid: echo, status: 'conflict', current: { rev: existing.rev, deleted: existing.deleted }, truncated: true });
        } else {
          const full = await tx.query<{ blob: Uint8Array }>('SELECT blob FROM records WHERE condo_id = $1 AND rid = $2', [auth.condoId, it.rid]);
          const cur = full.rows[0];
          if (!cur) throw new Error('registro sumiu sob lock');
          conflictBudget -= b64Size(existing.len);
          results.push({ rid: echo, status: 'conflict', current: { rev: existing.rev, blob: toBuffer(cur.blob).toString('base64'), deleted: existing.deleted } });
        }
        continue;
      }

      // Cotas por condomínio. Encolher um registro existente nunca é bloqueado.
      const delta = len - (existing?.len ?? 0);
      if (!existing && count >= quotaRecords) {
        reject('quota');
        continue;
      }
      if (delta > 0 && bytes + delta > QUOTA_BYTES) {
        reject('quota');
        continue;
      }

      rev += 1;
      bytes += delta;
      if (!existing) count += 1;
      await tx.query(
        `INSERT INTO records (condo_id, rid, rev, blob, deleted, deleted_on)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $5::boolean THEN current_date END)
         ON CONFLICT (condo_id, rid) DO UPDATE
           SET rev = EXCLUDED.rev, blob = EXCLUDED.blob, deleted = EXCLUDED.deleted, deleted_on = EXCLUDED.deleted_on`,
        [auth.condoId, it.rid, rev, blob, it.deleted],
      );
      results.push({ rid: echo, status: 'ok', rev });
    }

    if (rev !== startRev || bytes !== startBytes || count !== startCount) {
      await tx.query('UPDATE sync_condos SET rev = $2, bytes_used = $3, records_count = $4 WHERE id = $1', [auth.condoId, rev, bytes, count]);
    }
    return { results, epoch: condo.epoch, head: rev };
  });
  reply(ctx, journal, { ...auth, epoch: out.epoch, head: out.head }, 200, { results: out.results });
}

function queryParam(ctx: Ctx, name: string): string | null {
  const v = new URL(ctx.req.url ?? '', 'http://x').searchParams.getAll(name);
  if (v.length > 1) throw new HttpError(400, 'bad_request');
  return v[0] ?? null;
}

function intParam(raw: string | null, def: number, min: number, max: number): number {
  if (raw === null) return def;
  if (!/^\d{1,15}$/.test(raw)) throw new HttpError(400, 'bad_request');
  const n = Number(raw);
  if (n < min || n > max) throw new HttpError(400, 'bad_request');
  return n;
}

function resyncRequired(epoch: string, head: string): HttpError {
  return new HttpError(410, 'resync_required', { epoch, head: Number(head) });
}

async function pull(ctx: Ctx, auth: AuthDevice, journal: Journal): Promise<void> {
  const keyId = readKeyId(ctx);
  const since = intParam(queryParam(ctx, 'since'), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = intParam(queryParam(ctx, 'limit'), PULL_DEFAULT_ITEMS, 1, PULL_MAX_ITEMS);
  const full = queryParam(ctx, 'full') === '1';

  const { rows } = await ctx.db.query<CondoState>(CONDO_COLS, [auth.condoId]);
  const condo = rows[0];
  if (!condo) throw new HttpError(401, 'unauthorized');
  assertKeyId(condo, keyId);
  await ctx.db.query('UPDATE devices SET synced = true WHERE id = $1 AND NOT synced', [auth.deviceId]);
  // Tombstones até gc_rev podem ter sido apagados: quem parou antes disso perdeu exclusões e precisa do resync
  // completo (`full=1`, que baixa o estado inteiro e dispensa os tombstones apagados).
  if (!full && since < Number(condo.gc_rev)) throw resyncRequired(condo.epoch, condo.rev);

  // Passo 1: só metadados, para cortar a página por quantidade e por tamanho sem carregar blobs na memória.
  const meta = await ctx.db.query<{ rev: string; len: number }>(
    'SELECT rev::text AS rev, length(blob)::int AS len FROM records WHERE condo_id = $1 AND rev > $2 ORDER BY rev LIMIT $3',
    [auth.condoId, since, limit + 1],
  );
  let budget = PULL_MAX_BASE64_BYTES;
  let take = 0;
  let lastRev = since;
  for (const m of meta.rows.slice(0, limit)) {
    const size = b64Size(m.len);
    if (take > 0 && size > budget) break;
    budget -= size;
    take += 1;
    lastRev = Number(m.rev);
  }
  const hasMore = meta.rows.length > take;

  let changes: { rid: string; rev: number; blob: string; deleted: boolean }[] = [];
  if (take > 0) {
    const page = await ctx.db.query<{ rid: Uint8Array; rev: string; blob: Uint8Array; deleted: boolean }>(
      'SELECT rid, rev::text AS rev, blob, deleted FROM records WHERE condo_id = $1 AND rev > $2 AND rev <= $3 ORDER BY rev',
      [auth.condoId, since, lastRev],
    );
    changes = page.rows.map((r) => ({
      rid: toBuffer(r.rid).toString('hex'),
      rev: Number(r.rev),
      blob: toBuffer(r.blob).toString('base64'),
      deleted: r.deleted,
    }));
  }

  // Consulta final, depois dos registros: `head` nunca fica atrás de uma rev devolvida (senão o cliente veria
  // head < cursor), e o que pode ter mudado durante a leitura é conferido de novo. Um GC que rodou no meio
  // apagou tombstones que esta página não tinha como trazer (410), e um aparelho revogado no meio não recebe a página.
  const fresh = await ctx.db.query<{ epoch: string; head: string; gc_rev: string; key_id: Uint8Array; revoked_reason: string | null; revoked_on: string | null }>(
    `SELECT c.epoch, c.rev::text AS head, c.gc_rev::text AS gc_rev, c.key_id, d.revoked_reason, d.revoked_on::text AS revoked_on
       FROM sync_condos c JOIN devices d ON d.id = $2 WHERE c.id = $1`,
    [auth.condoId, auth.deviceId],
  );
  const f = fresh.rows[0];
  if (!f) throw new HttpError(401, 'unauthorized');
  if (f.revoked_reason !== null) throw new HttpError(403, 'revoked', { reason: f.revoked_reason, on: f.revoked_on });
  if (!safeEqual(toBuffer(f.key_id), keyId)) throw new HttpError(409, 'key_mismatch', { epoch: f.epoch, head: Number(f.head) });
  if (!full && since < Number(f.gc_rev)) throw resyncRequired(f.epoch, f.head);
  reply(ctx, journal, { ...auth, epoch: f.epoch, head: Number(f.head) }, 200, { changes, next: lastRev, hasMore });
}

export type Authed = (fn: (ctx: Ctx, auth: AuthDevice) => Promise<void>) => (ctx: Ctx) => Promise<void>;

export function syncRoutes(authed: Authed, journal: Journal, opts: { quotaRecords?: number } = {}): Record<string, Route> {
  const quotaRecords = opts.quotaRecords ?? QUOTA_RECORDS;
  return {
    '/v1/sync/push': { name: '/v1/sync/push', acceptsBody: true, handlers: { POST: authed((ctx, auth) => push(ctx, auth, journal, quotaRecords)) } },
    '/v1/sync/pull': { name: '/v1/sync/pull', handlers: { GET: authed((ctx, auth) => pull(ctx, auth, journal)) } },
  };
}

export const GC_STATEMENT_TIMEOUT_MS = 60_000;

/**
 * GC de tombstones (4.8): apaga os com `deleted_on < hoje - 90 dias`, abate `bytes_used` e `records_count` e leva
 * `gc_rev` à maior rev apagada. Por condomínio, sob o mesmo `FOR UPDATE` do push, em lotes. Cada transação tem
 * `statement_timeout` próprio (60 s), maior que o da API (5 s). Devolve quantos tombstones foram apagados.
 */
export async function gcTombstones(db: Db, opts: { retentionDays?: number; batch?: number } = {}): Promise<number> {
  const days = opts.retentionDays ?? TOMBSTONE_RETENTION_DAYS;
  const batch = opts.batch ?? 2000;
  const due = await db.transaction(async (tx) => {
    await tx.query(`SET LOCAL statement_timeout = ${GC_STATEMENT_TIMEOUT_MS}`);
    return tx.query<{ condo_id: string }>('SELECT DISTINCT condo_id FROM records WHERE deleted AND deleted_on < current_date - $1::int', [days]);
  });
  let total = 0;
  for (const { condo_id } of due.rows) {
    for (;;) {
      const n = await db.transaction(async (tx) => {
        await tx.query(`SET LOCAL statement_timeout = ${GC_STATEMENT_TIMEOUT_MS}`);
        await lockCondo(tx, condo_id);
        const del = await tx.query<{ rev: string; len: number }>(
          `DELETE FROM records WHERE (condo_id, rid) IN (
             SELECT condo_id, rid FROM records
              WHERE condo_id = $1 AND deleted AND deleted_on < current_date - $2::int LIMIT $3)
           RETURNING rev::text AS rev, length(blob)::int AS len`,
          [condo_id, days, batch],
        );
        if (del.rows.length > 0) {
          const maxRev = del.rows.reduce((m, r) => Math.max(m, Number(r.rev)), 0);
          const freed = del.rows.reduce((sum, r) => sum + r.len, 0);
          await tx.query(
            `UPDATE sync_condos SET gc_rev = greatest(gc_rev, $2), bytes_used = greatest(bytes_used - $3, 0),
                    records_count = greatest(records_count - $4, 0) WHERE id = $1`,
            [condo_id, maxRev, freed, del.rows.length],
          );
        }
        return del.rows.length;
      });
      total += n;
      if (n < batch) break;
    }
  }
  return total;
}

export interface GcJob {
  /** Cancela os timers e espera o GC em curso terminar (para o shutdown fechar o banco depois). */
  stop(): Promise<void>;
  /** Uma execução, ignorada se outra ainda estiver rodando. */
  runOnce(): Promise<void>;
}

/** Job diário do GC. Sem sobreposição; o timer não segura o processo; erro logado só com nome e código. */
export function startGcJob(db: Db, log: (line: string) => void, everyMs = 24 * 60 * 60 * 1000): GcJob {
  let running: Promise<void> | null = null;
  const runOnce = (): Promise<void> => {
    if (running) return running;
    running = gcTombstones(db)
      .then(
        (n) => {
          if (n > 0) log(`gc: ${n} tombstones apagados`);
        },
        (err: unknown) => {
          const code = (err as { code?: unknown } | null)?.code;
          log(`gc falhou: ${err instanceof Error ? err.name : 'desconhecido'}${typeof code === 'string' ? ` ${code}` : ''}`);
        },
      )
      .finally(() => {
        running = null;
      });
    return running;
  };
  const first = setTimeout(() => void runOnce(), 60_000);
  const timer = setInterval(() => void runOnce(), everyMs);
  first.unref();
  timer.unref();
  return {
    runOnce,
    async stop() {
      clearTimeout(first);
      clearInterval(timer);
      await running;
    },
  };
}
