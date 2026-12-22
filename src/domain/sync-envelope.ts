import { UUID_RE } from './uuid';
import { fromBase64Url } from './base64url';
import { canonicalJson } from './canonical';
import type { SyncedCondoSettings, SyncedContact } from './merge';
import { cleanText, LIMITS, normalizeBlock, normalizeUnit } from './packages';
import { parsePackage } from './package-parse';
import { normalizeUnitKeys } from './unit-list';
import { normalizeContactEntries, MAX_CONTACT_ENTRIES } from './contacts';
import { MIN_SYNC_RETENTION_DAYS, REPAIR_SIGNATURE_DETAIL, type AuditEvent, type PackageRecord } from './types';

export const CONDO_SETTINGS_ID = 'condo-settings';
export const MAX_LIVE_PLAINTEXT = 16 * 1024;
export const MAX_SIGNATURE_PLAINTEXT = 256 * 1024;
export const TOMBSTONE_PLAINTEXT = 256;
export const MAX_SIGNATURE_BYTES = 190_000;
/** Maior imagem aceita: o canvas de assinatura do app é 600x220. */
export const MAX_SIGNATURE_WIDTH = 1200;
export const MAX_SIGNATURE_HEIGHT = 600;
export const MAX_EVENTS = 100;
export const MAX_EXTRA_SIGNATURES = 20;
const MIN_CODE = 4;
const MIN_DATE = '2020-01-01T00:00:00.000Z';

/** Faixas de texto claro dos registros vivos (N1). */
export const LIVE_TIERS = [512, 1024, 2048, 4096, 8192, 16384];
export const isLiveLength = (n: number): boolean => LIVE_TIERS.includes(n) || (n % 16384 === 0 && n >= 16384 && n <= MAX_SIGNATURE_PLAINTEXT);

/** Menor faixa viva que comporta `needed` bytes de texto claro (já com os 4 do enquadramento); null se passar de 256 KiB. */
export function liveTierFor(needed: number): number | null {
  for (const t of LIVE_TIERS) if (needed <= t) return t;
  const t = Math.ceil(needed / 16384) * 16384;
  return t <= MAX_SIGNATURE_PLAINTEXT ? t : null;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SAFE_CODE = /^[A-Za-z0-9\-_.]+$/;
const AUDIT_TYPE = /^[a-z][a-z0-9-]{0,31}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const KINDS: readonly string[] = ['pkg', 'sig', 'contact', 'condo-settings', 'audit'];
const CLOSING: readonly string[] = ['entregue', 'devolvido', 'cancelado'];

export type EnvelopeKind = 'pkg' | 'sig' | 'contact' | 'condo-settings' | 'audit';

export type SyncItem =
  | { kind: 'pkg'; id: string; deviceId: string; body: PackageRecord }
  | { kind: 'sig'; id: string; deviceId: string; body: { png: string } }
  | { kind: 'contact'; id: string; deviceId: string; body: SyncedContact }
  | { kind: 'condo-settings'; id: string; deviceId: string; body: SyncedCondoSettings }
  | { kind: 'audit'; id: string; deviceId: string; body: AuditEvent }
  | { kind: 'tombstone'; tombstoneOf: 'pkg' | 'sig' | 'audit'; id: string; deviceId: string };

export type ParseResult = { ok: true; item: SyncItem } | { ok: false; reason: string };

const fail = (reason: string): ParseResult => ({ ok: false, reason });
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(o).every((k) => allowed.includes(k));

/** ISO canônico (YYYY-MM-DDTHH:mm:ss.sssZ), de 2020-01-01 a 9999. Sem anos estendidos. */
export const isSyncDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !ISO_RE.test(v) || v < MIN_DATE) return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v;
};
/** Texto já limpo, sem controles nem invisíveis (bidi, largura zero). */
const cleanStr = (v: unknown, max: number): v is string =>
  typeof v === 'string' && cleanText(v, max) === v && !/[\p{Cf}\p{Cc}]/u.test(v);

/** Chave que entra no HMAC do rid: `HMAC(kind:id)`. O HMAC fica na camada de cripto. */
export const ridInput = (kind: EnvelopeKind, id: string): string => `${kind}:${id}`;

/** Id de contato: `BLOCO|APTO`, só se já estiver normalizado. */
export function parseContactId(id: unknown): { block: string; unit: string } | null {
  if (typeof id !== 'string' || id.length > LIMITS.block + LIMITS.unit + 1) return null;
  const parts = id.split('|');
  if (parts.length !== 2) return null;
  const [block, unit] = parts as [string, string];
  if (normalizeBlock(block) !== block || unit.length === 0 || normalizeUnit(unit) !== unit) return null;
  return { block, unit };
}

