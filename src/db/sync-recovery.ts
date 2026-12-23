import { deriveRecoveryKeys, sha256 } from '../crypto/keys';
import { openRecoveryBlob, sealRecoveryBlob } from '../crypto/recovery';
import { keyIdOfMaster, randomBytes, sameBytes } from '../crypto/vault';
import { SyncApiError, SyncTransientError, UserError } from '../errors';
import { toBase64, toBase64Url } from '../domain/base64url';
import { encodePairingPayload, parsePairingPayload, PAIRING_BLOB_MAX_BYTES, type PairingPayload } from '../domain/pairing-wire';
import { formatRecoveryCode, parseRecoveryCode } from '../domain/recovery-code';
import { parseRecoveryClaim, parseRecoveryOpen, type RecoveryClaim, type RecoveryOpen } from '../domain/recovery-wire';
import type { Db } from './database';
import { readStoredHeader } from './vault-header';
import type { Session } from './session';
import { OFFLINE_TEXT, transportFailure } from './sync-errors';
import { joinReceived, type JoinDeps, type JoinReceived } from './sync-join';
import type { SetupDeps } from './sync-setup';
import { activeConfig, recordAudit, wasRevoked } from './sync-devices';

/**
 * Código de recuperação (docs/arquitetura-sync.md, 3.6 e 10.9): gerar, trocar e usar para entrar no condomínio.
 *
 * O código (R, 16 bytes) só existe na memória, formatado para o porteiro anotar. No servidor vai o hash da prova
 * (`authHash`) e o blob `AES-GCM(Kr, {M, condoId, apiOrigin})`; neste aparelho não é gravado nada do código.
 * M só aparece em bytes enquanto o blob é montado ou aberto, e é zerado em seguida (o JavaScript não garante apagar a
 * memória: zerar só reduz a janela).
 */

export const RECOVERY_INVALID_TEXT = 'Código inválido. Confira os 28 caracteres.';
export const RECOVERY_WRONG_CURRENT_TEXT = 'O código atual não confere.';
export const RECOVERY_NEED_CURRENT_TEXT = 'Já existe um código de recuperação. Digite o código atual para trocar.';
export const RECOVERY_NOT_RESET_TEXT = 'Só o aparelho que reabriu o código pode gerar. Peça ao administrador para reabrir o código.';
export const RECOVERY_UNCERTAIN_TEXT = 'Não foi possível confirmar se o código foi gravado. Peça ao administrador para reabrir o código de recuperação.';
const CLAIM_REFUSED_TEXT = 'Código de recuperação inválido ou já usado.';
const MISMATCH_TEXT = 'O código foi usado, mas os dados do condomínio não conferem. Avise o administrador.';

/** Um código novo já montado. Mostre-o ao porteiro e só então chame `commit`. */
export interface RecoveryDraft {
  /** Texto para anotar ou imprimir: `ABCD-EFGH-...` (28 caracteres). */
  readonly code: string;
  /** O último `commit` falhou sem resposta: o servidor pode ter gravado este código. Não descarte sem avisar. */
  readonly uncertain: boolean;
  /** Grava no servidor. Pode ser repetido (o servidor responde 204 se já gravou); depois do sucesso não faz mais nada. */
  commit(): Promise<void>;
}

export interface Sealed {
  code: string;
  authHash: string;
  blob: string;
}

/** R novo -> código formatado, hash da prova e blob com M. `m` não é zerado aqui. */
export async function sealNewCode(m: Uint8Array<ArrayBuffer>, condoId: string, apiOrigin: string): Promise<Sealed> {
  const secret = randomBytes(16);
  const code = formatRecoveryCode(secret);
  const keys = await deriveRecoveryKeys(secret, 'encrypt').finally(() => secret.fill(0));
  const payload = encodePairingPayload({ m, condoId, apiOrigin });
  try {
    const blob = await sealRecoveryBlob(keys.wrap, condoId, payload);
    if (blob.length > PAIRING_BLOB_MAX_BYTES) throw new UserError('Não foi possível criar o código.');
    return { code, authHash: toBase64Url(await sha256(keys.auth)), blob: toBase64(blob) };
  } finally {
    payload.fill(0);
    keys.auth.fill(0);
  }
}

