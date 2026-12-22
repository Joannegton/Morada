import { confirmationMac, derivePairingKeys, sha256 } from '../crypto/keys';
import { sealPairingBlob } from '../crypto/pairing';
import { randomBytes } from '../crypto/vault';
import { SyncApiError, UserError } from '../errors';
import { toBase64, toBase64Url } from '../domain/base64url';
import { confirmationCode, confirmationMatches, normalizeConfirmationInput } from '../domain/pairing-confirm';
import { buildPairingQr } from '../domain/pairing-qr';
import { condoShortId, encodePairingPayload, parsePairingStatus, PAIRING_BLOB_MAX_BYTES, type PairingStatus } from '../domain/pairing-wire';
import { isObject } from '../domain/sync-wire';
import type { Session } from './session';
import { recordAudit } from './sync-devices';
import { transportFailure } from './sync-errors';
import { readSyncConfig } from './sync-store';
import type { SetupDeps } from './sync-setup';
import type { ApiRequest } from './sync-transport';

/**
 * Aparelho A (já sincronizado) adicionando outro (docs/arquitetura-sync.md, 3.5, passos 1, 2, 4 e 6).
 *
 * Regra de segurança central: o `confirm` só sai depois de A conferir LOCALMENTE o código que o porteiro digitou
 * para o `deviceId` e o `tokenHash` que o servidor informou. Timeout ou falha de rede nunca confirma "às cegas": o
 * reenvio (`retryConfirm`) repete exatamente os mesmos valores já conferidos, e qualquer nova digitação confere de novo.
 *
 * Nada aqui é gravado: o pareamento vive na memória (vale 5 min). Se A bloquear ou recarregar, o servidor expira o
 * pareamento e revoga o aparelho que o reivindicou; ao bloquear, A ainda avisa o servidor (`abandon`). S, Kc e o
 * código digitado nunca vão para log nem para o IndexedDB. O código de 6 dígitos vai ao servidor no `confirm` (formato
 * validado lá), mas o servidor não o confere nem o guarda.
 */

export type HostState = 'waiting' | 'claimed' | 'confirmed' | 'expired';

/**
 * - `mismatch`: o código não confere.
 * - `locked`: 3 códigos errados; o pareamento foi cancelado (o aparelho pendente foi revogado).
 * - `already-confirmed`: o servidor já tinha esse aparelho como confirmado (não é uma conferência nova).
 */
export type ConfirmOutcome = { ok: true } | { ok: false; reason: 'mismatch' | 'locked' | 'already-confirmed' };

export const MISMATCH_TEXT = 'Código não confere. Toque em Não fui eu se não reconhece o aparelho.';
export const LOCKED_TEXT = 'Código errado 3 vezes. Por segurança, o pareamento foi cancelado e o aparelho novo foi recusado. Gere outro QR.';
export const ALREADY_CONFIRMED_TEXT = 'Este aparelho já tinha sido confirmado.';
export const CONFIRMED_NOT_REJECTABLE_TEXT = 'O aparelho já foi adicionado. Para tirá-lo, use Remover aparelho.';
const MAX_MISMATCHES = 3;

export interface PairingHost {
  /** Texto do QR (contém S: só para desenhar e, se preciso, mostrar como texto). */
  readonly qr: string;
  /** Quando o servidor diz que o pareamento vence (ms desde 1970). */
  readonly expiresAt: number;
  /** Identificador curto do condomínio (`AB12-CD34`), para comparar com o que B mostra. */
  readonly condoLabel: string;
  /** Pergunta ao servidor em que pé está (pareamento que sumiu conta como vencido). */
  poll(): Promise<HostState>;
  /** Confere o código digitado e, só se bater, confirma. Lança UserError em falha de rede (veja `canRetry`). */
  confirm(typed: string): Promise<ConfirmOutcome>;
  /** Há uma confirmação já conferida esperando reenvio? */
  canRetry(): boolean;
  /** Reenvia exatamente a confirmação já conferida. Sem ela, lança sem tocar na rede. */
  retryConfirm(): Promise<void>;
  /** "Não fui eu" (ou cancelar): revoga o aparelho pendente e apaga o pareamento. Repetir não faz nada. */
  reject(): Promise<void>;
  /** Cancela sem esperar resposta (bloqueio da sessão). Não faz nada se o pareamento já terminou. */
  abandon(): void;
}