const PKG_KEYS = [
  'id', 'code', 'carrier', 'block', 'unit', 'recipientName', 'status', 'receivedAt', 'receivedBy',
  'deliveredAt', 'deliveredBy', 'pickedUpBy', 'signatureId', 'closedReason', 'extraSignatureIds', 'signatureHashes', 'events',
];

function parsePkgBody(raw: unknown, id: string): PackageRecord | null {
  if (!isRecord(raw) || !onlyKeys(raw, PKG_KEYS) || raw.id !== id) return null;
  let p: PackageRecord;
  try {
    p = parsePackage(raw);
  } catch {
    return null;
  }
  if (p.events.length < 1 || p.events.length > MAX_EVENTS) return null;
  if (p.code.length < MIN_CODE || p.code.length > 64 || !SAFE_CODE.test(p.code)) return null;
  if (normalizeBlock(p.block) !== p.block || normalizeUnit(p.unit) !== p.unit || p.unit === '') return null;
  if (!cleanStr(p.recipientName, LIMITS.name) || !cleanStr(p.receivedBy, LIMITS.operator)) return null;
  if (!isSyncDate(p.receivedAt)) return null;
  for (const e of p.events) {
    if (!isSyncDate(e.at) || !cleanStr(e.by, LIMITS.operator)) return null;
    if (e.detail !== undefined && !cleanStr(e.detail, 300)) return null;
  }
  // Recebimento: exatamente um evento "recebido", igual a receivedAt/receivedBy.
  const received = p.events.filter((e) => e.action === 'recebido');
  if (received.length !== 1 || received[0]!.at !== p.receivedAt || received[0]!.by !== p.receivedBy) return null;

  const closingEvents = p.events.filter((e) => CLOSING.includes(e.action));
  if (p.status === 'aguardando') {
    if (closingEvents.length > 0 || p.extraSignatureIds !== undefined || p.signatureHashes !== undefined) return null;
    if (p.deliveredAt !== undefined || p.deliveredBy !== undefined || p.pickedUpBy !== undefined) return null;
    if (p.signatureId !== undefined || p.closedReason !== undefined) return null;
    return p;
  }
  // Baixado: campos exatos por status, data coerente e evento correspondente.
  if (p.deliveredAt === undefined || p.deliveredBy === undefined) return null;
  if (!isSyncDate(p.deliveredAt) || p.deliveredAt < p.receivedAt || !cleanStr(p.deliveredBy, LIMITS.operator)) return null;
  if (!closingEvents.some((e) => e.action === p.status && e.at === p.deliveredAt && e.by === p.deliveredBy)) return null;
  if (p.status === 'entregue') {
    if (p.closedReason !== undefined) return null;
    if (p.signatureId === undefined) {
      // Entrega sem assinatura só com o evento exato do reparo, e sem referências de assinatura.
      const repaired = p.events.some((e) => e.action === 'reparo' && e.detail === REPAIR_SIGNATURE_DETAIL);
      if (!repaired || p.extraSignatureIds !== undefined || p.signatureHashes !== undefined) return null;
    } else if (!UUID_V4.test(p.signatureId)) return null;
    if (p.pickedUpBy === undefined || !cleanStr(p.pickedUpBy, LIMITS.name)) return null;
    if (p.extraSignatureIds !== undefined) {
      if (p.extraSignatureIds.length > MAX_EXTRA_SIGNATURES) return null;
      if (p.extraSignatureIds.some((s) => !UUID_V4.test(s) || s === p.signatureId)) return null;
      if (p.extraSignatureIds.length === 0) delete p.extraSignatureIds;
    }
    // SHA-256 obrigatório para a principal e cada extra; nenhuma chave a mais.
    const ids = p.signatureId === undefined ? [] : [p.signatureId, ...(p.extraSignatureIds ?? [])];
    const hashes = p.signatureHashes;
    if (ids.length > 0 && (hashes === undefined || Object.keys(hashes).length !== ids.length || ids.some((s) => hashes[s] === undefined))) return null;
  } else {
    if (p.signatureId !== undefined || p.pickedUpBy !== undefined || p.extraSignatureIds !== undefined) return null;
    if (p.signatureHashes !== undefined) return null;
    if (p.closedReason === undefined || !cleanStr(p.closedReason, LIMITS.reason) || p.closedReason === '') return null;
  }
  return p;
}

/** Valida uma encomenda (ex.: resultado de um merge) com exatamente o rigor de uma recebida. Devolve cópia normalizada. */
export function validateSyncPackage(p: PackageRecord): PackageRecord | null {
  return parsePkgBody(JSON.parse(JSON.stringify(p)), p.id);
}

