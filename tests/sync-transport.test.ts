import { describe, expect, it, vi } from 'vitest';
import { createSyncTransport, getSyncTransport, abortSyncRequests, type SyncTransport } from '../src/db/sync-transport';
import { SyncPayloadTooLargeError, SyncAbortedError, SyncApiError, SyncAuthError, SyncKeyMismatchError, SyncRateLimitedError, SyncResyncRequiredError, SyncTransientError } from '../src/errors';

const ORIGIN = 'https://api.exemplo.com';
const TOKEN = 'A'.repeat(43);
const KEY_ID = 'B'.repeat(22);
const creds = { token: TOKEN, keyId: KEY_ID };
const EPOCH = '123e4567-e89b-42d3-a456-426614174000';
const RID = 'ab'.repeat(16);

/** Base64 padrão de n bytes. */
const b64 = (n: number) => Buffer.alloc(n, 7).toString('base64');
const LIVE = b64(540); // 512 B de texto claro + IV e tag
const TOMB = b64(284);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

type FetchFn = typeof fetch;
const mk = (fn: (url: string, init: RequestInit) => Promise<Response> | Response, extra: Partial<Parameters<typeof createSyncTransport>[0]> = {}): SyncTransport =>
  createSyncTransport({ origin: ORIGIN, fetchImpl: ((u: string, i: RequestInit) => Promise.resolve(fn(u, i))) as unknown as FetchFn, ...extra });

const pullBody = (over: Record<string, unknown> = {}) => ({
  changes: [{ rid: RID, rev: 5, blob: LIVE, deleted: false }],
  next: 5,
  hasMore: false,
  epoch: EPOCH,
  head: 5,
  jseq: 9,
  ...over,
});

describe('transporte: requisição', () => {
  it('usa redirect error, credentials omit, cache no-store, só a origem do build e cabeçalhos certos', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const t = mk((url, init) => {
      seen.push({ url, init });
      return json(pullBody(), 200, { 'X-Jseq': '9', 'X-Epoch': EPOCH, 'X-Head': '5' });
    });
    const r = await t.pull(creds, { since: 0, limit: 100, full: true });
    expect(r.changes).toHaveLength(1);
    expect(r.jseq).toBe(9);
    const { url, init } = seen[0]!;
    expect(url).toBe(`${ORIGIN}/v1/sync/pull?since=0&limit=100&full=1`);
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const h = init.headers as Record<string, string>;
    expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(h['X-Key-Id']).toBe(KEY_ID);
  });

  it('push envia JSON e valida um resultado por item', async () => {
    let body = '';
    const t = mk((_u, init) => {
      body = String(init.body);
      return json({ results: [{ rid: RID, status: 'ok', rev: 6 }], epoch: EPOCH, head: 6, jseq: 3 });
    });
    const r = await t.push(creds, [{ rid: RID, baseRev: 5, blob: LIVE }]);
    expect(JSON.parse(body)).toEqual({ changes: [{ rid: RID, baseRev: 5, blob: LIVE }] });
    expect(r.results).toEqual([{ rid: RID, status: 'ok', rev: 6 }]);
  });

  it('rejeita origem inválida, caminho fora de /v1/ e credenciais malformadas sem chamar a rede', async () => {
    expect(() => createSyncTransport({ origin: 'http://a.com' })).toThrow();
    expect(() => createSyncTransport({ origin: 'https://a.com/x' })).toThrow();
    const fetchImpl = vi.fn();
    const t = createSyncTransport({ origin: ORIGIN, fetchImpl: fetchImpl as unknown as FetchFn });
    await expect(t.request({ method: 'GET', path: 'https://evil.com/v1/x' })).rejects.toThrow();
    await expect(t.request({ method: 'GET', path: '/v1/../x' })).rejects.toThrow();
    await expect(t.request({ method: 'GET', path: '/v1/x', token: 'curto' })).rejects.toThrow('Token');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a mensagem de erro nunca traz o token', async () => {
    const t = mk(() => new Response('<html>', { status: 502 }));
    const e = await t.pull(creds, { since: 0 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SyncTransientError);
    expect(String((e as Error).message)).not.toContain(TOKEN);
  });
});

