/**
 * S1: um service worker ANTIGO (das versões com cofre) pode estar controlando a página e gravaria respostas de /api/ no
 * Cache Storage (o `Clear-Site-Data: "cache"` não limpa o Cache Storage). Antes da primeira chamada à API, confere se quem
 * controla é o SW atual (só ele responde ao ping, e diz o nome do seu cache); se não for, instala o atual e espera ele
 * assumir. Se não assumir a tempo, desregistra tudo e recarrega a página sem SW (com `?semsw=1`: se ainda assim o antigo
 * controlar, o app para e pede para fechar e abrir de novo, sem tocar na API e sem laço de recarga).
 */
export const SW_PING = 'portaria-sw?';
export const PING_TIMEOUT_MS = 3_000;
export const TAKEOVER_TIMEOUT_MS = 10_000;
export const RELOAD_MARK = 'semsw=1';

export type SwGuard = { status: 'ok'; cache: string | null } | { status: 'reload' } | { status: 'stuck' };

function ping(sw: ServiceWorker | null): Promise<string | null> {
  if (!sw) return Promise.resolve(null);
  return new Promise((done) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => done(null), PING_TIMEOUT_MS);
    channel.port1.onmessage = (e: MessageEvent) => {
      clearTimeout(timer);
      const cache = (e.data as { cache?: unknown } | null)?.cache;
      done(typeof cache === 'string' ? cache : null);
    };
    try {
      sw.postMessage(SW_PING, [channel.port2]);
    } catch {
      clearTimeout(timer);
      done(null);
    }
  });
}

async function giveUp(container: ServiceWorkerContainer): Promise<SwGuard> {
  try {
    for (const r of await container.getRegistrations()) await r.unregister();
  } catch {
    // segue para a recarga mesmo assim
  }
  location.replace(`./?${RELOAD_MARK}`);
  return { status: 'reload' };
}

/** Tudo certo: tira a marca da URL (sem recarregar). */
function ok(cache: string | null): SwGuard {
  if (location.search.includes(RELOAD_MARK)) {
    try {
      history.replaceState(null, '', location.pathname);
    } catch {
      // sem history
    }
  }
  return { status: 'ok', cache };
}

export async function ensureCurrentServiceWorker(): Promise<SwGuard> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return ok(null);
  const container = navigator.serviceWorker;
  const initial = container.controller;
  if (!initial) return ok(null);

  // O listener entra ANTES do ping: uma troca durante a espera não se perde.
  let changed = false;
  const changedPromise = new Promise<boolean>((done) => {
    container.addEventListener(
      'controllerchange',
      () => {
        changed = true;
        done(true);
      },
      { once: true },
    );
  });

  const first = await ping(initial);
  if (first) return ok(first);
  // O controlador mudou durante o ping: pergunta ao novo.
  if (changed || container.controller !== initial) {
    const next = await ping(container.controller);
    if (next) return ok(next);
  }

  // Controlador antigo. Se já voltamos de um fallback e ele continua, não há o que tentar: sem laço, sem API.
  if (location.search.includes(RELOAD_MARK)) return { status: 'stuck' };

  try {
    const reg = await container.register('./sw.js');
    await reg.update().catch(() => {});
  } catch {
    return giveUp(container);
  }
  // Pode já ter assumido enquanto registrava.
  if (changed || container.controller !== initial) {
    const next = await ping(container.controller);
    if (next) return ok(next);
    return giveUp(container);
  }
  // O prazo de 10 s conta daqui, de quando de fato se espera.
  const took = await Promise.race([changedPromise, new Promise<boolean>((done) => setTimeout(() => done(false), TAKEOVER_TIMEOUT_MS))]);
  if (!took) return giveUp(container);
  const cache = await ping(container.controller);
  return cache ? ok(cache) : giveUp(container);
}