const readU32 = (b: Uint8Array, o: number): number =>
  (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;
const ascii = (b: Uint8Array, o: number, s: string): boolean => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));

/** PNG de assinatura: assinatura de arquivo, IHDR com dimensões do canvas, termina em IEND. */
function isSignaturePng(b: Uint8Array): boolean {
  if (b.length < 8 + 25 + 12 || !ascii(b, 1, 'PNG') || b[0] !== 0x89 || b[4] !== 0x0d || b[5] !== 0x0a || b[6] !== 0x1a || b[7] !== 0x0a) {
    return false;
  }
  if (readU32(b, 8) !== 13 || !ascii(b, 12, 'IHDR')) return false;
  const w = readU32(b, 16);
  const h = readU32(b, 20);
  if (w < 1 || h < 1 || w > MAX_SIGNATURE_WIDTH || h > MAX_SIGNATURE_HEIGHT) return false;
  const n = b.length;
  return readU32(b, n - 12) === 0 && ascii(b, n - 8, 'IEND');
}

function parseSigBody(raw: unknown): { png: string } | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['png']) || typeof raw.png !== 'string') return null;
  if (raw.png.length > Math.ceil((MAX_SIGNATURE_BYTES * 4) / 3)) return null;
  const bytes = fromBase64Url(raw.png);
  if (bytes === null || bytes.length > MAX_SIGNATURE_BYTES || !isSignaturePng(bytes)) return null;
  return { png: raw.png };
}

function parseContactBody(raw: unknown, id: string, deviceId: string): SyncedContact | null {
  const key = parseContactId(id);
  if (key === null || !isRecord(raw) || !onlyKeys(raw, ['block', 'unit', 'entries', 'updatedAt', 'deleted'])) return null;
  if (raw.block !== key.block || raw.unit !== key.unit || !isSyncDate(raw.updatedAt)) return null;
  if (raw.deleted !== undefined && raw.deleted !== true) return null;
  if (raw.deleted === true) {
    if (!Array.isArray(raw.entries) || raw.entries.length !== 0) return null;
    return { block: key.block, unit: key.unit, entries: [], updatedAt: raw.updatedAt, deleted: true, deviceId };
  }
  if (!Array.isArray(raw.entries) || raw.entries.length < 1 || raw.entries.length > MAX_CONTACT_ENTRIES) return null;
  let entries;
  try {
    entries = normalizeContactEntries(raw.entries);
  } catch {
    return null;
  }
  // Estrito: o que chegou tem de já estar normalizado.
  if (canonicalJson(entries) !== canonicalJson(raw.entries)) return null;
  return { block: key.block, unit: key.unit, entries, updatedAt: raw.updatedAt, deviceId };
}

/** Ajustes do condomínio: retenção >= 30 dias (piso), trava 1..60 min, lista de aptos canônica e ordenada. */
export function parseCondoSettings(raw: unknown, deviceId: string): SyncedCondoSettings | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['retentionDays', 'autoLockMinutes', 'unitList', 'updatedAt'])) return null;
  const { retentionDays: r, autoLockMinutes: a, unitList, updatedAt } = raw;
  if (typeof r !== 'number' || !Number.isInteger(r) || r < MIN_SYNC_RETENTION_DAYS || r > 3650) return null;
  if (typeof a !== 'number' || !Number.isInteger(a) || a < 1 || a > 60) return null;
  if (!isSyncDate(updatedAt)) return null;
  const out: SyncedCondoSettings = { retentionDays: r, autoLockMinutes: a, updatedAt, deviceId };
  if (unitList !== undefined) {
    const keys = normalizeUnitKeys(unitList);
    if (keys === null || keys.length === 0) return null;
    const sorted = [...keys].sort();
    if (canonicalJson(sorted) !== canonicalJson(unitList)) return null;
    out.unitList = sorted;
  }
  return out;
}

export function parseAuditBody(raw: unknown): AuditEvent | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['type', 'at', 'by', 'deviceLabel', 'targetLabel', 'actorDeviceId', 'targetDeviceId'])) return null;
  if (typeof raw.type !== 'string' || !AUDIT_TYPE.test(raw.type) || !isSyncDate(raw.at)) return null;
  if (!cleanStr(raw.by, LIMITS.operator) || !cleanStr(raw.deviceLabel, LIMITS.operator)) return null;
  const out: AuditEvent = { type: raw.type, at: raw.at, by: raw.by, deviceLabel: raw.deviceLabel };
  if (raw.targetLabel !== undefined) {
    if (!cleanStr(raw.targetLabel, LIMITS.operator)) return null;
    out.targetLabel = raw.targetLabel;
  }
  for (const f of ['actorDeviceId', 'targetDeviceId'] as const) {
    if (raw[f] === undefined) continue;
    if (typeof raw[f] !== 'string' || !UUID_RE.test(raw[f] as string)) return null;
    out[f] = raw[f] as string;
  }
  return out;
}

