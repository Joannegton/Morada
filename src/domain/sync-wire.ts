import { isLiveLength } from './sync-envelope';

/**
 * Formato das respostas da API de sincronização. Validação estrita, antes de qualquer decifração:
 * o que não bate com o formato vira `null` e o transporte trata como falha transitória.
 * Os nomes e limites seguem o servidor (server/src/sync.ts) e docs/arquitetura-sync.md.
 */

export const SYNC_TOMBSTONE_BYTES = 284;
export const SYNC_LIVE_MIN_BYTES = 540;
export const SYNC_LIVE_MAX_BYTES = 262_172;
export const SYNC_PULL_MAX_ITEMS = 1000;
export const SYNC_PUSH_MAX_ITEMS = 100;

/** `error` que o servidor pode devolver (docs/arquitetura-sync.md, seção 7). Qualquer outro é desconhecido. */
export const KNOWN_API_ERRORS: readonly string[] = [
  'bad_request',
  'unauthorized',
  'revoked',
  'pending',
  'recovery_auth_required',
  'recovery_not_reset_device',
  'forbidden',
  'not_found',
  'method_not_allowed',
  'length_required',
  'key_mismatch',
  'cannot_revoke_self',
  'rotation_conflict',
  'devices_active',
  'resync_required',
  'too_large',
  'rate_limited',
  'revoke_limit',
  'add_limit',
  'internal',
  'unavailable',
];

export interface PullChange {
  rid: string;
  rev: number;
  /** base64 padrão, como o servidor envia. */
  blob: string;
  deleted: boolean;
}

export interface PullResponse {
  changes: PullChange[];
  next: number;
  hasMore: boolean;
  epoch: string;
  head: number;
  /** `jseq` do corpo, já validado; null se não veio. */
  jseq: number | null;
}

export type PushResult =
  | { rid: string; status: 'ok'; rev: number }
  | { rid: string; status: 'conflict'; current: { rev: number; blob: string; deleted: boolean } | null }
  | { rid: string; status: 'conflict'; current: { rev: number; deleted: boolean }; truncated: true }
  | { rid: string; status: 'rejected'; reason: string };

export interface PushResponse {
  results: PushResult[];
  epoch: string;
  head: number;
  jseq: number | null;
}

type Obj = Record<string, unknown>;

const RID_RE = /^[0-9a-f]{32}$/;
const EPOCH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REASON_RE = /^[a-z_]{1,32}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BLOB_MAX_CHARS = Math.ceil(SYNC_LIVE_MAX_BYTES / 3) * 4;

export function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function exactKeys(o: Obj, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  return required.every((k) => k in o) && keys.every((k) => required.includes(k) || optional.includes(k));
}

export const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isRev = (v: unknown): v is number => isCount(v) && v >= 1;

/** Quantidade de bytes de um base64 padrão com preenchimento correto; null se não for canônico. */
export function base64ByteLength(text: unknown): number | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > BLOB_MAX_CHARS || text.length % 4 !== 0 || !B64_RE.test(text)) return null;
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return (text.length / 4) * 3 - pad;
}

/** IV (12) + tag GCM (16) em volta do texto claro. */
const CIPHER_OVERHEAD = 28;

function blobFits(blob: unknown, deleted: boolean): blob is string {
  const n = base64ByteLength(blob);
  if (n === null) return false;
  if (deleted) return n === SYNC_TOMBSTONE_BYTES;
  return n >= SYNC_LIVE_MIN_BYTES && n <= SYNC_LIVE_MAX_BYTES && isLiveLength(n - CIPHER_OVERHEAD);
}

export function isEpoch(v: unknown): v is string {
  return typeof v === 'string' && EPOCH_RE.test(v);
}

