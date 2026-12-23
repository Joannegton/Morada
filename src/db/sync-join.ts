import { confirmationCodeFor, derivePairingKeys, sha256 } from '../crypto/keys';
import { openPairingBlob } from '../crypto/pairing';
import { createSharedLockVault } from '../crypto/locks';
import { keyIdOfMaster, randomBytes, sameBytes, type VaultKeys } from '../crypto/vault';
import { validateNewPassword } from '../domain/password';
import { SyncAbortedError, SyncApiError, SyncAuthError, SyncRateLimitedError, SyncTransientError, UserError } from '../errors';
import { toBase64Url } from '../domain/base64url';
import { checkPairingQr } from '../domain/pairing-qr';
import { condoShortId, parseClaimResponse, parsePairingPayload, parsePairingResult, type PairingPayload, type PairingResult } from '../domain/pairing-wire';
import type { PendingAudit, SyncConfig } from '../domain/sync-config';
import { syncPinProblem } from '../domain/sync-pin';
import { browserCoordinator, type TabCoordinator } from './coordination';
import { ALL_STORES, clearAllStores, type Db } from './database';
import { atomicWrite } from './atomic';
import { bindSharedLock } from './pin';
import { markVaultV4, newVaultBaseEpoch, readStoredHeader, sealVaultEpoch, VAULT_EPOCH_KEY } from './vault-header';
import { OFFLINE_TEXT, transportFailure } from './sync-errors';
import type { Session } from './session';
import { sendLabel, type SetupDeps } from './sync-setup';
import { sealSyncConfig } from './sync-store';
import type { ApiResponse } from './sync-transport';

/**
 * Aparelho B (vazio) entrando num condomínio (docs/arquitetura-sync.md, 3.5, passos 3, 4, 7 e 8), em três tempos:
 *
 * 1. `startJoin`: confere o QR e o aparelho, reivindica o pareamento e calcula o código de 6 dígitos.
 * 2. `receive`: espera A confirmar, abre o blob, confere `condoId`, `apiOrigin` e `HKDF(M) = keyId` e devolve o
 *    identificador curto do condomínio para o porteiro comparar com o de A. M é zerado logo depois da conferência.
 * 3. `create(pin)`: só agora o PIN (8 ou mais dígitos, `syncPinProblem`). Reabre o blob, cria o cofre v4 (fechadura nº 0, PIN novo
 *    embrulhando o M do condomínio) e grava, num só commit, o cabeçalho, o canário `vault-epoch` e a configuração de sincronização (cifrada).
 *
 * Nada é gravado antes do passo 3. O estado (token, `Kp`, blob) vive só na memória; se a página recarregar, o servidor
 * expira o pareamento e revoga o aparelho. O JavaScript não garante apagar a memória: zerar M só reduz a janela.
 * Com `withData` (ID-038), B já tem cofre e dados: o passo 3 vira `joinWithData`, que faz o backup obrigatório, recifra
 * tudo para o M do condomínio e marca tudo para enviar (docs/arquitetura-sync.md, 10.7). O PIN é o que B já tem.
 */

export interface JoinDeps extends SetupDeps {
  coord?: TabCoordinator;
  /** Espera entre consultas; termina na hora se o sinal abortar (testes injetam uma versão imediata). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface JoinReceived {
  /** Identificador curto do condomínio (`AB12-CD34`): deve ser igual ao que A mostra. */
  readonly condoLabel: string;
  /** Fim do prazo da tela do PIN (ms desde 1970); depois dele `create` recusa e `discard` já foi feito. */
  readonly expiresAt: number;
  /** Define o PIN e cria o cofre. Se o PIN for recusado, lança sem perder nada: pode tentar de novo. */
  create(pin: string, signal?: AbortSignal): Promise<VaultKeys>;
  /**
   * Só com `withData`, FASE 1 (só leitura): backup obrigatório e recifragem para o M do condomínio, com a configuração
   * em revisão. Nada local é marcado nem enviado; o envio é a fase 2 (`sync-join-review.ts`). Se o PIN, o backup, o
   * cancelamento ou o prazo falharem antes do commit, lança sem perder nada. Depois do commit `discard` não faz mais nada.
   */
  joinWithData(session: Session, args: JoinWithDataArgs): Promise<void>;
  /** Desiste: descarta `Kp` e o blob da memória e tira este aparelho do servidor (já confirmado, nunca recebeu dados). */
  discard(): Promise<void>;
}

