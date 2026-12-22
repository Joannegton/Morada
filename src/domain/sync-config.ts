import { isEpoch, isObject } from './sync-wire';
import type { GraceSeen } from './sync-rules';

/**
 * Configuração da sincronização deste aparelho (`meta['sync-config']`, cifrada). Contém o token: nunca em log.
 * Aqui só o formato e a validação, sem cripto nem banco.
 */

export type SuspendReason = 'auth' | 'restore' | 'jseq' | 'key-mismatch' | 'key-mismatch-epoch';

/** Primeira resposta 401/403 válida: guardada até a confirmação (3.8). */
export interface AuthFailure {
  status: 401 | 403;
  code: 'unauthorized' | 'revoked' | 'pending';
  reason: string | null;
  on: string | null;
}

export interface Suspension {
  reason: SuspendReason;
  /** ISO de quando suspendeu. */
  since: string;
  auth?: AuthFailure;
}

export interface SyncConfig {
  v: 1;
  condoId: string;
  deviceId: string;
  /** 32 bytes em base64url (43 caracteres). */
  token: string;
  epoch: string;
  /** Maior rev já aplicada neste aparelho. */
  cursor: number;
  /** Maior `jseq` do diário do servidor já visto (R3). */
  jseq: number;
  apiOrigin: string;
  /** Registros recusados ou ignorados por suspeita, desde que a sincronização foi ligada. */
  suspicious: number;
  /** Itens que o servidor recusou (cota, tamanho), à parte dos suspeitos. */
  refused?: number;
  suspension?: Suspension;
  retentionReductionSeen?: GraceSeen;
  autoLockIncreaseSeen?: GraceSeen;
  /** Falta fazer o resync completo (recadastro, servidor restaurado). */
  resync?: boolean;
  lastSyncAt?: string;
}

import { UUID_RE } from './uuid';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const REASONS: readonly string[] = ['auth', 'restore', 'jseq', 'key-mismatch', 'key-mismatch-epoch'];
const KEYS = [
  'v', 'condoId', 'deviceId', 'token', 'epoch', 'cursor', 'jseq', 'apiOrigin', 'suspicious', 'refused',
  'suspension', 'retentionReductionSeen', 'autoLockIncreaseSeen', 'resync', 'lastSyncAt',
];

const isIso = (v: unknown): v is string => typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v));
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function parseGrace(v: unknown): GraceSeen | null {
  if (!isObject(v) || !isIso(v.at) || typeof v.value !== 'number' || !Number.isInteger(v.value) || v.value < 0 || v.value > 100_000) return null;
  return { at: v.at, value: v.value };
}

function parseSuspension(v: unknown): Suspension | null {
  if (!isObject(v) || typeof v.reason !== 'string' || !REASONS.includes(v.reason) || !isIso(v.since)) return null;
  const out: Suspension = { reason: v.reason as SuspendReason, since: v.since };
  if (v.auth !== undefined) {
    const a = v.auth;
    if (!isObject(a) || (a.status !== 401 && a.status !== 403)) return null;
    if (a.code !== 'unauthorized' && a.code !== 'revoked' && a.code !== 'pending') return null;
    const reason = a.reason === null || typeof a.reason === 'string' ? a.reason : undefined;
    const on = a.on === null || typeof a.on === 'string' ? a.on : undefined;
    if (reason === undefined || on === undefined || (reason !== null && reason.length > 32) || (on !== null && on.length > 10)) return null;
    out.auth = { status: a.status, code: a.code, reason, on };
  }
  return out;
}

/** Validação estrita: qualquer desvio devolve null (o aparelho é tratado como sem sincronização). */
export function parseSyncConfig(raw: unknown): SyncConfig | null {
  if (!isObject(raw) || !Object.keys(raw).every((k) => KEYS.includes(k)) || raw.v !== 1) return null;
  const { condoId, deviceId, token, epoch, cursor, jseq, apiOrigin, suspicious } = raw;
  if (typeof condoId !== 'string' || !UUID_RE.test(condoId) || typeof deviceId !== 'string' || !UUID_RE.test(deviceId)) return null;
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || !isEpoch(epoch)) return null;
  if (!isCount(cursor) || !isCount(jseq) || !isCount(suspicious)) return null;
  if (typeof apiOrigin !== 'string' || !/^https:\/\/[\x21-\x7e]{1,193}$/.test(apiOrigin)) return null;
  const out: SyncConfig = { v: 1, condoId, deviceId, token, epoch, cursor, jseq, apiOrigin, suspicious };
  if (raw.refused !== undefined) {
    if (!isCount(raw.refused)) return null;
    out.refused = raw.refused;
  }
  if (raw.suspension !== undefined) {
    const s = parseSuspension(raw.suspension);
    if (!s) return null;
    out.suspension = s;
  }
  for (const f of ['retentionReductionSeen', 'autoLockIncreaseSeen'] as const) {
    if (raw[f] === undefined) continue;
    const g = parseGrace(raw[f]);
    if (!g) return null;
    out[f] = g;
  }
  if (raw.resync !== undefined) {
    if (raw.resync !== true) return null;
    out.resync = true;
  }
  if (raw.lastSyncAt !== undefined) {
    if (!isIso(raw.lastSyncAt)) return null;
    out.lastSyncAt = raw.lastSyncAt;
  }
  return out;
}

/** Marca de que o servidor removeu este aparelho (mostrada depois que a configuração foi limpa). Sem dado pessoal. */
export interface RemovedNotice {
  reason: string | null;
  on: string | null;
  code: 'unauthorized' | 'revoked' | 'pending';
}

export function parseRemovedNotice(raw: unknown): RemovedNotice | null {
  if (!isObject(raw) || !Object.keys(raw).every((k) => ['reason', 'on', 'code'].includes(k))) return null;
  if (raw.reason !== null && (typeof raw.reason !== 'string' || raw.reason.length > 32)) return null;
  if (raw.on !== null && (typeof raw.on !== 'string' || raw.on.length > 10)) return null;
  if (raw.code !== 'unauthorized' && raw.code !== 'revoked' && raw.code !== 'pending') return null;
  return { reason: raw.reason, on: raw.on, code: raw.code };
}