/** Prova (`auth`) de um código digitado, em base64url. null se o texto não é um código válido. */
export async function authOfCode(text: string): Promise<string | null> {
  const bytes = parseRecoveryCode(text);
  if (!bytes) return null;
  const keys = await deriveRecoveryKeys(bytes, 'decrypt').finally(() => bytes.fill(0));
  const auth = toBase64Url(keys.auth);
  keys.auth.fill(0);
  return auth;
}

/**
 * Gerar (sem código atual, só quem é o aparelho de reabertura) ou trocar (com o código atual). Confere o PIN e monta o
 * código novo na memória; nada vai ao servidor antes de `commit`, para o porteiro ver o código ANTES de ele valer.
 */
export async function prepareRecovery(session: Session, deps: SetupDeps, args: { pin: string; currentCode?: string }): Promise<RecoveryDraft> {
  const cfg = await activeConfig(session, deps);
  const typed = args.currentCode?.trim() ?? '';
  let currentAuth: string | null = null;
  if (typed !== '') {
    currentAuth = await authOfCode(typed);
    if (currentAuth === null) throw new UserError(RECOVERY_INVALID_TEXT);
  }
  const m = await session.masterForPairing(args.pin); // confere o PIN (WrongPinError)
  let sealed: Sealed;
  try {
    sealed = await sealNewCode(m, cfg.condoId, cfg.apiOrigin);
  } finally {
    m.fill(0);
  }
  const keyId = toBase64Url(session.syncKeys().keyId);
  let done = false;
  /** O pedido pode ter sido aplicado sem a resposta chegar. */
  let uncertain = false;
  return {
    code: sealed.code,
    get uncertain() {
      return uncertain && !done;
    },
    async commit() {
      if (done) return;
      try {
        await deps.transport.request({
          method: 'PUT',
          path: '/v1/condo/recovery',
          body: { authHash: sealed.authHash, blob: sealed.blob, ...(currentAuth !== null && { currentAuth }) },
          token: cfg.token,
          keyId,
          accept: [204],
        });
      } catch (e) {
        if (e instanceof SyncTransientError) {
          uncertain = true;
          throw new UserError(OFFLINE_TEXT);
        }
        if (e instanceof SyncApiError && e.status === 403) {
          if (e.code === 'recovery_not_reset_device') throw new UserError(RECOVERY_NOT_RESET_TEXT);
          // Repetir um pedido já aplicado dá 204; um 403 depois de uma falha sem resposta é outra coisa (o código mudou).
          if (uncertain) throw new UserError(RECOVERY_UNCERTAIN_TEXT);
          throw new UserError(currentAuth !== null ? RECOVERY_WRONG_CURRENT_TEXT : RECOVERY_NEED_CURRENT_TEXT);
        }
        return transportFailure(e);
      }
      done = true;
      await recordAudit(session, cfg, currentAuth !== null ? 'recovery-changed' : 'recovery-created');
    },
  };
}

/**
 * Entrada com o código de recuperação, em dois tempos. O condomínio nunca fica sem código, e nada é consumido antes do "Anotei":
 * 1. `planRecoveryJoin` pede o blob atual (`POST /v1/recovery/open`, que não consome nada), abre M, confere condomínio,
 *    servidor e `keyId`, monta o código NOVO (R′) e o blob novo, e deixa o código na tela.
 * 2. Com o "Anotei", `proceed` faz o claim levando `newAuthHash` e `newBlob`: numa transação o servidor consome R, grava R′
 *    com o blob e cria este aparelho. O claim é idempotente, então repetir depois de uma resposta perdida dá o mesmo sucesso.
 *    Só então o PIN é aceito (o prazo de 8 min começa aqui).
 */