export interface JoinWithDataArgs {
  pin: string;
  /** Entrega o backup v3 ao porteiro (download). Se lançar, nada é alterado. */
  saveBackup: (backup: Blob) => Promise<void>;
  signal?: AbortSignal;
}

export interface JoinAttempt {
  /** Código de 6 dígitos a digitar no aparelho que mostrou o QR ("482913"). */
  readonly code: string;
  /** Espera a confirmação e confere o resultado. Pode ser repetido (o resultado é reentregável). */
  receive(signal?: AbortSignal): Promise<JoinReceived>;
}

export const POLL_RESULT_MS = 2_000;
/** Quanto B pode ficar na tela do PIN com o resultado na memória. Passou disso, descarta e sai do servidor. */
export const PIN_WINDOW_MS = 8 * 60_000;
/** O pareamento vale 5 min; um pouco mais para absorver relógio e rede. */
const WAIT_LIMIT_MS = 6 * 60_000;

export const QR_USED_TEXT = 'Este QR já foi usado ou venceu. No outro aparelho, toque em Não fui eu e gere um QR novo.';
const REFUSED_TEXT = 'O pareamento foi recusado ou venceu. Peça um QR novo no outro aparelho.';
const MISMATCH_TEXT = 'Os dados do condomínio não conferem. Pareamento cancelado.';
export const CANCELLED_TEXT = 'Pareamento cancelado.';
export const EXPIRED_TEXT = 'O tempo para criar a senha acabou. Peça um QR novo no outro aparelho.';

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });

const cancelled = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new UserError(CANCELLED_TEXT);
};

/** Lê o QR, confere o servidor e o aparelho, reivindica o pareamento e calcula o código. Não grava nada. */
export async function startJoin(db: Db, deps: JoinDeps, args: { qrText: string; withData?: boolean }): Promise<JoinAttempt> {
  const header = await readStoredHeader(db);
  if (args.withData) {
    if (!header) throw new UserError('Este aparelho ainda não tem cofre.');
  } else if (header) {
    throw new UserError('Este aparelho já tem dados. Para entrar levando os dados, use Ajustes > Entrar num condomínio.');
  }

  const checked = checkPairingQr(args.qrText.trim(), deps.origin);
  if (!checked.ok) {
    throw new UserError(checked.reason === 'host' ? 'Este QR é de outro servidor. Use o QR de um aparelho do mesmo servidor deste app.' : 'Este não é um QR de pareamento do app.');
  }
  const { pairingId, secret } = checked.qr;

  const tokenBytes = randomBytes(32);
  const token = toBase64Url(tokenBytes);
  const tokenHash = await sha256(tokenBytes);
  tokenBytes.fill(0);
  const keys = await derivePairingKeys(secret, 'decrypt').finally(() => secret.fill(0));
  /** `Kp` e o blob vivem aqui e são soltos em `discard`/vencimento. */
  const held: { wrap: CryptoKey | null; result: PairingResult | null } = { wrap: keys.wrap, result: null };

  let deviceId: string | null;
  try {
    deviceId = parseClaimResponse(
      (await deps.transport.request({ method: 'POST', path: `/v1/pairings/${pairingId}/claim`, body: { auth: toBase64Url(keys.auth), tokenHash: toBase64Url(tokenHash) } })).body,
    );
  } catch (e) {
    return transportFailure(e, { notFound: QR_USED_TEXT, rateLimited: 'Muitas tentativas ou limite de aparelhos novos atingido. Tente mais tarde.' });
  } finally {
    keys.auth.fill(0);
  }
  if (!deviceId) throw new UserError('Resposta inesperada do servidor.');
  const myDeviceId = deviceId;
  const code = await confirmationCodeFor(keys.confirm, pairingId, tokenHash, myDeviceId);

  const sleep = deps.sleep ?? defaultSleep;
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock().getTime();

  async function fetchResult(signal?: AbortSignal): Promise<{ result: PairingResult; jseq: number | null }> {
    for (;;) {
      cancelled(signal);
      const late = clock().getTime() - startedAt > WAIT_LIMIT_MS;
      let res: ApiResponse | null = null;
      let waitMs = POLL_RESULT_MS;
      try {
        res = await deps.transport.request({ method: 'GET', path: `/v1/pairings/${pairingId}/result`, token, accept: [200, 202] });
      } catch (e) {
        cancelled(signal); // cancelou com o pedido em voo: nada do que chegou vale
        if (e instanceof SyncAbortedError) throw e;
        if (e instanceof SyncApiError && e.status === 404) throw new UserError(REFUSED_TEXT);
        if (e instanceof SyncAuthError) throw new UserError('O outro aparelho recusou este pareamento.');
        if (!(e instanceof SyncTransientError) && !(e instanceof SyncRateLimitedError)) throw e;
        if (late) throw new UserError(OFFLINE_TEXT);
        if (e instanceof SyncRateLimitedError) waitMs = Math.max(waitMs, e.retryAfterSec * 1000);
      }
      cancelled(signal);
      if (res?.status === 200) {
        const result = parsePairingResult(res.body);
        if (!result) throw new UserError('Resposta inesperada do servidor.');
        return { result, jseq: res.jseq };
      }
      if (late) throw new UserError('Tempo esgotado. Peça um QR novo no outro aparelho.');
      await sleep(waitMs, signal);
    }
  }

  /** B já está confirmado no servidor mas nunca recebeu dados: sai de lá (melhor esforço). */
  const leaveServer = (): Promise<void> =>
    deps.transport.request({ method: 'DELETE', path: '/v1/devices/me', token, accept: [204] }).then(
      () => undefined,
      () => undefined,
    );

  /** Abre o blob (quem chama zera `m`) e confere tudo contra o que o servidor disse. */
  async function openPayload(result: PairingResult): Promise<PairingPayload | null> {
    if (!held.wrap) return null;
    const plain = await openPairingBlob(held.wrap, pairingId, result.blob);
    const payload = plain ? parsePairingPayload(plain) : null;
    plain?.fill(0);
    if (!payload) return null;
    if (payload.condoId !== result.condoId || payload.apiOrigin !== deps.origin || !sameBytes(await keyIdOfMaster(payload.m), result.keyId)) {
      payload.m.fill(0);
      return null;
    }
    return payload;
  }

  return {
    code,
    async receive(signal) {
      const { result, jseq } = await fetchResult(signal);
      const payload = await openPayload(result);
      if (!payload) {
        await leaveServer(); // não deixa um aparelho confirmado órfão no servidor
        throw new UserError(MISMATCH_TEXT);
      }
      payload.m.fill(0); // só a conferência; M volta a ser aberto em `create`
      cancelled(signal);
      held.result = result;
      return joinReceived({
        db,
        deps,
        withData: args.withData === true,
        token,
        deviceId: myDeviceId,
        condoId: result.condoId,
        epoch: result.epoch,
        jseq,
        open: () => (held.result ? openPayload(held.result) : Promise.resolve(null)),
        live: () => held.result !== null,
        leaveServer,
        release: () => {
          held.wrap = null;
          held.result = null;
        },
      });
    },
  };
}

