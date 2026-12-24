import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureCurrentServiceWorker, PING_TIMEOUT_MS, SW_PING, TAKEOVER_TIMEOUT_MS } from '../src/api/sw-guard';

type FakeSw = { postMessage: (msg: unknown, ports: MessagePort[]) => void };

/** SW falso: responde ao ping pela porta recebida (como o sw.js atual) ou fica mudo (como o antigo). */
function fakeSw(reply: string | null): FakeSw {
  return {
    postMessage: (msg, ports) => {
      if (msg === SW_PING && reply !== null) ports[0]!.postMessage({ cache: reply });
    },
  };
}

function setup(controller: FakeSw | null, search = '') {
  const listeners: (() => void)[] = [];
  const container = {
    controller,
    addEventListener: (_t: string, fn: () => void) => listeners.push(fn),
    register: vi.fn(async () => ({ update: async () => {} })),
    getRegistrations: vi.fn(async () => [{ unregister: vi.fn(async () => true) }]),
  };
  const replace = vi.fn();
  const replaceState = vi.fn();
  vi.stubGlobal('navigator', { serviceWorker: container });
  vi.stubGlobal('location', { replace, search, pathname: '/' });
  vi.stubGlobal('history', { replaceState });
  return {
    container,
    replace,
    replaceState,
    takeOver: (next: FakeSw) => {
      container.controller = next;
      listeners.forEach((f) => f());
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const PING_DONE = PING_TIMEOUT_MS + 100;

describe('SW antigo controlando a página (S1)', () => {
  it('sem controlador: segue', async () => {
    setup(null);
    expect(await ensureCurrentServiceWorker()).toEqual({ status: 'ok', cache: null });
  });

  it('controlador atual responde ao ping com o nome do cache: segue, sem registrar nada', async () => {
    const s = setup(fakeSw('portaria-shell-abc'));
    expect(await ensureCurrentServiceWorker()).toEqual({ status: 'ok', cache: 'portaria-shell-abc' });
    expect(s.container.register).not.toHaveBeenCalled();
  });

  it('controlador antigo (mudo): registra o atual, espera a troca e segue', async () => {
    vi.useFakeTimers();
    const s = setup(fakeSw(null));
    const p = ensureCurrentServiceWorker();
    await vi.advanceTimersByTimeAsync(PING_DONE);
    expect(s.container.register).toHaveBeenCalledWith('./sw.js');
    s.takeOver(fakeSw('portaria-shell-novo'));
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toEqual({ status: 'ok', cache: 'portaria-shell-novo' });
    expect(s.replace).not.toHaveBeenCalled();
  });

  it('corrida: o controlador muda DURANTE o ping ao antigo; pergunta ao novo sem registrar nada', async () => {
    vi.useFakeTimers();
    const s = setup(fakeSw(null));
    const p = ensureCurrentServiceWorker();
    await vi.advanceTimersByTimeAsync(100);
    s.takeOver(fakeSw('portaria-shell-novo')); // antes do ping expirar
    await vi.advanceTimersByTimeAsync(PING_DONE);
    expect(await p).toEqual({ status: 'ok', cache: 'portaria-shell-novo' });
    expect(s.container.register).not.toHaveBeenCalled();
  });

  it('o atual não assume no prazo: desregistra tudo e recarrega com a marca ?semsw=1', async () => {
    vi.useFakeTimers();
    const s = setup(fakeSw(null));
    const p = ensureCurrentServiceWorker();
    await vi.advanceTimersByTimeAsync(PING_DONE + TAKEOVER_TIMEOUT_MS + 10);
    expect(await p).toEqual({ status: 'reload' });
    expect(s.container.getRegistrations).toHaveBeenCalled();
    expect(s.replace).toHaveBeenCalledWith('./?semsw=1');
  });

  it('já voltou do fallback e o antigo continua: para ("stuck"), sem registrar nem recarregar de novo', async () => {
    vi.useFakeTimers();
    const s = setup(fakeSw(null), '?semsw=1');
    const p = ensureCurrentServiceWorker();
    await vi.advanceTimersByTimeAsync(PING_DONE);
    expect(await p).toEqual({ status: 'stuck' });
    expect(s.container.register).not.toHaveBeenCalled();
    expect(s.replace).not.toHaveBeenCalled();
  });

  it('com a marca na URL e tudo certo: a marca sai da URL', async () => {
    const s = setup(fakeSw('portaria-shell-x'), '?semsw=1');
    expect((await ensureCurrentServiceWorker()).status).toBe('ok');
    expect(s.replaceState).toHaveBeenCalledWith(null, '', '/');
  });
});
