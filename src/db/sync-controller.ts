import { browserCoordinator } from './coordination';
import type { Session } from './session';
import { createSyncEngine, type SyncEngine } from './sync-engine';
import { startSyncScheduler } from './sync-schedule';
import { activateSync, leaveSync, leaveSyncLocalOnly, reenrollSync, type RenewalResult, type SetupDeps } from './sync-setup';
import { buildSyncOrigin, getSyncTransport } from './sync-transport';
import type { ActivationReport } from './sync-local';

/**
 * Cola do app: motor + ações de ligar/sair/recadastrar para uma sessão. Só existe em build com `VITE_SYNC_ORIGIN`;
 * sem a variável não há transporte e nenhuma requisição é possível.
 */
export interface SyncController {
  engine: SyncEngine;
  /** Liga o agendador (devolve o "parar"). */
  start(): () => void;
  activate(code: string, pin: string): Promise<ActivationReport>;
  reenroll(code: string): Promise<void>;
  leave(pin: string): Promise<{ renewal: RenewalResult }>;
  /** Sair sem avisar o servidor (fora do ar). */
  leaveLocalOnly(pin: string): Promise<{ renewal: RenewalResult }>;
}

export function createSyncController(session: Session): SyncController | null {
  const origin = buildSyncOrigin();
  const transport = getSyncTransport();
  if (!origin || !transport) return null;
  const announce = (): void => browserCoordinator().announce('data-changed');
  const engine = createSyncEngine(session, { transport, origin, announce });
  const deps: SetupDeps = { transport, origin };
  return {
    engine,
    start() {
      // Só o agendador para; o motor segue vivo para um novo `start()` (e acaba junto com a sessão).
      return startSyncScheduler(session, engine);
    },
    async activate(code, pin) {
      const r = await activateSync(session, deps, { code, pin });
      announce();
      void engine.syncNow({ manual: true });
      return r;
    },
    async reenroll(code) {
      await reenrollSync(session, deps, { code });
      announce();
      void engine.syncNow({ manual: true });
    },
    async leaveLocalOnly(pin) {
      const r = await leaveSyncLocalOnly(session, { pin });
      announce();
      await engine.refreshStatus().catch(() => undefined);
      return r;
    },
    async leave(pin) {
      const r = await leaveSync(session, deps, { pin });
      announce();
      await engine.refreshStatus().catch(() => undefined);
      return r;
    },
  };
}
