import { UserError } from '../errors';

/**
 * Coordenação entre abas/janelas do mesmo app (mesmo banco):
 * - trava de escrita (Web Locks) para as seções críticas não se intercalarem;
 * - aviso (BroadcastChannel) quando o cofre muda de chave ou some, para as outras abas bloquearem.
 * Sem suporte do navegador, cai no comportamento de uma aba só. O aviso nunca carrega dado do app.
 */

/** `data-changed`: o motor de sincronização gravou dados; as outras abas só recarregam (não bloqueiam). */
export type VaultChange = 'pin-changed' | 'restored' | 'wiped' | 'created' | 'data-changed';

const CHANGES: readonly VaultChange[] = ['pin-changed', 'restored', 'wiped', 'created', 'data-changed'];
const LOCK_NAME = 'portaria-write';
const SYNC_LOCK_NAME = 'portaria-sync';
const CHANNEL_NAME = 'portaria';
export const LOCK_TIMEOUT_MS = 15_000;

export interface TabCoordinator {
  /** Roda `fn` com exclusividade entre abas. Não é reentrante: só a camada mais externa deve chamar. */
  withWriteLock<T>(fn: () => Promise<T>): Promise<T>;
  announce(change: VaultChange): void;
  /** Escuta avisos de OUTRAS abas. Devolve a função que cancela. */
  listen(cb: (change: VaultChange) => void): () => void;
}

export interface ClosableCoordinator extends TabCoordinator {
  close(): void;
}

/** Sem trava nem aviso: comportamento de uma aba só (usado quando se quer só a conferência do cabeçalho). */
export const passthroughCoordinator: TabCoordinator = {
  withWriteLock: (fn) => fn(),
  announce: () => undefined,
  listen: () => () => undefined,
};

function parseMessage(data: unknown): { change: VaultChange; sender: string } | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const keys = Object.keys(data);
  if (keys.length !== 4 || !['v', 'type', 'change', 'sender'].every((k) => keys.includes(k))) return null;
  const m = data as Record<string, unknown>;
  if (m.v !== 1 || m.type !== 'vault-changed') return null;
  if (typeof m.sender !== 'string' || m.sender.length === 0 || m.sender.length > 64) return null;
  if (typeof m.change !== 'string' || !CHANGES.includes(m.change as VaultChange)) return null;
  return { change: m.change as VaultChange, sender: m.sender };
}

/**
 * Sinal que aborta após `ms`. AbortSignal.timeout não existe em parte dos navegadores que já têm
 * Web Locks (Chrome 69-102, Safari 15.4-15.8): nesses, usa AbortController + setTimeout.
 */
function timeoutSignal(ms: number): { signal: AbortSignal; dispose: () => void } {
  if (typeof AbortSignal.timeout === 'function') return { signal: AbortSignal.timeout(ms), dispose: () => undefined };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('', 'TimeoutError')), ms);
  return { signal: ctrl.signal, dispose: () => clearTimeout(timer) };
}

/**
 * Trava do motor de sincronização entre abas: só uma aba sincroniza por vez. Sem Web Locks, roda direto (uma aba).
 * Se outra aba já está sincronizando, devolve `null` sem esperar (o ciclo dela cobre o nosso).
 */
export async function withSyncLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return fn();
  return locks.request(SYNC_LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, (lock) => (lock ? fn() : null));
}

export function createCoordinator(options: { lockTimeoutMs?: number } = {}): ClosableCoordinator {
  const timeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  const sender = crypto.randomUUID();
  const listeners = new Set<(change: VaultChange) => void>();
  let channel: BroadcastChannel | null = null;

  const ensureChannel = (): BroadcastChannel | null => {
    if (channel) return channel;
    if (typeof BroadcastChannel === 'undefined') return null;
    channel = new BroadcastChannel(CHANNEL_NAME);
    // unref só existe no Node (nos testes): sem ele, o canal aberto seguraria o processo e o vitest não terminaria.
    // Em navegador a função não existe e a chamada é ignorada.
    (channel as unknown as { unref?: () => void }).unref?.();
    channel.onmessage = (e: MessageEvent) => {
      const msg = parseMessage(e.data);
      if (!msg || msg.sender === sender) return;
      for (const l of [...listeners]) {
        try {
          l(msg.change);
        } catch {
          // um ouvinte quebrado não pode impedir os outros
        }
      }
    };
    return channel;
  };

  return {
    async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
      const locks = globalThis.navigator?.locks;
      if (!locks) return fn();
      let started = false;
      const { signal, dispose } = timeoutSignal(timeoutMs);
      try {
        return await locks.request(LOCK_NAME, { mode: 'exclusive', signal }, () => {
          started = true; // o prazo vale só para a espera; depois de obtida a trava, fn termina
          return fn();
        });
      } catch (e) {
        if (!started && e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
          throw new UserError('Outra janela do app está gravando. Tente de novo.');
        }
        throw e;
      } finally {
        dispose();
      }
    },

    announce(change) {
      try {
        ensureChannel()?.postMessage({ v: 1, type: 'vault-changed', change, sender });
      } catch {
        // aviso é de melhor esforço
      }
    },

    listen(cb) {
      ensureChannel();
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    close() {
      listeners.clear();
      channel?.close();
      channel = null;
    },
  };
}

let shared: ClosableCoordinator | null = null;

/** Coordenador da aba atual (criado no primeiro uso). */
export function browserCoordinator(): TabCoordinator {
  shared ??= createCoordinator();
  return shared;
}
