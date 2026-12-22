import {
  SyncAbortedError,
  SyncApiError,
  SyncAuthError,
  SyncKeyMismatchError,
  SyncPayloadTooLargeError,
  SyncRateLimitedError,
  SyncResyncRequiredError,
  SyncTransientError,
  type SyncAuthCode,
} from '../errors';
import {
  KNOWN_API_ERRORS,
  SYNC_PULL_MAX_ITEMS,
  SYNC_PUSH_MAX_ITEMS,
  isCount,
  isEpoch,
  isObject,
  parseJseq,
  parsePullResponse,
  parsePushResponse,
  type PullResponse,
  type PushResponse,
} from '../domain/sync-wire';

/**
 * Transporte da sincronização: o único ponto do app que fala com a API própria (origem fixa do build).
 * Só entrega ao motor respostas já validadas; decifrar fica para quem chama, depois disto.
 * Nunca loga nem repassa token, chave ou corpo da resposta em mensagem de erro.
 */

/** Inatividade: reinicia a cada cabeçalho ou pedaço do corpo recebido. */
export const SYNC_TIMEOUT_MS = 15_000;
/** Teto da requisição inteira, mesmo com o servidor pingando bytes. */
export const SYNC_TOTAL_TIMEOUT_MS = 120_000;
/** Igual ao MAX_BODY_BYTES do servidor: acima disso ele recusa com 413. */
export const SYNC_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_SINCE = 999_999_999_999_999; // 15 dígitos, como o servidor
/** Página de pull: 4 MiB de blobs em base64, mais o envelope JSON e folga. */
export const SYNC_MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
/** Corpo de erro é pequeno: acima disso não é resposta do servidor. */
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const DEFAULT_RETRY_AFTER_SEC = 60;
const MAX_RETRY_AFTER_SEC = 3600;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const KEY_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const REVOKE_REASON_RE = /^[a-z][a-z-]{0,31}$/;
const REVOKE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Códigos aceitos por status para 401/403 (docs/arquitetura-sync.md, seção 7). Fora disso, resposta suspeita. */
const AUTH_BY_STATUS: Record<number, readonly string[]> = {
  401: ['unauthorized'],
  403: ['revoked', 'pending', 'recovery_auth_required', 'recovery_not_reset_device', 'forbidden'],
};
const SUSPENDING: readonly string[] = ['unauthorized', 'revoked', 'pending'];

export interface SyncCredentials {
  /** Token do aparelho (32 bytes em base64url, 43 caracteres). */
  token: string;
  /** Identificador da chave de dados (16 bytes em base64url, 22 caracteres). Ausente só em rotas que não o exigem. */
  keyId?: string;
}

export interface ApiRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Caminho da API, começando por `/v1/`. */
  path: string;
  query?: Record<string, string | number>;
  /** Corpo JSON (POST/PUT). */
  body?: unknown;
  token?: string;
  keyId?: string;
  /**
   * Status de sucesso aceitos (padrão 200 e 204). O 201 só vale onde a rota o define (criar condomínio, recadastro,
   * criar pareamento); o 202 só em `GET /v1/pairings/:id/result` (ainda aguardando a confirmação).
   */
  accept?: readonly (200 | 201 | 202 | 204)[];
  /**
   * Pedido que sobrevive ao `abortAll` (e usa `keepalive`): só para avisar o servidor de que algo foi cancelado no instante
   * do bloqueio ("Não fui eu" ao bloquear). Já nasce recusado se o transporte estiver fechado.
   */
  detached?: boolean;
}

export interface ApiResponse {
  status: 200 | 201 | 202 | 204;
  /** Corpo JSON já parseado, mas ainda não validado no formato da rota. `null` no 204. */
  body: unknown;
  /** `X-Jseq` da resposta, se veio e é válido. */
  jseq: number | null;
  /** `X-Epoch` e `X-Head` (o 204 só os leva nos cabeçalhos). */
  epoch: string | null;
  head: number | null;
}

