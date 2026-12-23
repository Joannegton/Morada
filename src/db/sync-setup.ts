import { decryptJson, encryptJson, randomBytes } from '../crypto/vault';
import { sha256 } from '../crypto/keys';
import { SyncApiError, SyncAuthError, SyncRateLimitedError, SyncTransientError, UserError } from '../errors';
import { toBase64, toBase64Url } from '../domain/base64url';
import type { SyncConfig } from '../domain/sync-config';
import { SYNC_PIN_MESSAGE, syncPinProblem } from '../domain/sync-pin';
import { UUID_RE } from '../domain/uuid';
import { isEpoch, isObject } from '../domain/sync-wire';
import { ROTATION_BLOCKS_TEXT, ROTATION_LEAVE_TEXT } from '../domain/rotation';
import { UnreadableRecordsError } from './rekey';
import type { Db, StoredRecord } from './database';
import type { Session } from './session';
import type { SyncHost } from './sync-host';
import { activateLocal, clearLocalSync, loadEntries, type ActivationReport } from './sync-local';
import { hasPendingRotation, readPendingSeen, readSyncConfig, samePendingSeen, sealSyncConfig, type PendingSeen } from './sync-store';
import type { SyncTransport } from './sync-transport';

/**
 * Ligar, sair e recadastrar a sincronização (docs/arquitetura-sync.md, seções 3 e 4.2). O código de ativação vem da
 * CLI do servidor. O PIN precisa de 8 dígitos ou mais: o servidor guarda blobs cifrados e um PIN curto cairia por
 * força bruta se o banco vazasse.
 */


export interface SetupDeps {
  transport: SyncTransport;
  origin: string;
  now?: () => Date;
}

/** O Sair normal falhou por falta de conexão: só então a tela oferece sair só neste aparelho. */
export class LeaveOfflineError extends UserError {}

const textOf = (e: unknown): never => {
  if (e instanceof SyncRateLimitedError) throw new UserError('Muitas tentativas. Aguarde um pouco e tente de novo.');
  if (e instanceof SyncTransientError) throw new UserError('Sem conexão com o servidor. Tente de novo.');
  if (e instanceof SyncApiError) {
    if (e.status === 404) throw new UserError('Código inválido, vencido ou já usado.');
    if (e.status === 409) throw new UserError('Ainda há aparelhos ativos. Peça ao administrador para removê-los.');
    throw new UserError('O servidor recusou o pedido.');
  }
  if (e instanceof SyncAuthError) throw new UserError('O servidor não reconheceu este aparelho.');
  throw e;
};

interface PendingActivation {
  v: 1;
  code: string;
  token: string;
  tokenHash: string;
  keyId: string;
}

const PENDING_CONTEXT = 'pending-activation';

async function sealPending(dataKey: CryptoKey, p: PendingActivation): Promise<StoredRecord> {
  return { id: PENDING_CONTEXT, ...(await encryptJson(dataKey, p, PENDING_CONTEXT)) };
}

/** Tentativa de ativação interrompida, ou null (ausente, ilegível — por exemplo de antes de uma troca de M — ou inválida). */
export async function readPendingActivation(db: Db, dataKey: CryptoKey): Promise<PendingActivation | null> {
  const rec = (await db.get('meta', 'pending-activation')) as StoredRecord | undefined;
  if (!rec) return null;
  try {
    const v = await decryptJson<unknown>(dataKey, rec, PENDING_CONTEXT);
    if (!isObject(v) || v.v !== 1 || [v.code, v.token, v.tokenHash, v.keyId].some((x) => typeof x !== 'string')) return null;
    return { v: 1, code: v.code as string, token: v.token as string, tokenHash: v.tokenHash as string, keyId: v.keyId as string };
  } catch {
    return null;
  }
}

const clearPendingActivation = (h: SyncHost): Promise<void> =>
  h.write(['meta'], (tx, add) => {
    add(tx.objectStore('meta').delete('pending-activation'));
  });