/** Contador do diário do servidor (X-Jseq): inteiro não negativo seguro. */
export function parseJseq(text: string | null): number | null {
  if (text === null || !/^\d{1,15}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** Pull: `since` é o cursor pedido. Revs crescentes, acima de `since`, e `next` coerente com a página. */
export function parsePullResponse(body: unknown, since: number): PullResponse | null {
  if (!isObject(body) || !exactKeys(body, ['changes', 'next', 'hasMore', 'epoch', 'head'], ['jseq'])) return null;
  const { changes, next, hasMore, epoch, head } = body;
  if (!Array.isArray(changes) || changes.length > SYNC_PULL_MAX_ITEMS) return null;
  if (!isCount(next) || typeof hasMore !== 'boolean' || !isEpoch(epoch) || !isCount(head)) return null;
  if ('jseq' in body && !isCount(body.jseq)) return null;
  const jseq = isCount(body.jseq) ? body.jseq : null;
  const out: PullChange[] = [];
  const seen = new Set<string>();
  let last = since;
  for (const c of changes) {
    if (!isObject(c) || !exactKeys(c, ['rid', 'rev', 'blob', 'deleted'])) return null;
    if (typeof c.rid !== 'string' || !RID_RE.test(c.rid) || seen.has(c.rid)) return null;
    if (!isRev(c.rev) || c.rev <= last || typeof c.deleted !== 'boolean' || !blobFits(c.blob, c.deleted)) return null;
    seen.add(c.rid);
    last = c.rev;
    out.push({ rid: c.rid, rev: c.rev, blob: c.blob, deleted: c.deleted });
  }
  // `next` nunca fica antes da última rev entregue nem passa do head; com mais páginas, o cursor avança.
  // Exceção: servidor atrás do cursor (backup restaurado). O servidor real devolve página vazia com `next` = since e
  // `head` < since. O motor trata como resync.
  const behind = changes.length === 0 && !hasMore && head < since && next === since;
  if (!behind && (next < last || next > head)) return null;
  if (hasMore && next <= since) return null;
  return { changes: out, next, hasMore, epoch, head, jseq };
}

function parseResult(r: unknown, sentRid: string): PushResult | null {
  if (!isObject(r)) return null;
  const rid = r.rid;
  if (rid !== sentRid) return null; // o servidor devolve os resultados na ordem do lote, com o mesmo rid
  if (r.status === 'ok') return exactKeys(r, ['rid', 'status', 'rev']) && isRev(r.rev) ? { rid, status: 'ok', rev: r.rev } : null;
  if (r.status === 'rejected') {
    return exactKeys(r, ['rid', 'status', 'reason']) && typeof r.reason === 'string' && REASON_RE.test(r.reason)
      ? { rid, status: 'rejected', reason: r.reason }
      : null;
  }
  if (r.status !== 'conflict') return null;
  if (r.current === null) return exactKeys(r, ['rid', 'status', 'current']) ? { rid, status: 'conflict', current: null } : null;
  const cur = r.current;
  if (!isObject(cur) || typeof cur.deleted !== 'boolean' || !isRev(cur.rev)) return null;
  if (r.truncated === true) {
    return exactKeys(r, ['rid', 'status', 'current', 'truncated']) && exactKeys(cur, ['rev', 'deleted'])
      ? { rid, status: 'conflict', current: { rev: cur.rev, deleted: cur.deleted }, truncated: true }
      : null;
  }
  if (!exactKeys(r, ['rid', 'status', 'current']) || !exactKeys(cur, ['rev', 'blob', 'deleted']) || !blobFits(cur.blob, cur.deleted)) return null;
  return { rid, status: 'conflict', current: { rev: cur.rev, blob: cur.blob, deleted: cur.deleted } };
}

/** Push: um resultado para cada rid enviado, na mesma ordem e com o mesmo rid. */
export function parsePushResponse(body: unknown, sentRids: readonly string[]): PushResponse | null {
  if (!isObject(body) || !exactKeys(body, ['results', 'epoch', 'head'], ['jseq'])) return null;
  const { results, epoch, head } = body;
  if (!Array.isArray(results) || results.length !== sentRids.length || sentRids.length > SYNC_PUSH_MAX_ITEMS) return null;
  if (!isEpoch(epoch) || !isCount(head)) return null;
  if ('jseq' in body && !isCount(body.jseq)) return null;
  const jseq = isCount(body.jseq) ? body.jseq : null;
  const out: PushResult[] = [];
  for (const [i, r] of results.entries()) {
    const p = parseResult(r, sentRids[i]!);
    if (!p) return null;
    out.push(p);
  }
  return { results: out, epoch, head, jseq };
}
