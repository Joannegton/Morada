import { sealPendingRotation, sealPendingRotationV4, type PendingRotation } from '../crypto/rotation';
import type { VaultHeaderV4 } from '../crypto/locks';
import { randomBytes, type VaultKeys } from '../crypto/vault';
import {
  SyncApiError,
  SyncAuthError,
  SyncKeyMismatchError,
  SyncRateLimitedError,
  SyncTransientError,
  UserError,
} from '../errors';
import { toBase64Url } from '../domain/base64url';
import { parseRecoveryCode } from '../domain/recovery-code';
import {
  canDiscard,
  classifyPostFailure,
  isCliCodeFormat,
  ROTATION_CODE_IS_RECOVERY_TEXT,
  ROTATION_REFUSED_TEXT,
  classifyStatusFailure,
  parseRotationReply,
  parseSealedRotation,
  proofKind,
  rotationStep,
  type HttpFailure,
  type ProofKind,
  type RotationPhase,
  type SealedRotation,
} from '../domain/rotation';
import type { SyncConfig } from '../domain/sync-config';
import { withSyncLock } from './coordination';
import { readStoredHeader, sameStoredHeader } from './vault-header';
import { RotationAppliedError, RotationUnreadableError } from '../errors';
import { UnreadableRecordsError } from './rekey';
import type { Session } from './session';
import { OFFLINE_TEXT, transportFailure } from './sync-errors';
import type { SyncEngine } from './sync-engine';
import { remapSyncEntries } from './sync-local';
import { authOfCode, RECOVERY_INVALID_TEXT, RECOVERY_WRONG_CURRENT_TEXT, sealNewCode } from './sync-recovery';
import { activeConfig, flushPendingAudit, listDevices } from './sync-devices';
import { sendLabel, type SetupDeps } from './sync-setup';
import { hasPendingRotation, readPendingRotation, readSyncConfig, sealSyncConfig, type PendingSeen } from './sync-store';
import type { SyncTransport } from './sync-transport';

/**
 * Rotação da chave do condomínio em duas fases (docs/arquitetura-sync.md, 3.9 e 10.9).
 *
 * Fase 1, só local: `prepareRotation` gera M′ e o código novo R′, grava `meta['pending-rotation']` (tudo cifrado com a KEK′ do PIN)
 * e devolve uma `RotationRun`. R′ aparece na tela ANTES de qualquer POST e volta a aparecer a cada desbloqueio enquanto houver
 * pendente (`resumeRotation`). Fase 2, só depois do "Anotei": `commit` grava `postedAt` (antes do primeiro envio), manda
 * `POST /v1/rotation` e, no 200, ativa M′ numa única transação (recifra tudo, remapeia o store `sync`, apaga o pendente).
 * O código atual (R, ou o `rotation` da CLI) vive só na memória da `RotationRun`: nunca é gravado.
 * Nada é descartado por causa de um 404: cancelar com `postedAt` consulta o servidor antes e só o 404 descarta.
 */

export const ROTATION_WRONG_ADMIN_TEXT = 'O código do administrador não confere.';
export { ROTATION_REFUSED_TEXT };
export const ROTATION_UNSYNCED_TEXT = 'Sincronize antes de trocar a chave. Confira a conexão.';
export const ROTATION_CLI_MISMATCH_TEXT =
  'O servidor diz que não há código de recuperação, mas o histórico deste aparelho mostra que houve. Avise o administrador antes de trocar a chave.';
export const ROTATION_ALREADY_TEXT = 'Já há uma troca de chave em andamento.';
export const ROTATION_BUSY_TEXT = 'Outra janela está sincronizando. Tente de novo.';
export const ROTATION_DONE_TEXT = 'Chave do condomínio trocada. Os outros aparelhos precisam entrar de novo com o código novo.';

/** `403 recovery_auth_required`: o código atual não confere. O pendente fica; é só digitar outro. */
export class RotationNeedCodeError extends UserError {
  constructor(public readonly kind: ProofKind) {
    super(kind === 'recovery' ? RECOVERY_WRONG_CURRENT_TEXT : ROTATION_WRONG_ADMIN_TEXT);
    this.name = 'RotationNeedCodeError';
  }
}

export { RotationAppliedError, RotationUnreadableError };

/** O servidor não vai aceitar este pendente (409 `key_mismatch`/`rotation_conflict`, 400): só resta cancelar. */
export class RotationRefusedError extends UserError {
  constructor() {
    super(ROTATION_REFUSED_TEXT);
    this.name = 'RotationRefusedError';
  }
}

