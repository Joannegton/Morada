import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

const SRC = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8').replaceAll('__BUILD_VERSION__', 'v2');
const BASE = 'https://app.test/portaria/';

interface FakeResponse {
  ok: boolean;
  status: number;
  type: string;
  body: string;
  clone(): FakeResponse;
}
const resp = (status: number, body: string, type = 'basic'): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  type,
  body,
  clone() {
    return this;
  },
});

type Handler = (event: unknown) => void;

function criaSw(opts: { fetchImpl: (url: string) => Promise<FakeResponse>; caches?: Record<string, Record<string, FakeResponse>> }) {
  const handlers: Record<string, Handler | undefined> = {};
  const store = new Map<string, Map<string, FakeResponse>>();
  for (const [n, entries] of Object.entries(opts.caches ?? {})) store.set(n, new Map(Object.entries(entries)));
  const abs = (k: string) => new URL(k, BASE + 'sw.js').href;
  const cachesFake = {
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const c = store.get(name)!;
      return {
        put: async (k: string | { url: string }, r: FakeResponse) => void c.set(abs(typeof k === 'string' ? k : k.url), r),
        addAll: async () => {},
      };
    },
    match: async (k: string | { url: string }) => {
      const key = abs(typeof k === 'string' ? k : k.url);
      for (const c of store.values()) if (c.has(key)) return c.get(key);
      return undefined;
    },
    keys: async () => [...store.keys()],
    delete: async (n: string) => store.delete(n),
  };
  const self = {
    addEventListener: (t: string, h: Handler) => void (handlers[t] = h),
    location: { origin: 'https://app.test' },
    registration: { scope: BASE },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  runInNewContext(SRC, { self, caches: cachesFake, fetch: opts.fetchImpl, URL, Request: class {} });

  async function navega(url: string, method = 'GET') {
    let resposta: Promise<FakeResponse | undefined> | undefined;
    const pendentes: Promise<unknown>[] = [];
    handlers.fetch?.({
      request: { method, url, mode: 'navigate' },
      respondWith: (p: Promise<FakeResponse | undefined>) => void (resposta = p),
      waitUntil: (p: Promise<unknown>) => void pendentes.push(p),
    });
    const r = await resposta;
    await Promise.all(pendentes);
    return r;
  }
  /** Pedido genérico: devolve se o SW tomou a resposta (respondWith) ou deixou passar direto para a rede. */
  function interceptou(url: string, opts: { mode?: string; authorization?: boolean } = {}): boolean {
    let tomou = false;
    handlers.fetch?.({
      request: { method: 'GET', url, mode: opts.mode ?? 'cors', headers: { has: (n: string) => Boolean(opts.authorization) && n.toLowerCase() === 'authorization' } },
      respondWith: () => void (tomou = true),
      waitUntil: () => {},
    });
    return tomou;
  }
  async function ativa() {
    const p: Promise<unknown>[] = [];
    handlers.activate?.({ waitUntil: (x: Promise<unknown>) => void p.push(x) });
    await Promise.all(p);
  }
  return { navega, ativa, interceptou, store, cachedIndex: () => store.get('portaria-shell-v2')?.get(abs('./index.html')) };
}

const BOM = resp(200, 'shell-bom');

