import { UserError } from '../errors';
import { condoShortId } from '../domain/pairing-wire';
import type { JoinPreviewData } from '../domain/sync-config';
import type { Session } from './session';
import { activateLocal, previewOutgoing, type ActivationReport, type JoinOutgoing } from './sync-local';
import { readSyncConfig } from './sync-store';

/**
 * Entrada com dados, fase 2 (ID-038, docs/arquitetura-sync.md 10.7). Na fase 1 o motor só baixa uma PRÉVIA em memória
 * (nada do condomínio entra no cofre). Aqui o porteiro vê o que identifica o condomínio e o que sairia deste aparelho,
 * e escolhe: enviar (`approveJoin`) ou não enviar e sair (o fluxo de Sair do `SyncController`).
 */

export interface JoinReviewInfo {
  /** A prévia do condomínio já foi baixada? Antes disso não há o que conferir nem como aprovar. */
  ready: boolean;
  /** A prévia não coube nos tetos: não dá para conferir tudo; não se aprova. */
  incomplete: boolean;
  condoLabel: string;
  condo: Pick<JoinPreviewData, 'packages' | 'units'>;
  /** Calculado na hora (inclui o que foi gravado aqui durante a revisão). */
  outgoing: JoinOutgoing;
  /** Prazo de retenção (dias) deste aparelho e o do condomínio, que passa a valer. */
  retention: { before: number; now: number };
}

/** `null`: este aparelho não está numa entrada em revisão. */
export function readJoinReview(session: Session): Promise<JoinReviewInfo | null> {
  return session.runSync(async (h) => {
    const cfg = await readSyncConfig(h.db, h.dataKey);
    if (!cfg?.joinReview) return null;
    const p = cfg.joinReview.preview;
    return {
      ready: p !== undefined,
      incomplete: p?.incomplete === true,
      condoLabel: condoShortId(cfg.condoId),
      condo: { packages: p?.packages ?? 0, units: p?.units ?? [] },
      outgoing: await previewOutgoing(h),
      retention: { before: cfg.joinReview.retentionDays, now: p?.retentionDays ?? cfg.joinReview.retentionDays },
    };
  });
}

const same = (a: JoinOutgoing, b: JoinOutgoing): boolean => a.packages === b.packages && a.signatures === b.signatures && a.phones === b.phones;

/**
 * "Enviar meus dados": recalcula o que sairia e, se for diferente do que o porteiro viu (`expected`), recusa para ele
 * conferir de novo. Senão marca tudo daqui como `dirty`, pede o pull completo desde 0 (resync: é ele que aplica o que é
 * do condomínio, com merge, antes de enviar) e tira a revisão da configuração, numa transação. Se falhar, nada mudou.
 */
export function approveJoin(session: Session, now: Date = new Date(), expected?: JoinOutgoing): Promise<ActivationReport> {
  return session.runSync(async (h) => {
    const cfg = await readSyncConfig(h.db, h.dataKey);
    if (!cfg?.joinReview) throw new UserError('Não há entrada para aprovar.');
    const preview = cfg.joinReview.preview;
    if (!preview) throw new UserError('Espere terminar de baixar os dados do condomínio.');
    if (preview.incomplete) throw new UserError('Não foi possível conferir tudo neste condomínio. Não envie: toque em Não enviar e sair.');
    if (expected && !same(expected, await previewOutgoing(h))) {
      throw new UserError('Seus dados mudaram durante a conferência. Veja os números de novo e toque em Enviar.');
    }
    const next = { ...cfg, cursor: 0, resync: true as const };
    delete next.joinReview;
    if (!preview.hasUnitList && (await h.settings()).unitList !== undefined) next.joinKeepUnitList = true;
    return activateLocal(h, next, now);
  });
}