export { hasPendingRotation };

// ---------- consulta ----------

export type RotationProbe = { kind: 'applied'; epoch: string; jseq: number | null } | { kind: 'not-applied' };

/**
 * `GET /v1/rotation/:id`. 200 = o servidor adotou este M′; 404 = não adotou (nunca aplicada, ou superada por uma rotação
 * posterior). Não manda `X-Key-Id`: depois da troca a chave antiga já não confere e a consulta não precisa dela.
 * Falha de rede, 401/403 e o resto sobem como estão (o motor deixa o 401/403 passar pelo fluxo 3.8).
 */
export async function probeRotationRaw(transport: SyncTransport, token: string, rotationId: string): Promise<RotationProbe> {
  try {
    const res = await transport.request({ method: 'GET', path: `/v1/rotation/${rotationId}`, token, accept: [200] });
    const reply = parseRotationReply(res.body);
    if (!reply) throw new SyncTransientError();
    return { kind: 'applied', epoch: reply.epoch, jseq: res.jseq };
  } catch (e) {
    if (e instanceof SyncApiError && classifyStatusFailure({ status: e.status, code: e.code }) === 'not-applied') return { kind: 'not-applied' };
    throw e;
  }
}

function failureOf(e: unknown): HttpFailure | null {
  if (e instanceof SyncApiError) return { status: e.status, code: e.code };
  if (e instanceof SyncKeyMismatchError) return { status: 409, code: 'key_mismatch' };
  return null;
}

// ---------- a execução ----------

export interface RotationRun {
  /** R′, o código novo (28 caracteres com hífens), para anotar ou imprimir. Vazio depois de concluída. */
  readonly code: string;
  /** Que código atual o servidor pede. */
  readonly need: ProofKind;
  /** O primeiro envio já foi tentado (`postedAt` gravado). */
  readonly posted: boolean;
  /** O último envio ficou sem resposta: o servidor pode ter aplicado. Repetir é seguro. */
  readonly uncertain: boolean;
  /** Já há código atual na memória desta execução (preparou agora, ou digitou). */
  readonly hasCurrentCode: boolean;
  /** O servidor recusou: só `cancel` serve. */
  readonly refused: boolean;
  /** Concluída (ativada). */
  readonly done: boolean;
  /** Consulta o servidor. 'done' = ele já tinha aplicado e a ativação foi feita; 'not-applied' = ainda não. Falha de rede lança. */
  resume(): Promise<'done' | 'not-applied'>;
  /** "Anotei": grava `postedAt`, envia (com `currentCode`, se vier) e, no 200, ativa M′. Repetir é seguro. */
  commit(currentCode?: string): Promise<void>;
  /** 'discarded' = M′ descartado (sem envio feito, ou 404); 'done' = o servidor já tinha aplicado, então concluiu em vez de descartar. */
  cancel(): Promise<'discarded' | 'done'>;
}

interface RunContext {
  session: Session;
  deps: SetupDeps;
  record: PendingRotation;
  keys: Required<VaultKeys>;
  body: SealedRotation;
  proof: string | null;
  onActivated?: () => void;
  /** Atualiza o status do motor (a tela mostra "troca pendente"). */
  refresh?: () => Promise<void>;
}

async function proofOf(kind: ProofKind, text: string): Promise<string> {
  const t = text.trim();
  if (t === '') throw new UserError(kind === 'recovery' ? 'Digite o código de recuperação atual.' : 'Digite o código de autorização do administrador.');
  if (kind === 'recovery') {
    const auth = await authOfCode(t);
    if (auth === null) throw new UserError(RECOVERY_INVALID_TEXT);
    return auth;
  }
  // O servidor (ou quem o controla) pode pedir o "código do administrador" só para colher o código de recuperação: ele nunca vale aqui.
  if (parseRecoveryCode(t) !== null) throw new UserError(ROTATION_CODE_IS_RECOVERY_TEXT);
  if (!isCliCodeFormat(t)) throw new UserError('Código do administrador inválido.');
  return t;
}

