import type { SyncEngine } from './sync-engine';
import type { Session } from './session';

/**
 * Quando sincronizar: ao abrir a sessão, ao voltar a conexão, 2 s depois de uma gravação local e a cada 60 s com a
 * tela visível. O motor decide se pode (recuo, suspensão, trava entre abas); aqui só se dispara. Devolve o "parar".
 */

export const WRITE_DELAY_MS = 2_000;
export const POLL_MS = 60_000;

export function startSyncScheduler(session: Session, engine: SyncEngine): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const fire = (): void => {
    if (stopped) return;
    // Outra aba está sincronizando: tenta de novo em instantes, para não esperar o próximo minuto.
    void engine.syncNow().then((r) => {
      if (r === 'busy') later(WRITE_DELAY_MS);
    });
  };
  const later = (ms: number): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, ms);
  };
  // O motor também emite `subscribe` da sessão ao aplicar; ignora o que ele mesmo causou.
  const unsubscribe = session.subscribe(() => {
    if (engine.status().state !== 'syncing') later(WRITE_DELAY_MS);
  });
  const onOnline = (): void => fire();
  globalThis.addEventListener?.('online', onOnline);
  const poll = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') fire();
  }, POLL_MS);
  fire();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    clearInterval(poll);
    unsubscribe();
    globalThis.removeEventListener?.('online', onOnline);
  };
}