/** O que `joinReceived` precisa de quem abriu o resultado (pareamento por QR ou código de recuperação). */
export interface ReceivedEnv {
  db: Db;
  deps: JoinDeps;
  /** Aparelho com dados (ID-038): o passo final é `joinWithData`, e `create` é recusado. */
  withData: boolean;
  /** Token deste aparelho no servidor (já ativo ou confirmado). */
  token: string;
  deviceId: string;
  condoId: string;
  epoch: string;
  jseq: number | null;
  /** Abre o blob de novo e confere tudo; quem chama zera `m`. null: não confere (ou já foi solto). */
  open(): Promise<PairingPayload | null>;
  /** Auditoria a gravar quando houver sessão (entrada com o código de recuperação). */
  pendingAudit?: PendingAudit;
  /** O resultado ainda está na memória? */
  live(): boolean;
  leaveServer(): Promise<void>;
  /** Solta chave e blob da memória. */
  release(): void;
}

/**
 * Terceiro tempo da entrada (identificador do condomínio, prazo do PIN, `create` e `joinWithData`), igual para o QR e para
 * o código de recuperação. O M só aparece em bytes dentro de `open()`, e quem recebe o zera.
 */
export function joinReceived(env: ReceivedEnv): JoinReceived {
  const { db, deps, token, deviceId: myDeviceId, jseq } = env;
  const clock = deps.now ?? (() => new Date());
  const deadline = clock().getTime() + PIN_WINDOW_MS;
  /** Depois do commit da recifragem o aparelho é membro de verdade: desistir não mexe mais em nada. */
  let committed = false;
  const discard = async (): Promise<void> => {
    if (committed) return;
    env.release();
    await env.leaveServer();
  };
  return {
    condoLabel: condoShortId(env.condoId),
    expiresAt: deadline,
    discard,
    async create(pin, createSignal) {
      if (env.withData) throw new UserError('Use a entrada com dados.');
      if (!env.live()) throw new UserError(EXPIRED_TEXT);
      if (clock().getTime() > deadline) {
        await discard();
        throw new UserError(EXPIRED_TEXT);
      }
      const pinProblem = validateNewPassword(pin, { admin: false }) ?? syncPinProblem(pin);
      if (pinProblem) throw new UserError(pinProblem);
      cancelled(createSignal);
      const again = await env.open();
      if (!again) {
        await env.leaveServer();
        throw new UserError(MISMATCH_TEXT);
      }
      try {
        // Cofre v4 com a fechadura nº 0 (administração provisória) sobre o M do condomínio; `again.m` é zerado no `finally`.
        const vault = await createSharedLockVault(pin, { m: again.m, baseEpoch: newVaultBaseEpoch() });
        const epoch = await sealVaultEpoch(vault.keys.data, vault.header);
        const cfg: SyncConfig = {
          v: 1,
          condoId: env.condoId,
          deviceId: myDeviceId,
          token,
          epoch: env.epoch,
          cursor: 0,
          jseq: jseq ?? 0,
          apiOrigin: deps.origin,
          suspicious: 0,
          ...(env.pendingAudit && { pendingAudit: env.pendingAudit }),
        };
        const sealed = await sealSyncConfig(vault.keys.data, cfg);
        cancelled(createSignal);
        const coord = deps.coord ?? browserCoordinator();
        await coord.withWriteLock(async () => {
          cancelled(createSignal); // conferido de novo já dentro da trava, imediatamente antes de gravar
          if (await readStoredHeader(db)) throw new UserError('O app já foi configurado em outra janela.');
          cancelled(createSignal);
          // Banco sem cabeçalho mas possivelmente com dados de um cofre antigo: limpa TODOS os stores na mesma transação.
          await atomicWrite(db, ALL_STORES, (tx, add) => {
            clearAllStores(tx, add);
            add(tx.objectStore('meta').put(vault.header, 'vault'));
            add(tx.objectStore('meta').put(epoch, VAULT_EPOCH_KEY));
            add(tx.objectStore('meta').put(sealed, 'sync-config'));
          }, { accept: (cur) => !cur, reject: () => new UserError('O app já foi configurado em outra janela.') }); // conferido na própria transação (corrida entre abas)
        });
        markVaultV4(vault.header.epoch);
        coord.announce('created');
        // Rótulo é só conforto: não segura a entrada (o transporte tem prazo próprio).
        void sendLabel({ syncKeys: () => ({ data: vault.keys.data, keyId: vault.keys.keyId }) }, deps, cfg);
        return bindSharedLock(vault.keys);
      } finally {
        again.m.fill(0);
      }
    },
    async joinWithData(session, j) {
      if (!env.withData) throw new UserError('Este aparelho está vazio: crie a senha.');
      if (!env.live()) throw new UserError(EXPIRED_TEXT);
      if (clock().getTime() > deadline) {
        await discard();
        throw new UserError(EXPIRED_TEXT);
      }
      cancelled(j.signal);
      const again = await env.open();
      if (!again) {
        await env.leaveServer();
        throw new UserError(MISMATCH_TEXT);
      }
      const cfg: SyncConfig = {
        v: 1,
        condoId: env.condoId,
        deviceId: myDeviceId,
        token,
        epoch: env.epoch,
        cursor: 0,
        jseq: jseq ?? 0,
        apiOrigin: deps.origin,
        suspicious: 0,
        joinReview: { retentionDays: session.settings.retentionDays },
        ...(env.pendingAudit && { pendingAudit: env.pendingAudit }),
      };
      try {
        // PIN, backup e recifragem: falha antes do commit não altera nada e deixa tentar de novo.
        await session.joinCondoWithData(j.pin, again.m, cfg, {
          saveBackup: async (backup) => {
            cancelled(j.signal);
            await j.saveBackup(backup);
          },
          // Síncrono, dentro da transação, imediatamente antes do commit: cancelar ou vencer o prazo aqui ainda vale.
          beforeCommit: () => {
            cancelled(j.signal);
            if (clock().getTime() > deadline) throw new UserError(EXPIRED_TEXT);
          },
        });
      } catch (e) {
        if (e instanceof UserError && e.message === EXPIRED_TEXT) await discard();
        throw e;
      } finally {
        again.m.fill(0);
      }
      committed = true;
      env.release();
      void sendLabel(session, deps, cfg);
    },
  };
}
