import { browserCoordinator } from './coordination';
import type { Session } from './session';
import { condoShortId } from '../domain/pairing-wire';
import { readSyncConfig } from './sync-store';
import { startPairing, type PairingHost } from './sync-pair-host';
import { createSyncEngine, type SyncEngine } from './sync-engine';
import { startSyncScheduler } from './sync-schedule';
import { activateSync, leaveSync, leaveSyncLocalOnly, reenrollSync, type RenewalResult, type SetupDeps } from './sync-setup';
import { buildSyncOrigin, getSyncTransport } from './sync-transport';
import type { ActivationReport } from './sync-local';
import { approveJoin, readJoinReview, type JoinReviewInfo } from './sync-join-review';
import { flushPendingAudit, listDevices, loadSecurity, removeDevice, type DeviceInfo, type SecurityView } from './sync-devices';
import { prepareRecovery, revokeWithRecoveryCode, type RecoveryDraft } from './sync-recovery';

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
  /** Identificador curto do condomínio (`AB12-CD34`), para comparar entre aparelhos; null sem sincronização. */
  condoLabel(): Promise<string | null>;
  /** Adicionar aparelho: cria o pareamento (confere o PIN) e devolve o QR e os passos seguintes. */
  pair(pin: string): Promise<PairingHost>;
  /** Depois da fase 1 da entrada com dados (ID-038): avisa as outras abas e faz o primeiro sync, que só lê. */
  afterJoin(): void;
  /** Entrada com dados em revisão (fase 2), ou null. */
  joinReview(): Promise<JoinReviewInfo | null>;
  /** "Enviar meus dados": marca o que é daqui para enviar e sincroniza. */
  approveJoin(expected?: JoinReviewInfo['outgoing']): Promise<ActivationReport>;
  /** Segurança (ID-039): código de recuperação novo (gerar ou trocar, com o atual), aparelhos e eventos. */
  prepareRecovery(pin: string, currentCode?: string): Promise<RecoveryDraft>;
  devices(): Promise<{ devices: DeviceInfo[]; hasRecovery: boolean }>;
  removeDevice(pin: string, deviceId: string, label?: string): Promise<void>;
  /** Remove um aparelho com o código de recuperação (limite diário esgotado). */
  revokeWithCode(codeText: string, deviceId: string, label?: string): Promise<void>;
  security(): Promise<SecurityView>;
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
      void flushPendingAudit(session).catch(() => undefined);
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
    pair: (pin) => startPairing(session, deps, { pin }),
    prepareRecovery: (pin, currentCode) => prepareRecovery(session, deps, { pin, ...(currentCode !== undefined && { currentCode }) }),
    devices: () => listDevices(session, deps),
    removeDevice: (pin, deviceId, label) => removeDevice(session, deps, { pin, deviceId, ...(label !== undefined && { label }) }),
    revokeWithCode: (codeText, deviceId, label) => revokeWithRecoveryCode(session, deps, { codeText, deviceId, ...(label !== undefined && { targetLabel: label }) }),
    security: () => loadSecurity(session, deps),
    joinReview: () => readJoinReview(session),
    async approveJoin(expected) {
      const r = await approveJoin(session, new Date(), expected);
      announce();
      void engine.syncNow({ manual: true });
      return r;
    },
    afterJoin() {
      void flushPendingAudit(session).catch(() => undefined);
      announce();
      void engine.syncNow({ manual: true });
    },
    async condoLabel() {
      const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
      return cfg ? condoShortId(cfg.condoId) : null;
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