/**
 * Leitura estrita do JSON do envelope (já decifrado e sem o enquadramento). Nunca devolve o texto original:
 * o item sai reconstruído a partir de campos validados. Qualquer desvio vira `ok:false` (conta como suspeito).
 */
export function parseEnvelope(text: string): ParseResult {
  if (typeof text !== 'string') return fail('tipo');
  if (text.length > MAX_SIGNATURE_PLAINTEXT) return fail('tamanho');
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_SIGNATURE_PLAINTEXT - 4) return fail('tamanho');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('json');
  }
  if (!isRecord(raw) || !onlyKeys(raw, ['v', 'kind', 'id', 'deleted', 'body', 'deviceId'])) return fail('campos');
  if (raw.v !== 1) return fail('versão');
  const { kind, id, deviceId } = raw;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return fail('kind');
  if (typeof deviceId !== 'string' || !UUID_V4.test(deviceId)) return fail('deviceId');
  if (typeof id !== 'string') return fail('id');
  const k = kind as EnvelopeKind;

  if (raw.deleted !== undefined) {
    if (raw.deleted !== true || raw.body !== undefined) return fail('tombstone');
    if (k !== 'pkg' && k !== 'sig' && k !== 'audit') return fail('tombstone de tipo sem exclusão');
    if (!UUID_V4.test(id)) return fail('id');
    if (bytes > TOMBSTONE_PLAINTEXT - 4) return fail('tamanho');
    return { ok: true, item: { kind: 'tombstone', tombstoneOf: k, id, deviceId } };
  }

  if (raw.body === undefined) return fail('body');
  if (k === 'sig') {
    if (!UUID_V4.test(id)) return fail('id');
    const body = parseSigBody(raw.body);
    return body ? { ok: true, item: { kind: 'sig', id, deviceId, body } } : fail('body');
  }
  if (bytes > MAX_LIVE_PLAINTEXT - 4) return fail('tamanho');
  switch (k) {
    case 'pkg': {
      if (!UUID_V4.test(id)) return fail('id');
      const body = parsePkgBody(raw.body, id);
      return body ? { ok: true, item: { kind: 'pkg', id, deviceId, body } } : fail('body');
    }
    case 'audit': {
      if (!UUID_V4.test(id)) return fail('id');
      const body = parseAuditBody(raw.body);
      return body ? { ok: true, item: { kind: 'audit', id, deviceId, body } } : fail('body');
    }
    case 'contact': {
      if (parseContactId(id) === null) return fail('id');
      const body = parseContactBody(raw.body, id, deviceId);
      return body ? { ok: true, item: { kind: 'contact', id, deviceId, body } } : fail('body');
    }
    default: {
      if (id !== CONDO_SETTINGS_ID) return fail('id');
      const body = parseCondoSettings(raw.body, deviceId);
      return body ? { ok: true, item: { kind: 'condo-settings', id, deviceId, body } } : fail('body');
    }
  }
}

/** Texto claro com enquadramento: [u32 BE tamanho][JSON UTF-8][zeros]. Tombstone sse 256 B; vivo só nas faixas do desenho. */
export function parseEnvelopeBytes(plain: Uint8Array): ParseResult {
  const isTombstoneSize = plain.length === TOMBSTONE_PLAINTEXT;
  if (!isTombstoneSize && !isLiveLength(plain.length)) return fail('tamanho');
  const len = readU32(plain, 0);
  if (len === 0 || len > plain.length - 4) return fail('tamanho');
  for (let i = 4 + len; i < plain.length; i++) if (plain[i] !== 0) return fail('preenchimento');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(4, 4 + len));
  } catch {
    return fail('utf8');
  }
  const r = parseEnvelope(text);
  if (!r.ok) return r;
  if ((r.item.kind === 'tombstone') !== isTombstoneSize) return fail('tamanho');
  if (!isTombstoneSize) {
    // Forma canônica: sempre a menor faixa que comporta o JSON; só assinatura passa de 16 KiB.
    if (plain.length !== liveTierFor(4 + len)) return fail('preenchimento');
    if (r.item.kind !== 'sig' && plain.length > MAX_LIVE_PLAINTEXT) return fail('tamanho');
  }
  return r;
}