async function newCredentials(keyId: Uint8Array): Promise<{ token: string; tokenHash: string; keyId: string }> {
  const raw = randomBytes(32);
  return { token: toBase64Url(raw), tokenHash: toBase64Url(await sha256(raw)), keyId: toBase64Url(keyId) };
}

/** Rótulo do aparelho, cifrado com a chave de dados (o servidor não lê). Melhor esforço: falha não desfaz nada. */
export async function sendLabel(session: { syncKeys(): { data: CryptoKey; keyId: Uint8Array } }, deps: SetupDeps, cfg: SyncConfig): Promise<void> {
  try {
    const keys = session.syncKeys();
    const iv = randomBytes(12);
    const plain = new TextEncoder().encode(`Aparelho ${cfg.deviceId.slice(0, 4)}`);
    const aad = new TextEncoder().encode(`device-label:v1:${cfg.condoId}:${cfg.deviceId}`);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, keys.data, plain));
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv, 0);
    out.set(ct, iv.length);
    await deps.transport.request({
      method: 'PUT',
      path: '/v1/devices/me',
      body: { label: toBase64(out) },
      token: cfg.token,
      keyId: toBase64Url(keys.keyId),
    });
  } catch {
    // o rótulo é só conforto
  }
}

/** Quanto falta para poder ligar (mensagem para o porteiro) ou null se já dá. Não consulta a rede. */
export async function activationBlocker(session: Session, pin: string): Promise<string | null> {
  if (syncPinProblem(pin)) return `${SYNC_PIN_MESSAGE} Troque o PIN em Ajustes.`;
  if (session.vaultVersion === 1 || !session.canSync) return 'Atualize o cofre antes de sincronizar.';
  if (session.unreadableCount > 0 || (await session.migrationBlock())) return 'Repare os registros corrompidos antes de sincronizar.';
  if (session.syncEnabled) return 'A sincronização já está ligada.';
  return null;
}

/**
 * Liga a sincronização: M local novo (o M de um backup v2 antigo nunca vira o M do condomínio), cria o condomínio com o
 * código da CLI e marca tudo para enviar. Quem chama roda `engine.syncNow({manual:true})` em seguida.
 */
export async function activateSync(session: Session, deps: SetupDeps, args: { code: string; pin: string }): Promise<ActivationReport> {
  const code = args.code.trim();
  if (code.length === 0 || code.length > 64) throw new UserError('Digite o código de ativação.');
  const blocker = await activationBlocker(session, args.pin);
  if (blocker) throw new UserError(blocker);
  // Ativação interrompida (a resposta do servidor se perdeu depois de ele criar o condomínio): repete o MESMO pedido
  // (mesmo token) com o mesmo código; o servidor responde igual, sem criar outro nem consumir outro código.
  const stored = await session.runSync((h) => readPendingActivation(h.db, h.dataKey));
  let cred: { token: string; tokenHash: string; keyId: string };
  if (stored && stored.code === code && stored.keyId === toBase64Url(session.syncKeys().keyId)) {
    const check = await session.checkPin(args.pin);
    if (!check.ok) throw new UserError('Senha incorreta.');
    cred = stored;
  } else {
    await session.renewLocalMaster(args.pin); // confere o PIN; nada de M antigo no condomínio
    cred = await newCredentials(session.syncKeys().keyId);
    // Guardado (cifrado) ANTES do pedido: se a resposta se perder, a próxima tentativa repete este mesmo token.
    await session.runSync(async (h) => {
      const sealed = await sealPending(h.dataKey, { v: 1, code, ...cred });
      await h.write(['meta'], (tx, add) => {
        add(tx.objectStore('meta').put(sealed, 'pending-activation'));
      });
    });
  }
  let body: unknown;
  try {
    body = (await deps.transport.request({
      method: 'POST',
      path: '/v1/condos',
      body: { enrollCode: code, keyId: cred.keyId, tokenHash: cred.tokenHash },
      accept: [201],
    })).body;
  } catch (e) {
    // Código recusado de verdade: a tentativa guardada não serve mais. Falha de rede: fica, para repetir.
    if (e instanceof SyncApiError) await session.runSync(clearPendingActivation).catch(() => undefined);
    return textOf(e);
  }
  if (!isObject(body) || typeof body.condoId !== 'string' || !UUID_RE.test(body.condoId) || typeof body.deviceId !== 'string' || !UUID_RE.test(body.deviceId) || !isEpoch(body.epoch)) {
    throw new UserError('Resposta inesperada do servidor.');
  }
  const cfg: SyncConfig = {
    v: 1,
    condoId: body.condoId,
    deviceId: body.deviceId,
    token: cred.token,
    epoch: body.epoch,
    cursor: 0,
    jseq: 0,
    apiOrigin: deps.origin,
    suspicious: 0,
  };
  const report = await session.runSync((h) => activateLocal(h, cfg, (deps.now ?? (() => new Date()))()));
  await sendLabel(session, deps, cfg);
  return report;
}