export interface RecoveryPlan {
  /** Código novo para anotar ou imprimir. Vazio depois de `proceed` (não fica na memória). */
  readonly newCode: string;
  /** O claim já foi feito: o código antigo não vale mais. */
  readonly claimed: boolean;
  /** O claim foi enviado (com ou sem resposta): o servidor pode ter consumido o código. */
  readonly attempted: boolean;
  /** Consome o código usado e grava o novo. Repetir é seguro. */
  proceed(): Promise<JoinReceived>;
  /**
   * Desiste: solta tudo. Antes de qualquer claim não fala com o servidor. Se o claim passou, tira este aparelho do servidor.
   * Se foi enviado sem resposta, repete o claim (idempotente) só para poder tirar o aparelho: o código novo anotado vale.
   */
  abandon(): Promise<void>;
}

export async function planRecoveryJoin(db: Db, deps: JoinDeps, args: { codeText: string; withData?: boolean }): Promise<RecoveryPlan> {
  const header = await readStoredHeader(db);
  if (args.withData) {
    if (!header) throw new UserError('Este aparelho ainda não tem cofre.');
  } else if (header) {
    throw new UserError('Este aparelho já tem dados. Para entrar levando os dados, use Ajustes > Entrar num condomínio.');
  }
  const secret = parseRecoveryCode(args.codeText);
  if (!secret) throw new UserError(RECOVERY_INVALID_TEXT);

  const keys = await deriveRecoveryKeys(secret, 'decrypt').finally(() => secret.fill(0));
  const authB64 = toBase64Url(keys.auth);
  const refused = { notFound: CLAIM_REFUSED_TEXT, rateLimited: 'Muitas tentativas. Aguarde um pouco e tente de novo.' };

  // 1. Abre o código (não consome nada).
  let opened: RecoveryOpen | null;
  try {
    opened = parseRecoveryOpen((await deps.transport.request({ method: 'POST', path: '/v1/recovery/open', body: { auth: authB64 } })).body);
  } catch (e) {
    keys.auth.fill(0);
    return transportFailure(e, refused);
  }
  if (!opened) {
    keys.auth.fill(0);
    throw new UserError('Resposta inesperada do servidor.');
  }
  const info = opened;

  /** Abre o blob (quem chama zera `m`) e confere condomínio, servidor e `keyId` contra o que o servidor disse. */
  async function open(): Promise<PairingPayload | null> {
    const plain = await openRecoveryBlob(keys.wrap, info.condoId, info.blob);
    const payload = plain ? parsePairingPayload(plain) : null;
    plain?.fill(0);
    if (!payload) return null;
    const id = await keyIdOfMaster(payload.m);
    if (payload.condoId !== info.condoId || payload.apiOrigin !== deps.origin || !sameBytes(id, info.keyId)) {
      payload.m.fill(0);
      return null;
    }
    return payload;
  }

  // 2. Código novo (R′) e o blob dele, com o mesmo M.
  const first = await open();
  if (!first) {
    keys.auth.fill(0);
    throw new UserError(MISMATCH_TEXT);
  }
  const fresh = randomBytes(16);
  let code = formatRecoveryCode(fresh);
  const next = await deriveRecoveryKeys(fresh, 'encrypt').finally(() => fresh.fill(0));
  const newHash = toBase64Url(await sha256(next.auth));
  next.auth.fill(0);
  let newBlob: string;
  try {
    const payload = encodePairingPayload({ m: first.m, condoId: info.condoId, apiOrigin: deps.origin });
    try {
      const blob = await sealRecoveryBlob(next.wrap, info.condoId, payload);
      if (blob.length > PAIRING_BLOB_MAX_BYTES) throw new UserError('Não foi possível criar o código.');
      newBlob = toBase64(blob);
    } finally {
      payload.fill(0);
    }
  } finally {
    first.m.fill(0);
  }

  const tokenBytes = randomBytes(32);
  const token = toBase64Url(tokenBytes);
  const tokenHash = toBase64Url(await sha256(tokenBytes));
  tokenBytes.fill(0);

  let claim: RecoveryClaim | null = null;
  let handedOff = false;
  let attempted = false;
  let live = true;
  let jseq: number | null = null;
  const wipe = (): void => {
    keys.auth.fill(0);
    code = '';
  };

  const leaveServer = (): Promise<void> =>
    deps.transport.request({ method: 'DELETE', path: '/v1/devices/me', token, accept: [204] }).then(
      () => undefined,
      () => undefined,
    );

  async function doClaim(): Promise<RecoveryClaim> {
    attempted = true;
    try {
      const res = await deps.transport.request({
        method: 'POST',
        path: '/v1/recovery/claim',
        body: { auth: authB64, tokenHash, newAuthHash: newHash, newBlob },
      });
      jseq = res.jseq;
      const parsed = parseRecoveryClaim(res.body);
      if (!parsed || parsed.condoId !== info.condoId || !sameBytes(parsed.keyId, info.keyId)) throw new UserError('Resposta inesperada do servidor.');
      return parsed;
    } catch (e) {
      if (e instanceof UserError) throw e;
      return transportFailure(e, refused);
    }
  }

  return {
    get newCode() {
      return code;
    },
    get claimed() {
      return claim !== null;
    },
    get attempted() {
      return attempted;
    },
    async abandon() {
      if (handedOff || !live) return; // quem desiste agora é o JoinReceived (`discard`)
      live = false;
      try {
        if (claim) await leaveServer(); // o aparelho órfão sai do servidor
        else if (attempted) {
          // Sem resposta: pode ter passado. O claim é idempotente; se der certo, o aparelho criado sai.
          try {
            claim = await doClaim();
            await leaveServer();
          } catch {
            // sem rede ou código ainda não usado: nada a desfazer
          }
        }
      } finally {
        wipe();
      }
    },
    async proceed() {
      if (!live) throw new UserError('Esta entrada foi cancelada.');
      claim ??= await doClaim();
      const c = claim;
      const received = await joinReceived({
        db,
        deps,
        withData: args.withData === true,
        token,
        deviceId: c.deviceId,
        condoId: c.condoId,
        epoch: c.epoch,
        jseq,
        pendingAudit: { type: 'recovery-created', at: (deps.now ?? (() => new Date()))().toISOString() },
        open,
        live: () => live,
        leaveServer,
        release: () => {
          live = false;
          keys.auth.fill(0);
        },
      });
      handedOff = true;
      wipe(); // o código novo já foi anotado e está no servidor: sai da memória
      return received;
    },
  };
}

/**
 * Remove um aparelho usando o código de recuperação (limite diário esgotado). Não consome o código.
 * O código fica só na memória desta chamada.
 */
export async function revokeWithRecoveryCode(session: Session, deps: SetupDeps, args: { codeText: string; deviceId: string; targetLabel?: string }): Promise<void> {
  const auth = await authOfCode(args.codeText);
  if (auth === null) throw new UserError(RECOVERY_INVALID_TEXT);
  const cfg = await activeConfig(session, deps);
  const already = await wasRevoked(session, deps, args.deviceId);
  try {
    await deps.transport.request({ method: 'POST', path: '/v1/recovery/revoke', body: { auth, deviceId: args.deviceId }, accept: [204] });
  } catch (e) {
    return transportFailure(e, { notFound: 'Código inválido ou aparelho não encontrado.', rateLimited: 'Muitas tentativas. Aguarde um pouco e tente de novo.' });
  }
  if (already) return;
  await recordAudit(session, cfg, 'device-revoked', { id: args.deviceId, ...(args.targetLabel !== undefined && { label: args.targetLabel }) });
}