function makeRun(ctx: RunContext): RotationRun {
  const { session, deps, keys, body } = ctx;
  const need: ProofKind = proofKind(body.hadRecovery);
  let record = ctx.record;
  let proof = ctx.proof;
  let phase: RotationPhase = record.postedAt ? 'uncertain' : 'prepared';
  let code = body.code;
  const now = (): Date => (deps.now ?? (() => new Date()))();

  const go = (event: Parameters<typeof rotationStep>[1]): void => {
    phase = rotationStep(phase, event) ?? phase;
  };

  const readCfg = async (): Promise<SyncConfig> => {
    const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
    if (!cfg) throw new UserError('A sincronização não está ligada.');
    if (cfg.apiOrigin !== deps.origin) throw new UserError('Este aparelho aponta para outro servidor.');
    if (cfg.condoId !== body.condoId) throw new UserError('Esta troca é de outro condomínio. Cancele a troca.');
    return cfg;
  };

  const refresh = (): Promise<void> => (ctx.refresh ? ctx.refresh().catch(() => undefined) : Promise.resolve());

  /** O que está gravado AGORA (outra aba pode ter enviado, cancelado ou concluído desde que esta execução nasceu). */
  const stored = (): Promise<PendingRotation | null> =>
    session.runSync(async (h) => {
      const cur = await readPendingRotation(h.db);
      return cur && cur.rotationId === record.rotationId ? cur : null;
    });

  /**
   * Descarta M′. Decide pelo que está no banco, não pela memória: com `postedAt` gravado só descarta se o servidor disse 404
   * (`notApplied`). A conferência e a exclusão acontecem na mesma seção exclusiva.
   */
  const discard = async (notApplied: boolean): Promise<void> => {
    await session.runSync(async (h) => {
      const cur = await readPendingRotation(h.db);
      if (!cur || cur.rotationId !== record.rotationId) return; // já saiu (outra janela)
      if (!canDiscard(cur.postedAt !== undefined, notApplied ? 'not-applied' : null)) {
        throw new UserError('Outra janela já enviou a troca. Consulte o servidor antes de cancelar.');
      }
      await h.write(['meta'], (tx, add) => {
        add(tx.objectStore('meta').delete('pending-rotation'));
      });
    });
    code = '';
    go('discard');
    await refresh();
  };

  /** Ativa M′ (o servidor já o adotou): tudo numa transação, depois o que é de melhor esforço. */
  const activate = async (epoch: string, jseq: number | null): Promise<void> => {
    go('applied');
    await session.adoptRotatedMaster({ header: record.next, keys }, async ({ db, oldKey }) => {
      const cur = await readPendingRotation(db);
      if (!cur || cur.rotationId !== record.rotationId) throw new UserError('A troca de chave foi cancelada em outra janela.');
      const cfg = await readSyncConfig(db, oldKey);
      if (!cfg) throw new UserError('A sincronização foi desligada.');
      const entries = await remapSyncEntries(db, oldKey, keys);
      // A auditoria vai na própria configuração (como no ID-039) e é gravada logo depois: a data é a do envio, não a de agora.
      const at = cur.postedAt ?? now().toISOString();
      const next: SyncConfig = {
        ...cfg,
        epoch,
        cursor: 0,
        resync: true,
        jseq: Math.max(cfg.jseq, jseq ?? 0),
        pendingAudit: { type: 'key-rotated', at, also: body.hadRecovery ? 'recovery-changed' : 'recovery-created' },
      };
      delete next.suspension;
      const sealedCfg = await sealSyncConfig(keys.data, next);
      return (tx, add) => {
        const meta = tx.objectStore('meta');
        const sync = tx.objectStore('sync');
        add(sync.clear());
        for (const [rid, e] of entries) add(sync.put(e, rid));
        add(meta.put(sealedCfg, 'sync-config'));
        add(meta.delete('pending-rotation'));
        add(meta.delete('pending-activation')); // cifrada com a chave antiga: não abre mais
      };
    });
    go('commit');
    code = '';
    proof = null;
    // A partir daqui a troca valeu. O resto é melhor esforço e não desfaz nada. (O aviso `pin-changed` às outras abas já
    // saiu junto da recifragem.)
    const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey)).catch(() => null);
    if (cfg) await sendLabel(session, deps, cfg);
    await flushPendingAudit(session).catch(() => undefined);
    await refresh();
    ctx.onActivated?.();
  };

  const probe = async (cfg: SyncConfig): Promise<RotationProbe> => {
    try {
      return await probeRotationRaw(deps.transport, cfg.token, record.rotationId);
    } catch (e) {
      return transportFailure(e);
    }
  };

  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    const r = await withSyncLock(fn);
    if (r === null) throw new UserError(ROTATION_BUSY_TEXT);
    return r;
  };

  const post = async (cfg: SyncConfig): Promise<void> => {
    if (proof === null) throw new RotationNeedCodeError(need);
    const fresh = await stored(); // outra aba pode ter enviado, cancelado ou concluído
    if (!fresh) throw new UserError('A troca de chave foi cancelada em outra janela.');
    record = fresh;
    // O servidor adota M′ no 200 e a ativação local recifra tudo: se algo não decifra, a ativação abortaria DEPOIS de o servidor ter
    // trocado a chave. Confere antes de enviar (telefones ilegíveis a recifragem descarta sozinha).
    const blocking = (await session.listUnreadable()).filter((u) => u.store !== 'contacts' && u.store !== 'staff');
    if (blocking.length > 0) throw new UnreadableRecordsError(blocking);
    if (record.postedAt === undefined) {
      // Write-ahead: se o aparelho cair depois do envio, o próximo desbloqueio sabe que o servidor pode ter aplicado.
      const postedAt = now().toISOString();
      await session.runSync(async (h) => {
        const cur = await readPendingRotation(h.db);
        if (!cur || cur.rotationId !== record.rotationId) throw new UserError('A troca de chave foi cancelada em outra janela.');
        await h.write(['meta'], (tx, add) => {
          add(tx.objectStore('meta').put({ ...cur, postedAt }, 'pending-rotation'));
        });
      });
      record = { ...record, postedAt };
    }
    go(phase === 'uncertain' ? 'retry' : phase === 'need-code' ? 'code' : 'noted');
    let res;
    try {
      res = await deps.transport.request({
        method: 'POST',
        path: '/v1/rotation',
        body: {
          rotationId: record.rotationId,
          newKeyId: toBase64Url(record.next.keyId),
          recoveryAuth: proof,
          newRecoveryAuthHash: body.authHash,
          newRecoveryBlob: body.blob,
        },
        token: cfg.token,
        keyId: toBase64Url(session.syncKeys().keyId),
        accept: [200],
      });
    } catch (e) {
      if (e instanceof SyncAuthError) throw new UserError('O servidor não reconheceu este aparelho. Cancele a troca ou aguarde.');
      if (e instanceof SyncRateLimitedError) throw new UserError('Muitas tentativas. Aguarde um pouco e tente de novo.');
      const f = failureOf(e);
      if (f === null && !(e instanceof SyncTransientError)) throw e; // aborto por bloqueio e erros internos
      const outcome = classifyPostFailure(f);
      if (outcome === 'uncertain') {
        go('network');
        throw new UserError(OFFLINE_TEXT);
      }
      if (outcome === 'need-code') {
        go('wrong-code');
        proof = null;
        throw new RotationNeedCodeError(need);
      }
      go('refuse');
      throw new RotationRefusedError();
    }
    const reply = parseRotationReply(res.body);
    if (!reply) {
      go('network'); // aplicou ou não? A consulta decide.
      throw new UserError('Resposta inesperada do servidor. Tente de novo.');
    }
    await activate(reply.epoch, res.jseq);
  };

  return {
    get code() {
      return code;
    },
    need,
    get posted() {
      return record.postedAt !== undefined;
    },
    get uncertain() {
      // Houve (ou pode ter havido) envio e o servidor não recusou nem pediu outro código: pode já ter aplicado.
      return record.postedAt !== undefined && phase !== 'refused' && phase !== 'need-code' && phase !== 'done';
    },
    get hasCurrentCode() {
      return proof !== null;
    },
    get refused() {
      return phase === 'refused';
    },
    get done() {
      return phase === 'done';
    },
    resume() {
      if (phase === 'done') return Promise.resolve('done');
      return locked(async () => {
        const cfg = await readCfg();
        const p = await probe(cfg);
        if (p.kind === 'applied') {
          await activate(p.epoch, p.jseq);
          return 'done' as const;
        }
        return 'not-applied' as const;
      });
    },
    commit(currentCode) {
      if (phase === 'done') return Promise.resolve();
      return locked(async () => {
        if (phase === 'refused') throw new RotationRefusedError();
        if (currentCode !== undefined && currentCode.trim() !== '') proof = await proofOf(need, currentCode);
        await post(await readCfg());
      });
    },
    cancel() {
      if (phase === 'done') return Promise.resolve('done');
      return locked(async () => {
        // Decide pelo banco: a memória desta execução pode estar velha (outra aba já enviou).
        const cur = await stored();
        if (!cur) {
          code = '';
          go('discard');
          return 'discarded' as const; // já saiu em outra janela
        }
        record = cur;
        if (canDiscard(cur.postedAt !== undefined, null)) {
          await discard(false);
          return 'discarded' as const;
        }
        // Com `postedAt` o servidor pode ter aplicado: consulta antes. Só o 404 descarta; sem rede, não descarta.
        const p = await probe(await readCfg());
        if (p.kind === 'applied') {
          await activate(p.epoch, p.jseq);
          return 'done' as const;
        }
        await discard(true);
        return 'discarded' as const;
      });
    },
  };
}

