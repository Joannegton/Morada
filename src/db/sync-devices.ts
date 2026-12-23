import { SyncApiError, SyncRateLimitedError, UserError } from '../errors';
import { toBase64Url } from '../domain/base64url';
import {
  defaultDeviceLabel,
  pairSecurityEvents,
  parseDevices,
  parseSecurityEvents,
  SECURITY_EVENTS_PAGE,
  type ListedDevice,
  type PairedEvent,
  type SecurityEvent,
} from '../domain/security';
import type { AuditEvent } from '../domain/types';
import type { PendingAudit, SyncConfig } from '../domain/sync-config';
import type { Session } from './session';
import { transportFailure } from './sync-errors';
import type { SetupDeps } from './sync-setup';
import { readSyncConfig, sealSyncConfig } from './sync-store';

/**
 * Aparelhos do condomínio e eventos de segurança (docs/arquitetura-sync.md, 3.8, 4.9 e 10.9). O servidor só guarda o
 * rótulo cifrado; quem o abre é este aparelho, com a chave de dados. Nada daqui é gravado, exceto a auditoria cifrada
 * (`recordAudit`), que é o "par" do evento que o servidor registra.
 */

export const REVOKE_LIMIT_TEXT = 'Limite de remoções de hoje atingido. Use o código de recuperação para remover mais.';

/** O servidor recusou a remoção por já terem sido feitas 2 hoje: a tela oferece o código de recuperação. */
export class RevokeLimitError extends UserError {
  constructor() {
    super(REVOKE_LIMIT_TEXT);
    this.name = 'RevokeLimitError';
  }
}

export interface DeviceInfo extends ListedDevice {
  /** Rótulo já aberto, ou "Aparelho a1b2". */
  label: string;
}

export async function activeConfig(session: Session, deps: SetupDeps): Promise<SyncConfig> {
  const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
  if (!cfg) throw new UserError('A sincronização não está ligada.');
  if (cfg.suspension) throw new UserError('A sincronização está suspensa neste aparelho.');
  if (cfg.apiOrigin !== deps.origin) throw new UserError('Este aparelho aponta para outro servidor.');
  return cfg;
}

const keyIdOf = (session: Session): string => toBase64Url(session.syncKeys().keyId);

/** Abre o rótulo (`iv(12) + texto + tag`, AAD `device-label:v1:<condoId>:<deviceId>`). null se não abrir ou não for texto simples. */
async function openLabel(dataKey: CryptoKey, condoId: string, d: ListedDevice): Promise<string | null> {
  const blob = d.labelBlob;
  if (!blob || blob.length < 12 + 16) return null;
  try {
    const aad = new TextEncoder().encode(`device-label:v1:${condoId}:${d.id}`);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: blob.slice(0, 12), additionalData: aad }, dataKey, blob.slice(12));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    // Sem controle nem formatação Unicode (inversão de texto, largura zero): o rótulo vem de quem tem M e não é de confiança.
    return text.length >= 1 && text.length <= 40 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ? text : null;
  } catch {
    return null;
  }
}

/** Rótulo deste aparelho, como o servidor o devolveu na última lista (para a auditoria). */
const ownLabels = new WeakMap<Session, string>();

/** `GET /v1/devices`: ativos primeiro, depois os removidos, com motivo e data; e se há código de recuperação (a palavra do servidor). */
export async function listDevices(session: Session, deps: SetupDeps): Promise<{ devices: DeviceInfo[]; hasRecovery: boolean }> {
  const cfg = await activeConfig(session, deps);
  let list: { devices: ListedDevice[]; hasRecovery: boolean } | null;
  try {
    list = parseDevices((await deps.transport.request({ method: 'GET', path: '/v1/devices', token: cfg.token, keyId: keyIdOf(session) })).body);
  } catch (e) {
    return transportFailure(e);
  }
  if (!list) throw new UserError('Resposta inesperada do servidor.');
  const { data } = session.syncKeys();
  const devices = await Promise.all(list.devices.map(async (d) => ({ ...d, label: (await openLabel(data, cfg.condoId, d)) ?? defaultDeviceLabel(d.id) })));
  const me = devices.find((d) => d.self);
  if (me) ownLabels.set(session, me.label);
  return { devices, hasRecovery: list.hasRecovery };
}

/**
 * Auditoria cifrada do que ESTE aparelho fez (4.9): o par do evento que o servidor grava, com os ids do aparelho que agiu
 * e do alvo (é por eles que o par é casado). Melhor esforço: se não gravar, a ação já valeu e o evento do servidor aparece
 * destacado como "sem registro do aparelho".
 */
export async function recordAudit(
  session: Session,
  cfg: Pick<SyncConfig, 'deviceId'>,
  type: string,
  target: { id?: string; label?: string } = {},
  at: string = new Date().toISOString(),
): Promise<boolean> {
  try {
    const event: AuditEvent = {
      type,
      at,
      by: session.operator,
      deviceLabel: ownLabels.get(session) ?? defaultDeviceLabel(cfg.deviceId),
      actorDeviceId: cfg.deviceId,
      ...(target.label !== undefined && { targetLabel: target.label.slice(0, 40) }),
      ...(target.id !== undefined && { targetDeviceId: target.id }),
    };
    await session.addAudit(event);
    return true;
  } catch {
    return false; // ver acima
  }
}