describe('transporte: timeout, tamanho e abort', () => {
  it('timeout aborta o fetch e vira falha transitória', async () => {
    const t = createSyncTransport({
      origin: ORIGIN,
      timeoutMs: 20,
      fetchImpl: ((_u: string, init: RequestInit) =>
        new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as unknown as FetchFn,
    });
    await expect(t.pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('abortAll cancela todas as requisições em andamento', async () => {
    const signals: AbortSignal[] = [];
    const t = createSyncTransport({
      origin: ORIGIN,
      fetchImpl: ((_u: string, init: RequestInit) => {
        signals.push(init.signal!);
        return new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))));
      }) as unknown as FetchFn,
    });
    const a = t.pull(creds, { since: 0 });
    const b = t.pull(creds, { since: 1 });
    const results = Promise.allSettled([a, b]);
    t.abortAll();
    const [ra, rb] = await results;
    expect((ra as PromiseRejectedResult).reason).toBeInstanceOf(SyncAbortedError);
    expect((rb as PromiseRejectedResult).reason).toBeInstanceOf(SyncAbortedError);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('descarta a resposta que chega depois do abortAll (mesmo que o fetch ignore o sinal)', async () => {
    let release!: (r: Response) => void;
    const t = mk(() => new Promise<Response>((r) => (release = r)) as unknown as Response);
    const p = t.pull(creds, { since: 0 });
    await Promise.resolve();
    t.abortAll();
    release(json(pullBody()));
    await expect(p).rejects.toBeInstanceOf(SyncAbortedError);
  });

  it('request iniciado depois de abortAll rejeita; com resume() a sessão nova volta a funcionar', async () => {
    const fetchImpl = vi.fn(() => json(pullBody()));
    const t = mk(fetchImpl);
    t.abortAll();
    await expect(t.pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncAbortedError);
    expect(fetchImpl).not.toHaveBeenCalled();
    t.resume();
    await expect(t.pull(creds, { since: 0 })).resolves.toBeTruthy();
  });

  it('resposta de antes do bloqueio não passa para a sessão nova (abortAll + resume enquanto o fetch ainda pendia)', async () => {
    let release!: (r: Response) => void;
    const t = mk(() => new Promise<Response>((r) => (release = r)) as unknown as Response);
    const p = t.pull(creds, { since: 0 });
    await Promise.resolve();
    t.abortAll();
    t.resume();
    release(json(pullBody()));
    await expect(p).rejects.toBeInstanceOf(SyncAbortedError);
  });

  it('abortAll durante a leitura do corpo rejeita com SyncAbortedError', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    const t = mk(() => new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const p = t.pull(creds, { since: 0 });
    await new Promise((r) => setTimeout(r, 10));
    controller.enqueue(new TextEncoder().encode('{'));
    await new Promise((r) => setTimeout(r, 10));
    t.abortAll();
    controller.enqueue(new TextEncoder().encode('}'));
    await expect(p).rejects.toBeInstanceOf(SyncAbortedError);
  });

  it('inatividade: cada pedaço do corpo reinicia o relógio; parar de mandar estoura (transitório)', async () => {
    const body = JSON.stringify(pullBody());
    const slow = (parts: number, gap: number) =>
      new ReadableStream<Uint8Array>({
        async start(c) {
          const size = Math.ceil(body.length / parts);
          for (let i = 0; i < body.length; i += size) {
            await new Promise((r) => setTimeout(r, gap));
            c.enqueue(new TextEncoder().encode(body.slice(i, i + size)));
          }
          c.close();
        },
      });
    const hdr = { status: 200, headers: { 'Content-Type': 'application/json' } };
    // 4 pedaços a cada 40 ms (160 ms no total) com inatividade de 100 ms: passa.
    await expect(mk(() => new Response(slow(4, 40), hdr), { timeoutMs: 100 }).pull(creds, { since: 0 })).resolves.toBeTruthy();
    // pausa de 200 ms entre pedaços com inatividade de 100 ms: estoura, e é transitório (não SyncAbortedError).
    await expect(mk(() => new Response(slow(2, 200), hdr), { timeoutMs: 100 }).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('teto total: servidor que pinga bytes para sempre é cortado (transitório)', async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        for (let i = 0; i < 100; i++) {
          await new Promise((r) => setTimeout(r, 20));
          try {
            c.enqueue(new TextEncoder().encode(' '));
          } catch {
            return;
          }
        }
      },
    });
    const t = mk(() => new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }), { timeoutMs: 100, totalTimeoutMs: 150 });
    const e = await t.pull(creds, { since: 0 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SyncTransientError);
  });

  it('push acima de 2 MiB é recusado antes de enviar, com erro que não é transitório', async () => {
    const fetchImpl = vi.fn();
    const t = createSyncTransport({ origin: ORIGIN, fetchImpl: fetchImpl as unknown as FetchFn });
    const e = await t.push(creds, [{ rid: RID, baseRev: 0, blob: 'A'.repeat(2 * 1024 * 1024 + 1) }]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SyncPayloadTooLargeError);
    expect(e).not.toBeInstanceOf(SyncTransientError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('pull: since acima de 15 dígitos é recusado', async () => {
    const t = mk(() => json(pullBody()));
    await expect(t.pull(creds, { since: 1_000_000_000_000_000 })).rejects.toThrow();
  });

  it('abortSyncRequests sem transporte (build sem a variável) não faz nada', () => {
    expect(() => abortSyncRequests()).not.toThrow();
    expect(getSyncTransport()).toBeNull(); // build de teste sem VITE_SYNC_ORIGIN
  });

  it('resposta acima do máximo é rejeitada (Content-Length e corpo sem tamanho)', async () => {
    const big = JSON.stringify(pullBody());
    const t1 = mk(() => new Response(big, { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': String(big.length) } }), { maxResponseBytes: 50 });
    await expect(t1.pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const t2 = mk(() => new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }), { maxResponseBytes: 50 });
    await expect(t2.pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('redirecionamento (fetch com redirect:error lança) e rede fora viram transitórios', async () => {
    const t = createSyncTransport({ origin: ORIGIN, fetchImpl: (() => Promise.reject(new TypeError('fetch failed'))) as unknown as FetchFn });
    await expect(t.pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });
});

describe('transporte: formato da resposta antes de decifrar', () => {
  const cases: [string, unknown][] = [
    ['campo extra', { ...pullBody(), extra: 1 }],
    ['sem epoch', (() => { const b: Record<string, unknown> = pullBody(); delete b.epoch; return b; })()],
    ['epoch não UUID', pullBody({ epoch: 'x' })],
    ['changes não é lista', pullBody({ changes: {} })],
    ['rid inválido', pullBody({ changes: [{ rid: 'ZZ', rev: 5, blob: LIVE, deleted: false }] })],
    ['blob não é base64', pullBody({ changes: [{ rid: RID, rev: 5, blob: 'não é base64!', deleted: false }] })],
    ['blob vivo pequeno demais', pullBody({ changes: [{ rid: RID, rev: 5, blob: b64(100), deleted: false }] })],
    ['tombstone com tamanho vivo', pullBody({ changes: [{ rid: RID, rev: 5, blob: LIVE, deleted: true }] })],
    ['vivo com tamanho de tombstone', pullBody({ changes: [{ rid: RID, rev: 5, blob: TOMB, deleted: false }] })],
    ['rev não cresce', pullBody({ changes: [{ rid: RID, rev: 0, blob: LIVE, deleted: false }], next: 0 })],
    ['next acima do head', pullBody({ next: 99 })],
    ['next antes da última rev', pullBody({ next: 4 })],
    ['blob vivo com tamanho fora das faixas', pullBody({ changes: [{ rid: RID, rev: 5, blob: b64(600), deleted: false }] })],
    ['hasMore sem avançar o cursor', pullBody({ changes: [], next: 0, hasMore: true, head: 5 })],
    ['hasMore não booleano', pullBody({ hasMore: 'sim' })],
    ['head negativo', pullBody({ head: -1 })],
    ['array no topo', []],
    ['texto', 'oi'],
    ['null', null],
  ];
  it.each(cases)('pull: %s vira falha transitória', async (_n, body) => {
    const t = mk(() => json(body));
    await expect(t.pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('pull: next pode passar da última rev entregue (até o head); página vazia com next >= since', async () => {
    const t1 = mk(() => json(pullBody({ next: 5, head: 8, hasMore: true })));
    expect((await t1.pull(creds, { since: 2 })).next).toBe(5);
    const t2 = mk(() => json(pullBody({ changes: [], next: 3, head: 5 })));
    expect((await t2.pull(creds, { since: 3 })).changes).toEqual([]);
    const t3 = mk(() => json(pullBody({ changes: [], next: 2, head: 5 })));
    await expect(t3.pull(creds, { since: 3 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('pull: tombstone de 284 B é aceito', async () => {
    const t = mk(() => json(pullBody({ changes: [{ rid: RID, rev: 5, blob: TOMB, deleted: true }] })));
    expect((await t.pull(creds, { since: 0 })).changes[0]!.deleted).toBe(true);
  });

  it('pull: JSON inválido, Content-Type errado e 200 vazio são transitórios', async () => {
    await expect(mk(() => new Response('{', { status: 200, headers: { 'Content-Type': 'application/json' } })).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
    await expect(mk(() => new Response(JSON.stringify(pullBody()), { status: 200, headers: { 'Content-Type': 'text/html' } })).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
    await expect(mk(() => new Response('', { status: 204 })).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('pull: X-Jseq inválido ou divergente, e cabeçalhos X-Epoch/X-Head divergentes', async () => {
    await expect(mk(() => json(pullBody(), 200, { 'X-Jseq': 'abc' })).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
    await expect(mk(() => json(pullBody(), 200, { 'X-Jseq': '10' })).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
    await expect(mk(() => json(pullBody(), 200, { 'X-Head': '6' })).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('push: quantidade de resultados diferente da enviada, status desconhecido, conflito malformado', async () => {
    const ok = { rid: RID, status: 'ok', rev: 1 };
    const bad: unknown[] = [
      { results: [], epoch: EPOCH, head: 1 },
      { results: [ok, ok], epoch: EPOCH, head: 1 },
      { results: [{ rid: RID, status: 'talvez' }], epoch: EPOCH, head: 1 },
      { results: [{ rid: RID, status: 'ok', rev: 0 }], epoch: EPOCH, head: 1 },
      { results: [{ rid: 'cd'.repeat(16), status: 'ok', rev: 1 }], epoch: EPOCH, head: 1 }, // rid diferente do enviado
      { results: [{ rid: null, status: 'ok', rev: 1 }], epoch: EPOCH, head: 1 },
      { results: [{ rid: RID, status: 'conflict', current: { rev: 0, blob: LIVE, deleted: false } }], epoch: EPOCH, head: 1 },
      { results: [{ rid: RID, status: 'conflict', current: { rev: 2, blob: 'x', deleted: false } }], epoch: EPOCH, head: 1 },
      { results: [{ rid: RID, status: 'rejected', reason: 'Qualquer Coisa!' }], epoch: EPOCH, head: 1 },
    ];
    for (const b of bad) {
      await expect(mk(() => json(b)).push(creds, [{ rid: RID, baseRev: 0, blob: LIVE }])).rejects.toBeInstanceOf(SyncTransientError);
    }
  });

  it('push: aceita ok, rejected, conflito com blob, com null e truncado', async () => {
    const results = [
      { rid: RID, status: 'ok', rev: 1 },
      { rid: RID, status: 'rejected', reason: 'invalid' },
      { rid: RID, status: 'conflict', current: { rev: 3, blob: LIVE, deleted: false } },
      { rid: RID, status: 'conflict', current: null },
      { rid: RID, status: 'conflict', current: { rev: 3, deleted: true }, truncated: true },
    ];
    const t = mk(() => json({ results, epoch: EPOCH, head: 3, jseq: 4 }));
    const r = await t.push(creds, results.map(() => ({ rid: RID, baseRev: 0, blob: LIVE })));
    expect(r.results).toEqual(results);
    expect(r.jseq).toBe(4);
  });

  it('pull e push sem jseq (corpo e cabeçalho) são falha transitória', async () => {
    const { jseq: _j, ...semJseq } = pullBody();
    void _j;
    await expect(mk(() => json(semJseq)).pull(creds, { since: 0 })).rejects.toBeInstanceOf(SyncTransientError);
    await expect(mk(() => json({ results: [{ rid: RID, status: 'ok', rev: 1 }], epoch: EPOCH, head: 1 })).push(creds, [{ rid: RID, baseRev: 0, blob: LIVE }])).rejects.toBeInstanceOf(SyncTransientError);
    // só o cabeçalho X-Jseq também vale
    expect((await mk(() => json(semJseq, 200, { 'X-Jseq': '3' })).pull(creds, { since: 0 })).jseq).toBe(3);
  });

  it('servidor atrás do cursor: o corpo real (página vazia, next = since, head < since) é aceito', async () => {
    // Exatamente o que server/src/sync.ts devolve: `next: lastRev` (= since sem mudanças), `head` menor que o cursor.
    const t = mk(() => json({ changes: [], next: 7, hasMore: false, epoch: EPOCH, head: 2, jseq: 5 }));
    const r = await t.pull(creds, { since: 7 });
    expect(r.changes).toEqual([]);
    expect(r.head).toBe(2);
    // com mudanças, ou com hasMore, ou com next diferente de since, continua inválido
    for (const body of [pullBody({ next: 7, head: 2, hasMore: true }), pullBody({ changes: [], next: 6, head: 2 }), pullBody({ changes: [], next: 7, head: 7 })]) {
      if (body.head === 7) continue; // head == since é um servidor em dia
      await expect(mk(() => json(body)).pull(creds, { since: 7 })).rejects.toBeInstanceOf(SyncTransientError);
    }
  });
});

describe('transporte: classificação de erros', () => {
  const call = (res: () => Response) => mk(res).pull(creds, { since: 0 }).catch((e: unknown) => e);

  it('401 unauthorized com JSON válido é erro de autenticação', async () => {
    const e = await call(() => json({ error: 'unauthorized' }, 401));
    expect(e).toBeInstanceOf(SyncAuthError);
    expect((e as SyncAuthError).code).toBe('unauthorized');
    expect((e as SyncAuthError).status).toBe(401);
  });

  it('403 revoked traz reason e on; pending também suspende', async () => {
    const e = await call(() => json({ error: 'revoked', reason: 'key-rotated', on: '2026-03-12' }, 403));
    expect(e).toBeInstanceOf(SyncAuthError);
    expect([(e as SyncAuthError).code, (e as SyncAuthError).reason, (e as SyncAuthError).on]).toEqual(['revoked', 'key-rotated', '2026-03-12']);
    expect(await call(() => json({ error: 'pending' }, 403))).toBeInstanceOf(SyncAuthError);
  });

  it('403 revoked com data fora de AAAA-MM-DD é transitório', async () => {
    expect(await call(() => json({ error: 'revoked', reason: 'left', on: '12/03/2026' }, 403))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => json({ error: 'revoked', reason: 'left', on: '2026-03-12T00:00:00Z' }, 403))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => json({ error: 'revoked', reason: 'left', on: null }, 403))).toBeInstanceOf(SyncAuthError);
  });

  it('403 revoked sem reason válido é transitório', async () => {
    expect(await call(() => json({ error: 'revoked' }, 403))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => json({ error: 'revoked', reason: 'Qualquer Coisa' }, 403))).toBeInstanceOf(SyncTransientError);
  });

  it('401/403 com HTML, texto, JSON inválido, error desconhecido ou ausente: falha transitória', async () => {
    for (const status of [401, 403]) {
      expect(await call(() => new Response('<html>Login</html>', { status, headers: { 'Content-Type': 'text/html' } }))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => new Response('{"error":"unauthorized"}', { status, headers: { 'Content-Type': 'text/html' } }))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => new Response('{', { status, headers: { 'Content-Type': 'application/json' } }))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => json({ error: 'banido' }, status))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => json({ erro: 'unauthorized' }, status))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => json({ error: 42 }, status))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => json(['unauthorized'], status))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => new Response('', { status }))).toBeInstanceOf(SyncTransientError);
    }
  });

  it('código conhecido no status errado (403 unauthorized, 401 revoked) é transitório', async () => {
    expect(await call(() => json({ error: 'unauthorized' }, 403))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => json({ error: 'revoked', reason: 'left' }, 401))).toBeInstanceOf(SyncTransientError);
  });

  it('403 recovery_auth_required é erro de API, não suspende', async () => {
    const e = await call(() => json({ error: 'recovery_auth_required' }, 403));
    expect(e).toBeInstanceOf(SyncApiError);
    expect(e).not.toBeInstanceOf(SyncAuthError);
  });

  it('410 resync_required carrega epoch e head; sem eles é transitório', async () => {
    const e = await call(() => json({ error: 'resync_required', epoch: EPOCH, head: 12 }, 410));
    expect(e).toBeInstanceOf(SyncResyncRequiredError);
    expect([(e as SyncResyncRequiredError).epoch, (e as SyncResyncRequiredError).head]).toEqual([EPOCH, 12]);
    expect(await call(() => json({ error: 'resync_required' }, 410))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => new Response('gone', { status: 410 }))).toBeInstanceOf(SyncTransientError);
  });

  it('409 key_mismatch carrega epoch e head; outros 409 são erro de API', async () => {
    const e = await call(() => json({ error: 'key_mismatch', epoch: EPOCH, head: 4 }, 409));
    expect(e).toBeInstanceOf(SyncKeyMismatchError);
    expect((e as SyncKeyMismatchError).epoch).toBe(EPOCH);
    expect(await call(() => json({ error: 'key_mismatch' }, 409))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => json({ error: 'rotation_conflict' }, 409))).toBeInstanceOf(SyncApiError);
  });

  it('429 usa Retry-After (limitado); ausente ou inválido usa 60 s', async () => {
    const body = { error: 'rate_limited' };
    expect(((await call(() => json(body, 429, { 'Retry-After': '30' }))) as SyncRateLimitedError).retryAfterSec).toBe(30);
    expect(((await call(() => json(body, 429, { 'Retry-After': '999999' }))) as SyncRateLimitedError).retryAfterSec).toBe(3600);
    expect(((await call(() => json(body, 429, { 'Retry-After': '0' }))) as SyncRateLimitedError).retryAfterSec).toBe(1);
    expect(((await call(() => json(body, 429))) as SyncRateLimitedError).retryAfterSec).toBe(60);
    expect(((await call(() => json(body, 429, { 'Retry-After': 'amanhã' }))) as SyncRateLimitedError).retryAfterSec).toBe(60);
    expect(await call(() => new Response('slow down', { status: 429, headers: { 'Retry-After': '5' } }))).toBeInstanceOf(SyncRateLimitedError);
  });

  it('5xx, com ou sem corpo conhecido, é transitório', async () => {
    for (const status of [500, 502, 503, 504]) {
      expect(await call(() => new Response('<html>', { status }))).toBeInstanceOf(SyncTransientError);
      expect(await call(() => json({ error: 'unavailable' }, status))).toBeInstanceOf(SyncTransientError);
    }
  });

  it('demais 4xx: erro de API só com error conhecido; senão transitório', async () => {
    expect(await call(() => json({ error: 'bad_request' }, 400))).toBeInstanceOf(SyncApiError);
    expect(await call(() => json({ error: 'too_large' }, 413))).toBeInstanceOf(SyncApiError);
    expect(await call(() => json({ error: 'xyz' }, 400))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => new Response('nope', { status: 404 }))).toBeInstanceOf(SyncTransientError);
  });

  it('2xx inesperado (201, 202) e 3xx são transitórios', async () => {
    expect(await call(() => json(pullBody(), 201))).toBeInstanceOf(SyncTransientError);
    expect(await call(() => new Response(null, { status: 304 }))).toBeInstanceOf(SyncTransientError);
  });
});

describe('201 opt-in (criar condomínio e recadastro)', () => {
  const body = { condoId: '123e4567-e89b-42d3-a456-426614174001', deviceId: '123e4567-e89b-42d3-a456-426614174002', epoch: EPOCH };

  it('com accept [201] devolve o corpo; sem accept, 201 continua sendo falha transitória', async () => {
    const t = mk(() => json(body, 201));
    const r = await t.request({ method: 'POST', path: '/v1/condos', body: { x: 1 }, accept: [201] });
    expect(r.status).toBe(201);
    expect(r.body).toEqual(body);
    await expect(t.request({ method: 'POST', path: '/v1/condos', body: { x: 1 } })).rejects.toBeInstanceOf(SyncTransientError);
  });

  it('201 exige corpo JSON; com accept [201], 200 deixa de valer', async () => {
    await expect(mk(() => new Response('', { status: 201 })).request({ method: 'POST', path: '/v1/condos', accept: [201] })).rejects.toBeInstanceOf(SyncTransientError);
    await expect(mk(() => json(body, 200)).request({ method: 'POST', path: '/v1/condos', accept: [201] })).rejects.toBeInstanceOf(SyncTransientError);
  });
});

describe('transporte: 202 do pareamento', () => {
  it('202 só vale onde a rota o aceita; sem isso é falha transitória', async () => {
    const t = mk(() => json({ status: 'waiting' }, 202, { 'X-Epoch': EPOCH }));
    await expect(t.request({ method: 'GET', path: '/v1/pairings/x/result', token: TOKEN })).rejects.toBeInstanceOf(SyncTransientError);
    const r = await t.request({ method: 'GET', path: '/v1/pairings/x/result', token: TOKEN, accept: [200, 202] });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ status: 'waiting' });
  });

  it('201 de criar pareamento e 204 do confirm', async () => {
    const t = mk((url) => (url.endsWith('/confirm') ? new Response(null, { status: 204 }) : json({ expiresAt: '2030-01-01T00:00:00.000Z' }, 201)));
    expect((await t.request({ method: 'POST', path: '/v1/pairings', body: {}, token: TOKEN, accept: [201] })).status).toBe(201);
    expect((await t.request({ method: 'POST', path: '/v1/pairings/x/confirm', body: {}, token: TOKEN, accept: [204] })).status).toBe(204);
  });
});

describe('transporte: pedido destacado (detached)', () => {
  it('sobrevive ao abortAll e usa keepalive; sem isso o abortAll recusa', async () => {
    let init0: RequestInit | undefined;
    const t = mk((_u, init) => {
      init0 = init;
      return new Response(null, { status: 204 });
    });
    const p = t.request({ method: 'POST', path: '/v1/pairings/x/reject', token: TOKEN, accept: [204], detached: true });
    t.abortAll(); // o bloqueio acontece logo depois de disparar
    expect((await p).status).toBe(204);
    expect((init0 as { keepalive?: boolean }).keepalive).toBe(true);
    const normal = mk(() => new Response(null, { status: 204 }));
    const q = normal.request({ method: 'POST', path: '/v1/pairings/x/reject', token: TOKEN, accept: [204] });
    normal.abortAll();
    await expect(q).rejects.toBeInstanceOf(SyncAbortedError);
  });
});