/**
 * Cria o pareamento: confere o PIN, cifra M (e `condoId`/`apiOrigin`) com `Kp` e registra no servidor. O M em bytes
 * existe só aqui dentro e é zerado assim que entra no blob (o JavaScript não garante apagar a memória de verdade).
 */
export async function startPairing(session: Session, deps: SetupDeps, args: { pin: string }): Promise<PairingHost> {
  const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
  if (!cfg) throw new UserError('A sincronização não está ligada.');
  if (cfg.suspension) throw new UserError('A sincronização está suspensa neste aparelho.');
  if (cfg.apiOrigin !== deps.origin) throw new UserError('Este aparelho aponta para outro servidor.');

  const hostDeviceId = cfg.deviceId;
  const pairingId = crypto.randomUUID();
  const secret = randomBytes(32);
  const m = await session.masterForPairing(args.pin); // confere o PIN (WrongPinError)
  let qr: string;
  let expiresAt: number;
  let confirmKey: CryptoKey;
  try {
    const keys = await derivePairingKeys(secret, 'encrypt');
    confirmKey = keys.confirm;
    let authHash: Uint8Array;
    let blob: Uint8Array;
    try {
      const payload = encodePairingPayload({ m, condoId: cfg.condoId, apiOrigin: cfg.apiOrigin });
      m.fill(0); // M já está dentro de `payload`; este é o único outro lugar onde ele vive
      try {
        blob = await sealPairingBlob(keys.wrap, pairingId, payload);
      } finally {
        payload.fill(0);
      }
      authHash = await sha256(keys.auth);
    } finally {
      keys.auth.fill(0);
    }
    if (blob.length > PAIRING_BLOB_MAX_BYTES) throw new UserError('Não foi possível criar o pareamento.');
    try {
      const res = await deps.transport.request({
        method: 'POST',
        path: '/v1/pairings',
        body: { pairingId, authHash: toBase64Url(authHash), blob: toBase64(blob) },
        token: cfg.token,
        accept: [201],
      });
      const at = isObject(res.body) && typeof res.body.expiresAt === 'string' ? Date.parse(res.body.expiresAt) : NaN;
      expiresAt = Number.isFinite(at) ? at : (deps.now ?? (() => new Date()))().getTime() + 5 * 60_000;
    } catch (e) {
      return transportFailure(e, { rateLimited: 'Já há pareamentos abertos demais ou o limite de hoje acabou. Tente mais tarde.' });
    }
    qr = buildPairingQr(cfg.apiOrigin, pairingId, secret);
  } finally {
    m.fill(0);
    secret.fill(0);
  }

  let verified: { deviceId: string; tokenHash: string; code: string } | null = null;
  let mismatches = 0;
  /** Terminou (confirmado ou cancelado): `reject` e `abandon` não fazem mais nada. */
  let closed = false;
  let offDispose: () => void = () => undefined;
  const close = (): void => {
    closed = true;
    offDispose(); // o gancho de bloqueio não é mais necessário
  };

  const call = (req: ApiRequest) => deps.transport.request({ token: cfg.token, ...req });
  const rejectPath = `/v1/pairings/${pairingId}/reject`;

  /** 404 aqui quer dizer que o pareamento não existe mais (vencido, removido, já rejeitado). */
  async function fetchStatus(): Promise<PairingStatus> {
    let st: PairingStatus | null;
    try {
      st = parsePairingStatus((await call({ method: 'GET', path: `/v1/pairings/${pairingId}` })).body);
    } catch (e) {
      if (e instanceof SyncApiError && e.status === 404) return { status: 'expired' };
      return transportFailure(e);
    }
    if (!st) throw new UserError('Resposta inesperada do servidor.');
    return st;
  }

  async function poll(): Promise<HostState> {
    const st = await fetchStatus();
    // O que foi conferido só vale para o mesmo aparelho; se o servidor passou a informar outro (ou o fim), descarta.
    if (verified && !(st.status === 'claimed' && st.deviceId === verified.deviceId && st.tokenHashText === verified.tokenHash)) verified = null;
    if (st.status === 'confirmed' || st.status === 'expired') close();
    return st.status;
  }

  async function sendVerified(): Promise<void> {
    const v = verified;
    if (!v) throw new UserError('Digite o código que aparece no aparelho novo.');
    try {
      await call({
        method: 'POST',
        path: `/v1/pairings/${pairingId}/confirm`,
        body: { code: v.code, deviceId: v.deviceId, tokenHash: v.tokenHash },
        accept: [204],
      });
    } catch (e) {
      if (e instanceof SyncApiError && e.status === 404) {
        verified = null;
        // O servidor pode já ter processado um envio anterior cuja resposta se perdeu.
        if ((await poll().catch(() => null)) === 'confirmed') return;
        throw new UserError('Este pareamento venceu ou já foi usado. Gere outro QR.');
      }
      return transportFailure(e, { rateLimited: 'Limite de aparelhos novos por dia atingido. Tente amanhã.' });
    }
    verified = null;
    close();
    await recordAudit(session, { deviceId: hostDeviceId }, 'device-added', { id: v.deviceId }); // o par cifrado do evento do servidor (4.9)
  }

  const host: PairingHost = {
    qr,
    expiresAt,
    condoLabel: condoShortId(cfg.condoId),
    poll,
    canRetry: () => verified !== null,
    retryConfirm: sendVerified,
    async confirm(typed) {
      verified = null; // cada conferência começa do zero
      const code = normalizeConfirmationInput(typed);
      if (code === null) throw new UserError('Digite os 6 dígitos que aparecem no aparelho novo.');
      const st = await fetchStatus();
      if (st.status === 'confirmed') {
        close();
        return { ok: false, reason: 'already-confirmed' };
      }
      if (st.status !== 'claimed') throw new UserError(st.status === 'expired' ? 'O pareamento venceu. Gere outro QR.' : 'Nenhum aparelho novo chegou ainda.');
      const mac = await confirmationMac(confirmKey, pairingId, st.tokenHash, st.deviceId);
      if (!confirmationMatches(mac, code)) {
        mismatches++;
        if (mismatches >= MAX_MISMATCHES) {
          close();
          await call({ method: 'POST', path: rejectPath, accept: [204] }).catch(() => undefined); // melhor esforço: o servidor expira o resto
          return { ok: false, reason: 'locked' };
        }
        return { ok: false, reason: 'mismatch' };
      }
      verified = { deviceId: st.deviceId, tokenHash: st.tokenHashText, code: confirmationCode(mac) };
      await sendVerified();
      return { ok: true };
    },
    async reject() {
      if (closed) return;
      verified = null;
      const st = await fetchStatus();
      if (st.status === 'confirmed') {
        close();
        throw new UserError(CONFIRMED_NOT_REJECTABLE_TEXT);
      }
      try {
        await call({ method: 'POST', path: rejectPath, accept: [204] });
      } catch (e) {
        if (!(e instanceof SyncApiError && e.status === 404)) return transportFailure(e); // 404: já não existe, objetivo cumprido
      }
      close();
    },
    abandon() {
      if (closed) return;
      close();
      verified = null;
      void deps.transport.request({ method: 'POST', path: rejectPath, token: cfg.token, accept: [204], detached: true }).catch(() => undefined);
    },
  };
  offDispose = session.onDispose(() => host.abandon());
  return host;
}