export interface SyncTransportOptions {
  /** Origem da API (`import.meta.env.VITE_SYNC_ORIGIN`): https, sem caminho. */
  origin: string;
  fetchImpl?: typeof fetch;
  /** Inatividade máxima (padrão 15 s). */
  timeoutMs?: number;
  /** Teto total por requisição (padrão 120 s). */
  totalTimeoutMs?: number;
  maxResponseBytes?: number;
}

export interface SyncTransport {
  request(req: ApiRequest): Promise<ApiResponse>;
  pull(creds: Required<SyncCredentials>, opts: { since: number; limit?: number; full?: boolean }): Promise<PullResponse>;
  push(
    creds: Required<SyncCredentials>,
    changes: { rid: string; baseRev: number; blob: string; deleted?: boolean }[],
  ): Promise<PushResponse>;
  /**
   * Bloqueio: avança a geração e cancela tudo em andamento. Enquanto não houver `resume()`, qualquer `request` novo
   * rejeita com SyncAbortedError, e quem começou antes também rejeita, mesmo que a resposta chegue depois.
   */
  abortAll(): void;
  /** Reabre o transporte para a sessão seguinte (chamar ao desbloquear, antes do primeiro request dela). */
  resume(): void;
}

/** Origem do build, ou null quando o build não tem sincronização. */
export function buildSyncOrigin(): string | null {
  const o = import.meta.env.VITE_SYNC_ORIGIN;
  return typeof o === 'string' && o !== '' ? o : null;
}

function retryAfterSeconds(header: string | null): number {
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return DEFAULT_RETRY_AFTER_SEC;
  return Math.min(Math.max(Number(header), 1), MAX_RETRY_AFTER_SEC);
}