// ---------- descartar sem abrir ----------

export type BeforeDiscard = { concluded: true } | { concluded: false; seen: PendingSeen | null };

/**
 * Antes de apagar uma troca pendente ("Sair só neste aparelho", "Descartar troca ilegível"): se ela já foi enviada, consulta o servidor.
 * 200 = o servidor adotou M′: abre e conclui (se abre) ou recusa com o aviso fixo (se não abre). Sem rede, não descarta. Devolve o que
 * viu gravado, para a exclusão conferir que ainda é isso (outra aba pode ter enviado no meio).
 */
export async function checkBeforeDiscard(
  session: Session,
  deps: SetupDeps,
  args: { pin: string; onActivated?: () => void; refresh?: () => Promise<void> },
): Promise<BeforeDiscard> {
  const seen = await session.pendingRotationSeen();
  if (seen === null || seen.postedAt === null) return { concluded: false, seen };
  let run: RotationRun | null = null;
  try {
    run = await resumeRotation(session, deps, args);
  } catch (e) {
    if (!(e instanceof RotationUnreadableError)) throw e; // PIN errado e demais erros seguem para a tela
  }
  if (run) return (await run.resume()) === 'done' ? { concluded: true } : { concluded: false, seen };
  // Não abre (registro ou selado quebrados), mas o id está em claro: a consulta ainda é possível.
  if (seen.rotationId === null) return { concluded: false, seen };
  const cfg = await activeConfig(session, deps);
  let p: RotationProbe;
  try {
    p = await probeRotationRaw(deps.transport, cfg.token, seen.rotationId);
  } catch (e) {
    return transportFailure(e);
  }
  if (p.kind === 'applied') throw new RotationAppliedError();
  return { concluded: false, seen };
}