/**
 * Recadastro depois de o servidor ser restaurado (`403 revoked reason=restore`): código `reenroll` da CLI, token novo,
 * mesmos dados locais. Zera revs e cursor e marca tudo para reenviar; o resync completo faz o resto.
 */
export async function reenrollSync(session: Session, deps: SetupDeps, args: { code: string }): Promise<void> {
  const code = args.code.trim();
  if (code.length === 0 || code.length > 64) throw new UserError('Digite o código de recadastro.');
  const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
  if (!cfg || cfg.suspension?.reason !== 'restore') throw new UserError('Este aparelho não precisa de recadastro.');
  const keys = session.syncKeys();
  const cred = await newCredentials(keys.keyId);
  let body: unknown;
  try {
    body = (await deps.transport.request({
      method: 'POST',
      path: `/v1/condos/${cfg.condoId}/reenroll`,
      body: { code, keyId: cred.keyId, tokenHash: cred.tokenHash },
      accept: [201],
    })).body;
  } catch (e) {
    return textOf(e);
  }
  if (!isObject(body) || typeof body.deviceId !== 'string' || !UUID_RE.test(body.deviceId) || !isEpoch(body.epoch)) {
    throw new UserError('Resposta inesperada do servidor.');
  }
  const { deviceId, epoch } = body;
  await session.runSync(async (h) => {
    const cur = await readSyncConfig(h.db, h.dataKey);
    if (!cur) throw new UserError('A sincronização foi desligada.');
    const next: SyncConfig = { ...cur, deviceId, token: cred.token, epoch, cursor: 0, jseq: 0, resync: true };
    delete next.suspension;
    const sealed = await sealSyncConfig(h.dataKey, next);
    const entries = await loadEntries(h);
    await h.write(['meta', 'sync'], (tx, add) => {
      add(tx.objectStore('meta').put(sealed, 'sync-config'));
      const sync = tx.objectStore('sync');
      for (const [rid, e] of entries) {
        const { sent: _s, sentRev: _sr, ...rest } = e;
        void _s;
        void _sr;
        add(sync.put({ ...rest, rev: 0, dirty: true, gen: (e.gen ?? 0) + 1 }, rid));
      }
    });
  });
  const fresh = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
  if (fresh) await sendLabel(session, deps, fresh);
}

/**
 * Sair da sincronização com o PIN: avisa o servidor (sem conexão, não sai: o aparelho seguiria ativo lá), apaga só a
 * parte de sincronização daqui e troca o M local, para a chave antiga do condomínio não abrir mais nada.
 */