export function createSyncTransport(options: SyncTransportOptions): SyncTransport {
  let base: URL;
  try {
    base = new URL(options.origin);
  } catch {
    throw new Error('Origem de sincronização inválida.');
  }
  if (base.protocol !== 'https:' || base.origin !== options.origin) throw new Error('Origem de sincronização inválida.');
  const origin = base.origin;
  const idleMs = options.timeoutMs ?? SYNC_TIMEOUT_MS;
  const totalMs = options.totalTimeoutMs ?? SYNC_TOTAL_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? SYNC_MAX_RESPONSE_BYTES;
  const inFlight = new Set<AbortController>();
  let generation = 0;
  let closed = false;

  async function readBody(res: Response, limit: number, signal: AbortSignal, tick: () => void, abortErr: () => Error): Promise<string> {
    const declared = res.headers.get('content-length');
    if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
      void res.body?.cancel().catch(() => undefined);
      throw new SyncTransientError();
    }
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (signal.aborted) throw abortErr();
        if (done) break;
        tick();
        total += value.byteLength;
        if (total > limit) throw new SyncTransientError();
        chunks.push(value);
      }
    } catch (e) {
      void reader.cancel().catch(() => undefined);
      throw e;
    }
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(all);
    } catch {
      throw new SyncTransientError();
    }
  }

  const isJson = (res: Response): boolean => /^application\/json(\s*;|$)/i.test(res.headers.get('content-type') ?? '');

  function parseJson(text: string): unknown {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }

  /** Erros HTTP: só viram erro tipado se o corpo for JSON válido com `error` conhecido e coerente com o status. */
  function classify(status: number, res: Response, text: string): never {
    const body = isJson(res) ? parseJson(text) : undefined;
    const code = isObject(body) && typeof body.error === 'string' && KNOWN_API_ERRORS.includes(body.error) ? body.error : null;

    if (status === 429) throw new SyncRateLimitedError(retryAfterSeconds(res.headers.get('retry-after')), code);
    if (status >= 500 || code === null || !isObject(body)) throw new SyncTransientError();

    if (status === 401 || status === 403) {
      if (!AUTH_BY_STATUS[status]?.includes(code)) throw new SyncTransientError();
      if (!SUSPENDING.includes(code)) throw new SyncApiError(status, code);
      let reason: string | null = null;
      let on: string | null = null;
      if (code === 'revoked') {
        if (typeof body.reason !== 'string' || !REVOKE_REASON_RE.test(body.reason)) throw new SyncTransientError();
        if (body.on !== undefined && body.on !== null && (typeof body.on !== 'string' || !REVOKE_DATE_RE.test(body.on))) throw new SyncTransientError();
        reason = body.reason;
        on = typeof body.on === 'string' ? body.on : null;
      }
      throw new SyncAuthError(status, code as SyncAuthCode, reason, on);
    }
    if (status === 410) {
      if (code !== 'resync_required' || !isEpoch(body.epoch) || !isCount(body.head)) throw new SyncTransientError();
      throw new SyncResyncRequiredError(body.epoch, body.head);
    }
    if (status === 409 && code === 'key_mismatch') {
      if (!isEpoch(body.epoch) || !isCount(body.head)) throw new SyncTransientError();
      throw new SyncKeyMismatchError(body.epoch, body.head);
    }
    if (status >= 400 && status < 500) throw new SyncApiError(status, code);
    throw new SyncTransientError();
  }

  async function request(req: ApiRequest): Promise<ApiResponse> {
    if (!/^\/v1\/[A-Za-z0-9/_-]*$/.test(req.path) || req.path.includes('//') || req.path.includes('..')) throw new Error('Caminho de API inválido.');
    const url = new URL(req.path, origin);
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (req.token !== undefined) {
      if (!TOKEN_RE.test(req.token)) throw new Error('Token de sincronização inválido.');
      headers.Authorization = `Bearer ${req.token}`;
    }
    if (req.keyId !== undefined) {
      if (!KEY_ID_RE.test(req.keyId)) throw new Error('Identificador de chave inválido.');
      headers['X-Key-Id'] = req.keyId;
    }
    let payload: string | undefined;
    if (req.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(req.body);
      if (new TextEncoder().encode(payload).byteLength > SYNC_MAX_REQUEST_BYTES) throw new SyncPayloadTooLargeError();
    }

    if (closed) throw new SyncAbortedError();
    const gen = generation;
    const controller = new AbortController();
    const detached = req.detached === true;
    if (!detached) inFlight.add(controller);
    let timedOut = false;
    // Só o abortAll (bloqueio) é abort "de verdade"; estouro de tempo é falha transitória.
    const abortErr = (): Error => (timedOut ? new SyncTransientError() : new SyncAbortedError());
    const stale = (): boolean => !detached && gen !== generation;
    const expire = (): void => {
      timedOut = true;
      controller.abort();
    };
    let idle = setTimeout(expire, idleMs);
    const tick = (): void => {
      clearTimeout(idle);
      idle = setTimeout(expire, idleMs);
    };
    const total = setTimeout(expire, totalMs);
    const signal = controller.signal;
    try {
      let res: Response;
      try {
        res = await (options.fetchImpl ?? fetch)(url.toString(), {
          method: req.method,
          headers,
          body: payload,
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          ...(detached && { keepalive: true }),
          signal,
        });
      } catch {
        throw stale() || (signal.aborted && !timedOut && !detached) ? new SyncAbortedError() : new SyncTransientError();
      }
      if (stale()) throw new SyncAbortedError();
      if (signal.aborted) throw abortErr();
      tick();
      if (res.redirected || res.type === 'opaqueredirect' || (res.url !== '' && new URL(res.url).origin !== origin)) throw new SyncTransientError();

      const accepted = req.accept ?? [200, 204];
      const ok = (accepted as readonly number[]).includes(res.status);
      let text: string;
      try {
        text = await readBody(res, ok ? maxBytes : MAX_ERROR_BODY_BYTES, signal, tick, abortErr);
      } catch (e) {
        if (e instanceof SyncTransientError || e instanceof SyncAbortedError) throw e;
        throw signal.aborted ? abortErr() : new SyncTransientError();
      }
      if (stale()) throw new SyncAbortedError();
      if (signal.aborted) throw abortErr();

      if (!ok) return classify(res.status, res, text);

      const jseqHeader = res.headers.get('x-jseq');
      const jseq = parseJseq(jseqHeader);
      const epochHeader = res.headers.get('x-epoch');
      const headHeader = res.headers.get('x-head');
      const head = headHeader === null ? null : parseJseq(headHeader);
      if ((jseqHeader !== null && jseq === null) || (headHeader !== null && head === null) || (epochHeader !== null && !isEpoch(epochHeader))) {
        throw new SyncTransientError();
      }
      let result: ApiResponse;
      if (res.status === 204) {
        if (text !== '') throw new SyncTransientError();
        result = { status: 204, body: null, jseq, epoch: epochHeader, head };
      } else {
        if (!isJson(res)) throw new SyncTransientError();
        const body = parseJson(text);
        if (body === undefined) throw new SyncTransientError();
        result = { status: res.status as 200 | 201 | 202, body, jseq, epoch: epochHeader, head };
      }
      // Última conferência: um bloqueio durante o processamento também descarta o resultado.
      if (stale()) throw new SyncAbortedError();
      return result;
    } finally {
      clearTimeout(idle);
      clearTimeout(total);
      inFlight.delete(controller);
    }
  }

  /** `X-Jseq` e `jseq` do corpo, se os dois vierem, precisam concordar. */
  function jseqOf(res: ApiResponse, bodyJseq: number | null): number | null {
    if (bodyJseq !== null && res.jseq !== null && bodyJseq !== res.jseq) throw new SyncTransientError();
    const out = res.jseq ?? bodyJseq;
    // Toda resposta autenticada de sync traz o `jseq` (R3): sem ele não dá para vigiar o diário, e a resposta não vale.
    if (out === null) throw new SyncTransientError();
    return out;
  }

  return {
    request,
    async pull(creds, opts) {
      const limit = opts.limit ?? 500;
      if (!Number.isSafeInteger(opts.since) || opts.since < 0 || opts.since > MAX_SINCE || !Number.isInteger(limit) || limit < 1 || limit > SYNC_PULL_MAX_ITEMS) {
        throw new Error('Parâmetros de pull inválidos.');
      }
      const res = await request({
        method: 'GET',
        path: '/v1/sync/pull',
        query: { since: opts.since, limit, ...(opts.full ? { full: 1 } : {}) },
        token: creds.token,
        keyId: creds.keyId,
      });
      const parsed = res.status === 200 ? parsePullResponse(res.body, opts.since) : null;
      if (!parsed || (res.epoch !== null && res.epoch !== parsed.epoch) || (res.head !== null && res.head !== parsed.head)) throw new SyncTransientError();
      return { ...parsed, jseq: jseqOf(res, parsed.jseq) };
    },
    async push(creds, changes) {
      if (changes.length < 1 || changes.length > SYNC_PUSH_MAX_ITEMS) throw new Error('Lote de push inválido.');
      const res = await request({ method: 'POST', path: '/v1/sync/push', body: { changes }, token: creds.token, keyId: creds.keyId });
      const parsed = res.status === 200 ? parsePushResponse(res.body, changes.map((c) => c.rid)) : null;
      if (!parsed || (res.epoch !== null && res.epoch !== parsed.epoch) || (res.head !== null && res.head !== parsed.head)) throw new SyncTransientError();
      return { ...parsed, jseq: jseqOf(res, parsed.jseq) };
    },
    abortAll() {
      generation += 1;
      closed = true;
      for (const c of [...inFlight]) c.abort();
    },
    resume() {
      closed = false;
    },
  };
}

let shared: SyncTransport | null = null;

/** Transporte do build (origem fixa). Null se o build não tem sincronização. Um só, para o bloqueio abortar tudo. */
export function getSyncTransport(): SyncTransport | null {
  if (shared) return shared;
  const origin = buildSyncOrigin();
  if (!origin) return null;
  shared = createSyncTransport({ origin });
  return shared;
}

/** Aborta as requisições de sincronização em andamento. Chamada ao bloquear/encerrar a sessão; sem transporte, não faz nada. */
export function abortSyncRequests(): void {
  shared?.abortAll();
}

/** Reabre o transporte do build para a sessão que acaba de desbloquear. Sem transporte, não faz nada. */
export function resumeSyncRequests(): void {
  shared?.resume();
}