/** "Descartar troca ilegível": PIN, consulta ao servidor se já foi enviada, e só então apaga (conferindo que o gravado é o consultado). */
export async function discardUnreadableRotation(
  session: Session,
  deps: SetupDeps,
  args: { pin: string; onActivated?: () => void; refresh?: () => Promise<void> },
): Promise<{ concluded: boolean }> {
  const r = await checkBeforeDiscard(session, deps, args);
  if (r.concluded) return { concluded: true };
  await session.discardUnreadableRotation(args.pin, r.seen);
  return { concluded: false };
}

// ---------- fase 1 e retomada ----------

/**
 * Fase 1 (só local, mas exige conexão para conferir): confere o PIN, exige um ciclo de sincronização bem-sucedido, vê no servidor
 * qual código atual ele pede, valida o código digitado, gera M′ e R′ e grava o pendente. Nada vai ao servidor. O POST só sai em
 * `commit` (o "Anotei").
 */
export async function prepareRotation(
  session: Session,
  deps: SetupDeps,
  args: { pin: string; currentCode: string; engine: Pick<SyncEngine, 'syncNow' | 'status' | 'refreshStatus'>; onActivated?: () => void },
): Promise<RotationRun> {
  const cfg0 = await activeConfig(session, deps);
  if (!session.canSync || !session.syncEnabled) throw new UserError('Atualize o cofre antes de trocar a chave.');
  if (cfg0.joinReview) throw new UserError('Conclua a entrada no condomínio antes de trocar a chave.');
  if (session.unreadableCount > 0 || (await session.migrationBlock())) throw new UserError('Repare os registros corrompidos antes de trocar a chave.');
  if (await session.hasPendingRotation()) throw new UserError(ROTATION_ALREADY_TEXT);
  const header0 = session.vaultHeader; // o cofre contra o qual o PIN é conferido; se mudar até a gravação, recusa
  // v4: o PIN só é conferido em `rewrapForRotation` (withAdmin), DEPOIS da rede (syncNow e consultas ao servidor). Assim M não fica
  // em memória durante o tráfego, a tentativa errada continua contando no bloqueio progressivo e são 1 PBKDF2, não 2. Antes da rede,
  // só a pré-checagem barata do bloqueio (sem PBKDF2): se o aparelho já está bloqueado, recusa logo.
  if (header0.version === 4) {
    if ((await session.lockedUntil()) > (deps.now ?? (() => new Date()))().getTime()) throw new UserError('Muitas tentativas. Aguarde.');
  } else {
    const check = await session.checkPin(args.pin);
    if (!check.ok) throw new UserError(check.reason === 'wrong' ? 'Senha incorreta.' : 'Muitas tentativas. Aguarde.');
  }

  // Os outros aparelhos vão voltar levando o que têm: antes, este precisa estar em dia com o servidor.
  const out = await args.engine.syncNow({ manual: true });
  if (out === 'busy' || args.engine.status().state !== 'idle') throw new UserError(ROTATION_UNSYNCED_TEXT);

  const cfg = await activeConfig(session, deps);
  const hadRecovery = (await listDevices(session, deps)).hasRecovery;
  if (!hadRecovery) {
    // O servidor diz que não há código de recuperação. Se o histórico DESTE aparelho mostra que houve, ou o servidor foi restaurado, ou
    // ele mente para colher um código: nunca peça o código atual no modo `cli` nesse caso.
    const audits = [...(await session.runSync((h) => h.audits())).values()];
    if (audits.some((e) => e.type === 'recovery-created' || e.type === 'recovery-changed')) throw new UserError(ROTATION_CLI_MISMATCH_TEXT);
  }
  const proof = await proofOf(proofKind(hadRecovery), args.currentCode);

  const m = randomBytes(32);
  let prepared: { record: PendingRotation; keys: Required<VaultKeys>; body: SealedRotation };
  let base: VaultHeaderV4 | null = null; // v4: o cabeçalho de que o M′ embrulhado partiu
  try {
    const sealed = await sealNewCode(m, cfg.condoId, cfg.apiOrigin);
    const body: SealedRotation = { condoId: cfg.condoId, code: sealed.code, authHash: sealed.authHash, blob: sealed.blob, hadRecovery };
    const rotationId = crypto.randomUUID();
    if (header0.version === 4) {
      // v4: administração (PIN errado conta, R10), cabeçalho assinado com epoch + 1 e M′ em todas as fechaduras; o mesmo PIN retoma.
      const r = await session.rewrapForRotation(args.pin, m);
      base = r.base;
      prepared = { record: await sealPendingRotationV4(r.next, rotationId, body), keys: r.next.keys, body };
    } else {
      prepared = { ...(await sealPendingRotation(args.pin, m, rotationId, body)), body };
    }
  } finally {
    m.fill(0);
  }

  const expected = base ?? header0; // o que o PIN autenticou
  await session.runSync(async (h) => {
    if (await hasPendingRotation(h.db)) throw new UserError(ROTATION_ALREADY_TEXT);
    // O PIN pode ter mudado (outra aba, ou a troca de PIN desta) entre a conferência e agora: a KEK′ seria a do PIN velho.
    const now = await readStoredHeader(h.db);
    if (!now || !sameStoredHeader(expected, now)) throw new UserError('Os dados mudaram durante a troca de chave. Tente de novo.');
    await h.write(['meta'], (tx, add) => {
      add(tx.objectStore('meta').put(prepared.record, 'pending-rotation'));
    });
  });
  const refresh = (): Promise<void> => args.engine.refreshStatus();
  await refresh().catch(() => undefined);
  return makeRun({ session, deps, record: prepared.record, keys: prepared.keys, body: prepared.body, proof, refresh, ...(args.onActivated && { onActivated: args.onActivated }) });
}

/**
 * Retomada (desbloqueio, ou "Retomar" em Segurança): abre o pendente com o PIN e devolve a execução, que mostra R′ de novo.
 * Não fala com o servidor: quem chama usa `resume()`. null se não há troca pendente. PIN errado conta no bloqueio.
 */
export async function resumeRotation(
  session: Session,
  deps: SetupDeps,
  args: { pin: string; onActivated?: () => void; refresh?: () => Promise<void> },
): Promise<RotationRun | null> {
  const opened = await session.openPendingRotation(args.pin);
  if (!opened) return null;
  const body = parseSealedRotation(opened.body);
  if (!body) throw new RotationUnreadableError();
  return makeRun({ session, deps, record: opened.record, keys: opened.keys, body, proof: null, ...(args.refresh && { refresh: args.refresh }), ...(args.onActivated && { onActivated: args.onActivated }) });
}