describe('service worker: navegação', () => {
  let ok: ReturnType<typeof criaSw>;
  beforeEach(() => {
    ok = criaSw({ fetchImpl: async () => resp(200, 'novo'), caches: { 'portaria-shell-v2': { [BASE + 'index.html']: BOM } } });
  });

  it('200 do app atualiza o shell', async () => {
    const r = await ok.navega(BASE);
    expect(r?.body).toBe('novo');
    expect(ok.cachedIndex()?.body).toBe('novo');
  });

  it('500 serve o shell em cache e não o substitui', async () => {
    const sw = criaSw({ fetchImpl: async () => resp(500, 'erro'), caches: { 'portaria-shell-v2': { [BASE + 'index.html']: BOM } } });
    const r = await sw.navega(BASE);
    expect(r?.body).toBe('shell-bom');
    expect(sw.cachedIndex()?.body).toBe('shell-bom');
  });

  it('404 chega ao usuário e o cache não muda', async () => {
    const sw = criaSw({ fetchImpl: async () => resp(404, 'nada'), caches: { 'portaria-shell-v2': { [BASE + 'index.html']: BOM } } });
    const r = await sw.navega(BASE + 'index.html');
    expect(r?.status).toBe(404);
    expect(sw.cachedIndex()?.body).toBe('shell-bom');
  });

  it('redirecionamento (opaqueredirect) passa como veio, sem gravar', async () => {
    const sw = criaSw({
      fetchImpl: async () => resp(0, '', 'opaqueredirect'),
      caches: { 'portaria-shell-v2': { [BASE + 'index.html']: BOM } },
    });
    const r = await sw.navega(BASE);
    expect(r?.type).toBe('opaqueredirect');
    expect(sw.cachedIndex()?.body).toBe('shell-bom');
  });

  it('outra página (fora da lista) não é interceptada nem vira o shell', async () => {
    const r = await ok.navega(BASE + 'outra.html');
    expect(r).toBeUndefined();
    expect(ok.cachedIndex()?.body).toBe('shell-bom');
  });

  it('rede fora: serve o shell em cache', async () => {
    const sw = criaSw({
      fetchImpl: () => Promise.reject(new TypeError('offline')),
      caches: { 'portaria-shell-v2': { [BASE + 'index.html']: BOM } },
    });
    expect((await sw.navega(BASE))?.body).toBe('shell-bom');
  });
});

describe('service worker: activate (S1)', () => {
  it('apaga TODOS os outros caches portaria-shell-, inclusive o imediatamente anterior, e deixa os alheios', async () => {
    const sw = criaSw({
      fetchImpl: async () => resp(200, ''),
      caches: { 'portaria-shell-v0': {}, 'portaria-shell-v1': {}, 'portaria-shell-v2': {}, outro: {} },
    });
    await sw.ativa();
    expect([...sw.store.keys()]).toEqual(['portaria-shell-v2', 'outro']);
  });
});

describe('service worker: a lista do que pode (S1)', () => {
  const sw = () => criaSw({ fetchImpl: async () => resp(200, 'x') });

  it('intercepta só o shell: assets, manifesto, ícone e a página do app', () => {
    const s = sw();
    expect(s.interceptou('https://app.test/portaria/assets/index-abc.js')).toBe(true);
    expect(s.interceptou('https://app.test/portaria/manifest.webmanifest')).toBe(true);
    expect(s.interceptou('https://app.test/portaria/icon.svg')).toBe(true);
    expect(s.interceptou('https://app.test/portaria/', { mode: 'navigate' })).toBe(true);
    expect(s.interceptou('https://app.test/portaria/index.html', { mode: 'navigate' })).toBe(true);
  });

  it('nunca intercepta /api/ (nem navegação), em nenhuma raiz', () => {
    const s = sw();
    for (const u of ['https://app.test/api/v1/packages/pending', 'https://app.test/portaria/api/v1/auth/me', 'https://app.test/api/v1/packages/x/signature']) {
      expect(s.interceptou(u)).toBe(false);
      expect(s.interceptou(u, { mode: 'navigate' })).toBe(false);
    }
  });

  it('rota fora da lista, outra origem e fora do escopo passam direto', () => {
    const s = sw();
    expect(s.interceptou('https://app.test/portaria/qualquer')).toBe(false);
    expect(s.interceptou('https://app.test/portaria/sw.js')).toBe(false);
    expect(s.interceptou('https://app.test/assets/x.js')).toBe(false);
    expect(s.interceptou('https://outra.test/portaria/assets/x.js')).toBe(false);
  });

  it('não intercepta pedido com Authorization', () => {
    expect(sw().interceptou('https://app.test/portaria/assets/x.js', { authorization: true })).toBe(false);
  });

  it('/api/ nunca chama cache.put: nenhuma entrada de /api/ nos caches', async () => {
    const s = criaSw({ fetchImpl: async () => resp(200, 'dado pessoal') });
    s.interceptou('https://app.test/api/v1/packages/pending');
    await s.navega('https://app.test/api/v1/auth/me');
    const keys = [...s.store.values()].flatMap((c) => [...c.keys()]);
    expect(keys.filter((k) => k.includes('/api/'))).toEqual([]);
  });
});