export async function leaveSync(session: Session, deps: SetupDeps, args: { pin: string }): Promise<{ renewal: RenewalResult }> {
  // Com troca de chave pendente, sair daqui tiraria M′ e o aparelho do servidor de uma vez: só "Sair só neste aparelho", com aviso.
  if (await session.hasPendingRotation()) throw new UserError(ROTATION_BLOCKS_TEXT);
  const check = await session.checkPin(args.pin);
  if (!check.ok) throw new UserError('Senha incorreta.');
  const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
  if (!cfg) throw new UserError('A sincronização não está ligada.');
  try {
    await deps.transport.request({
      method: 'DELETE',
      path: '/v1/devices/me',
      token: cfg.token,
      keyId: toBase64Url(session.syncKeys().keyId),
      accept: [204],
    });
  } catch (e) {
    // 401/403: o servidor já não reconhece o aparelho, então sair é só local.
    if (!(e instanceof SyncAuthError) && !(e instanceof SyncApiError && (e.status === 404 || e.status === 403 || e.status === 401))) {
      if (e instanceof SyncTransientError) throw new LeaveOfflineError('Sem conexão com o servidor. Tente de novo ou saia só neste aparelho.');
      return textOf(e);
    }
  }
  await session.runSync(async (h) => {
    // De novo, já na fila: uma troca preparada durante a chamada ao servidor não pode perder M′ junto com a configuração.
    if (await hasPendingRotation(h.db)) throw new UserError(ROTATION_BLOCKS_TEXT);
    await clearLocalSync(h, { renewMaster: true });
  });
  return { renewal: await applyPendingRenewal(session, args.pin) };
}

/**
 * Sair só neste aparelho, sem falar com o servidor (ele está fora do ar ou inalcançável). Exige o PIN; o aparelho
 * continua cadastrado lá até o administrador revogá-lo pela CLI.
 */
export async function leaveSyncLocalOnly(session: Session, args: { pin: string; discardRotation?: { seen: PendingSeen | null } }): Promise<{ renewal: RenewalResult }> {
  const check = await session.checkPin(args.pin);
  if (!check.ok) throw new UserError('Senha incorreta.');
  // Com troca de chave pendente M′ se perde ao sair: só com o aceite explícito (a tela mostra o aviso).
  if (args.discardRotation === undefined && (await session.hasPendingRotation())) throw new UserError(`Há uma troca de chave em andamento. ${ROTATION_LEAVE_TEXT} Confirme para sair mesmo assim.`);
  const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
  if (!cfg) throw new UserError('A sincronização não está ligada.');
  await session.runSync(async (h) => {
    // Relê o pendente já na fila: outra aba pode ter preparado ou enviado uma troca depois da conferência acima.
    const now = await readPendingSeen(h.db);
    if (args.discardRotation === undefined && now !== null) throw new UserError(ROTATION_BLOCKS_TEXT);
    if (args.discardRotation !== undefined && !samePendingSeen(args.discardRotation.seen, now)) {
      throw new UserError('A troca de chave mudou em outra janela. Confira e tente de novo.');
    }
    await clearLocalSync(h, { renewMaster: true });
  });
  return { renewal: await applyPendingRenewal(session, args.pin) };
}

/**
 * - `none`: nada pendente.
 * - `done`: M trocado e marca removida.
 * - `refused`: há sincronização válida (o M é o do condomínio; trocar quebraria os outros aparelhos). Nada foi feito.
 * - `blocked`: registros corrompidos impedem a troca; a marca fica e a tela de Ajustes oferece o reparo.
 */
export type RenewalResult = 'none' | 'done' | 'refused' | 'blocked';

/**
 * Troca o M local pendente (depois de sair ou de o servidor confirmar a remoção sem o PIN à mão). Roda ao desbloquear.
 * `dropUnreadable` só depois de o usuário baixar a cópia bruta dos registros corrompidos (tela de Ajustes).
 */
export async function applyPendingRenewal(session: Session, pin: string, opts: { dropUnreadable?: boolean } = {}): Promise<RenewalResult> {
  const state = await session.runSync(async (h) => ({
    pending: (await h.db.get('meta', 'master-renewal')) !== undefined,
    syncing: (await readSyncConfig(h.db, h.dataKey)) !== null,
  }));
  if (!state.pending) return 'none';
  // v4: só uma fechadura de administração troca o M (ID-058 define quem espera um administrador).
  if (state.syncing || !session.isAdminLock) return 'refused';
  try {
    await session.renewLocalMaster(pin, { dropUnreadable: opts.dropUnreadable === true });
  } catch (e) {
    if (e instanceof UnreadableRecordsError) return 'blocked';
    throw e;
  }
  await session.runSync((h) =>
    h.write(['meta'], (tx, add) => {
      add(tx.objectStore('meta').delete('master-renewal'));
    }),
  );
  return 'done';
}