/** Troca (ou apaga, com `null`) a marca de auditoria pendente da configuração. Devolve a marca que havia. */
async function swapPendingAudit(session: Session, next: PendingAudit | null): Promise<{ cfg: SyncConfig; was: PendingAudit | undefined } | null> {
  return session.runSync(async (h) => {
    const cur = await readSyncConfig(h.db, h.dataKey);
    if (!cur) return null;
    const { pendingAudit: was, ...rest } = cur;
    const sealed = await sealSyncConfig(h.dataKey, next ? { ...rest, pendingAudit: next } : rest);
    await h.write(['meta'], (tx, add) => {
      add(tx.objectStore('meta').put(sealed, 'sync-config'));
    });
    return { cfg: cur, was };
  });
}

const flushing = new WeakMap<Session, Promise<void>>();

/**
 * Grava a auditoria que ficou marcada na configuração (entrada com o código) e apaga a marca. Roda quando há sessão.
 * Duas chamadas ao mesmo tempo gravam uma auditoria só: as chamadas de uma sessão andam em fila, e quem chega primeiro
 * TOMA a marca (apaga antes de gravar). Se a gravação falhar, a marca volta para a próxima sessão tentar.
 */
export function flushPendingAudit(session: Session): Promise<void> {
  const run = async (): Promise<void> => {
    const cfg = await session.runSync((h) => readSyncConfig(h.db, h.dataKey));
    if (!cfg?.pendingAudit) return;
    const taken = await swapPendingAudit(session, null);
    if (!taken?.was) return;
    if (!(await recordAudit(session, taken.cfg, taken.was.type, {}, taken.was.at))) return void (await swapPendingAudit(session, taken.was));
    const also = taken.was.also;
    if (also && !(await recordAudit(session, taken.cfg, also, {}, taken.was.at))) await swapPendingAudit(session, { type: also, at: taken.was.at }); // o primeiro já foi gravado: só o segundo volta
  };
  const next = (flushing.get(session) ?? Promise.resolve()).then(run, run);
  flushing.set(session, next.catch(() => undefined));
  return next;
}

/** Remove um aparelho (PIN do porteiro). Com o limite do dia esgotado lança `RevokeLimitError`. */
/** O aparelho já está removido? Remover de novo não gera evento no servidor, então também não deve gerar auditoria. */
export async function wasRevoked(session: Session, deps: SetupDeps, deviceId: string): Promise<boolean> {
  try {
    return (await listDevices(session, deps)).devices.some((d) => d.id === deviceId && d.revokedOn !== undefined);
  } catch {
    return false;
  }
}

export async function removeDevice(session: Session, deps: SetupDeps, args: { pin: string; deviceId: string; label?: string }): Promise<void> {
  const cfg = await activeConfig(session, deps);
  const check = await session.checkPin(args.pin);
  if (!check.ok) throw new UserError('Senha incorreta.');
  if (args.deviceId === cfg.deviceId) throw new UserError('Este é o aparelho que você está usando. Para sair, use Sair da sincronização.');
  const already = await wasRevoked(session, deps, args.deviceId);
  try {
    await deps.transport.request({ method: 'DELETE', path: `/v1/devices/${args.deviceId}`, token: cfg.token, keyId: keyIdOf(session), accept: [204] });
  } catch (e) {
    if (e instanceof SyncRateLimitedError && e.code === 'revoke_limit') throw new RevokeLimitError();
    if (e instanceof SyncApiError && e.status === 409) throw new UserError('Este é o aparelho que você está usando. Para sair, use Sair da sincronização.');
    return transportFailure(e, { notFound: 'Aparelho não encontrado.' });
  }
  if (!already) await recordAudit(session, cfg, 'device-revoked', { id: args.deviceId, ...(args.label !== undefined && { label: args.label }) });
}

export interface SecurityView {
  /** Mais novos primeiro. */
  items: PairedEvent[];
  /** Registros dos aparelhos sem evento no servidor. */
  orphans: AuditEvent[];
}

const MAX_PAGES = 25;

/** Eventos do servidor (paginados do mais novo ao mais antigo, por `before`) pareados com a auditoria cifrada dos aparelhos. */
export async function loadSecurity(session: Session, deps: SetupDeps): Promise<SecurityView> {
  const cfg = await activeConfig(session, deps);
  const events: SecurityEvent[] = [];
  let before: number | null = null;
  let complete = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    let batch: SecurityEvent[] | null;
    try {
      batch = parseSecurityEvents(
        (await deps.transport.request({ method: 'GET', path: '/v1/security-events', ...(before !== null && { query: { before } }), token: cfg.token, keyId: keyIdOf(session) })).body,
      );
    } catch (e) {
      return transportFailure(e);
    }
    if (!batch) throw new UserError('Resposta inesperada do servidor.');
    events.push(...batch);
    if (batch.length < SECURITY_EVENTS_PAGE) {
      complete = true;
      break;
    }
    before = batch[batch.length - 1]!.id; // o menor id da página: a próxima começa antes dele
  }
  const audits = await session.runSync((h) => h.audits());
  // Só vira "registro sem evento" a auditoria de um aparelho DESTE condomínio (a lista do servidor, com os removidos).
  const known = new Set((await listDevices(session, deps)).devices.map((d) => d.id));
  return pairSecurityEvents(events, [...audits.values()], { complete, knownDevices: known });
}
