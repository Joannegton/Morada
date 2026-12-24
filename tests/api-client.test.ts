import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, messageFor, NO_CONNECTION, request, setSessionHandlers, TIMEOUT_MS, waitText } from '../src/api/client';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

let calls: { url: string; init: RequestInit }[] = [];
function fakeFetch(impl: (url: string, init: RequestInit) => Promise<Response>) {
  calls = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return impl(url, init);
  });
}

beforeEach(() => setSessionHandlers({}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('messageFor', () => {
  it('429 e 503 com e sem Retry-After', () => {
    expect(messageFor(429, 'muitas_tentativas', null, 90)).toBe('Muitas tentativas. Aguarde 2 min.');
    expect(messageFor(429, 'muitas_tentativas', null, 20)).toBe('Muitas tentativas. Aguarde 20 s.');
    expect(messageFor(429, 'x', null, null)).toBe('Muitas tentativas. Aguarde um pouco.');
    expect(messageFor(503, 'servidor_ocupado', null, 3)).toBe('Servidor ocupado. Tente de novo em 3 s.');
    expect(messageFor(503, 'servidor_ocupado', null, null)).toBe('Servidor ocupado. Tente de novo.');
  });
  it('422 usa a mensagem do domínio; 5xx é genérico; código conhecido usa a tabela; desconhecido cai no padrão', () => {
    expect(messageFor(422, 'informe_apto', 'Informe o apartamento.', null)).toBe('Informe o apartamento.');
    expect(messageFor(500, 'internal', 'detalhe', null)).toBe('Algo deu errado no servidor. Tente de novo.');
    expect(messageFor(401, 'credenciais_invalidas', null, null)).toBe('Usuário ou senha incorretos.');
    expect(messageFor(409, 'ja_baixada', null, null)).toBe('Essa encomenda já foi baixada.');
    expect(messageFor(418, 'qualquer', null, null)).toBe('Algo deu errado. Tente novamente.');
    expect(waitText(0.2)).toBe('1 s');
  });
});

describe('request', () => {
  it('401 de pedido em voo durante a troca de senha não derruba a sessão nova; depois da troca, 401 vale', async () => {
    const unauthorized = vi.fn();
    setSessionHandlers({ unauthorized });
    let release!: (r: Response) => void;
    const slowActivity = new Promise<Response>((r) => (release = r));
    fakeFetch(async (url) => (url.endsWith('/auth/activity') ? slowActivity : json(200, { ok: true })));
    const act = request('POST', '/auth/activity').catch((e: unknown) => e);
    await request('POST', '/auth/password', { body: { current: 'a', next: 'b' } });
    release(json(401, { error: 'nao_autenticado' }));
    expect(await act).toBeInstanceOf(ApiError);
    expect(unauthorized).not.toHaveBeenCalled();
    fakeFetch(async () => json(401, { error: 'nao_autenticado' }));
    await request('GET', '/packages/pending').catch(() => {});
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it('200: JSON, mesma origem, credenciais e sem cache; corpo e ETag', async () => {
    fakeFetch(async () => json(200, { items: [] }, { ETag: '"a"' }));
    const r = await request<{ items: unknown[] }>('POST', '/x', { body: { a: 1 } });
    expect(r).toEqual({ status: 200, data: { items: [] }, etag: '"a"' });
    const c = calls[0]!;
    expect(c.url).toBe('/api/v1/x');
    expect(c.init.credentials).toBe('same-origin');
    expect(c.init.cache).toBe('no-store');
    expect((c.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(c.init.body).toBe('{"a":1}');
  });

  it('204 e 304 voltam sem dados; If-None-Match vai quando há etag', async () => {
    fakeFetch(async () => new Response(null, { status: 304 }));
    const r = await request('GET', '/packages/pending', { etag: '"a"' });
    expect(r.status).toBe(304);
    expect(r.data).toBeNull();
    expect((calls[0]!.init.headers as Record<string, string>)['If-None-Match']).toBe('"a"');
    fakeFetch(async () => new Response(null, { status: 204 }));
    expect((await request('POST', '/auth/activity')).data).toBeNull();
  });

  it('erro de rede vira "Sem conexão. Nada foi salvo."', async () => {
    fakeFetch(() => Promise.reject(new TypeError('failed')));
    await expect(request('GET', '/x')).rejects.toMatchObject({ code: 'sem_conexao', message: NO_CONNECTION });
  });

  it('timeout de 15 s aborta o pedido', async () => {
    vi.useFakeTimers();
    fakeFetch(
      (_u, init) =>
        new Promise((_ok, bad) => {
          init.signal!.addEventListener('abort', () => bad(new DOMException('abort', 'AbortError')));
        }),
    );
    const p = request('GET', '/x');
    const expectation = expect(p).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 1);
    await expectation;
  });

  it('401 nao_autenticado avisa o ponto único; 401 de credenciais não', async () => {
    const unauthorized = vi.fn();
    setSessionHandlers({ unauthorized });
    fakeFetch(async () => json(401, { error: 'credenciais_invalidas' }));
    await expect(request('POST', '/auth/login', { body: {} })).rejects.toBeInstanceOf(ApiError);
    expect(unauthorized).not.toHaveBeenCalled();
    fakeFetch(async () => json(401, { error: 'nao_autenticado' }));
    await expect(request('GET', '/packages/pending')).rejects.toMatchObject({ status: 401 });
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it('403 troque_a_senha avisa o ponto único; outro 403 não', async () => {
    const mustChange = vi.fn();
    setSessionHandlers({ mustChangePassword: mustChange });
    fakeFetch(async () => json(403, { error: 'sem_permissao' }));
    await expect(request('GET', '/x')).rejects.toMatchObject({ message: 'Sem permissão.' });
    expect(mustChange).not.toHaveBeenCalled();
    fakeFetch(async () => json(403, { error: 'troque_a_senha' }));
    await expect(request('GET', '/x')).rejects.toMatchObject({ code: 'troque_a_senha' });
    expect(mustChange).toHaveBeenCalledTimes(1);
  });

  it('403 troque_a_senha de pedido que saiu antes da troca de senha não volta para "Crie sua senha"', async () => {
    const mustChange = vi.fn();
    setSessionHandlers({ mustChangePassword: mustChange });
    let release: (r: Response) => void = () => {};
    fakeFetch(async (path) =>
      path.includes('/packages/pending') ? new Promise<Response>((r) => { release = r; }) : new Response(null, { status: 204 }),
    );
    const stale = request('GET', '/packages/pending');
    await request('POST', '/auth/password', { body: {} });
    release(json(403, { error: 'troque_a_senha' }));
    await expect(stale).rejects.toMatchObject({ code: 'troque_a_senha' });
    expect(mustChange).not.toHaveBeenCalled();
  });

  it('429 traz o Retry-After; corpo que não é JSON não derruba', async () => {
    fakeFetch(async () => json(429, { error: 'muitas_tentativas' }, { 'Retry-After': '45' }));
    await expect(request('POST', '/auth/login', { body: {} })).rejects.toMatchObject({ status: 429, retryAfter: 45, message: 'Muitas tentativas. Aguarde 45 s.' });
    fakeFetch(async () => new Response('<html>', { status: 502 }));
    await expect(request('GET', '/x')).rejects.toMatchObject({ status: 502, code: 'erro_servidor' });
  });

  it('keepalive só quando pedido', async () => {
    fakeFetch(async () => new Response(null, { status: 204 }));
    await request('POST', '/auth/logout', { keepalive: true });
    expect(calls[0]!.init.keepalive).toBe(true);
    await request('POST', '/auth/logout');
    expect(calls[1]!.init.keepalive).toBeUndefined();
  });
});
