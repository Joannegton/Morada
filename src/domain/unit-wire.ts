import { fromBase64Url, toBase64Url } from './base64url';
import { fromHex, toHex } from './hex';
import { cleanText } from './packages';
import { isObject } from './sync-wire';
import type { Carrier, PackageStatus } from './types';

/**
 * Formatos da área do morador e parse estrito (docs/area-morador.md, 2.1, 2.2, 2.4 e B2).
 * Puro: sem DOM, sem IndexedDB, sem Web Crypto. Qualquer falha de parse devolve null (a resposta inteira é descartada).
 */

/** Texto claro (com o prefixo de tamanho) do cartão: sempre 16 KiB (B5). */
export const CARD_PLAIN_BYTES = 16384;
/** Faixas de texto claro da caixa. Cifrado: +28 B. */
export const BOX_TIERS = [2048, 4096, 8192, 16384] as const;
/** Texto claro do envelope: sempre 512 B (B5). */
export const ENVELOPE_PLAIN_BYTES = 512;
/** Teto de `revoked` no `unit-gen` (2.3). */
export const REVOKED_MAX = 400;
/** Teto de `revoked` no `unit-gen`: o merge pode passar de 400 (nunca esquece revogação recente), mas nunca de 800. */
export const UNIT_GEN_REVOKED_MAX = 800;
/** Máximo de membros no cartão (6 ativos + pendentes). Com 400 revogados, 16 membros e rótulo máximo o cartão cabe em 16 KiB. */
export const MEMBERS_MAX = 16;
export const CARD_MAX_ITEMS = 400;
/** Menor data aceita (2020-01-01), em minutos desde o epoch. */
export const MIN_MINUTES = Date.UTC(2020, 0, 1) / 60_000;
const DAY_MINUTES = 24 * 60;

export interface RevokedEntry {
  /** 16 primeiros bytes do SHA-256 da chave pública do membro, em hex minúsculo (32 caracteres). */
  pkh: string;
  /** Minutos desde o epoch UTC. */
  on: number;
}

export interface UnitMember {
  /** UUID do membro. */
  id: string;
  pkh: string;
  /** Minutos desde o epoch UTC. */
  since: number;
  /** UUID do aparelho da portaria que confirmou. */
  by: string;
}

/** Conteúdo do cartão do apto, cifrado com Kw (2.1). */
export interface UnitCard {
  v: 1;
  /** "BLOCO|APTO". */
  label: string;
  /** `tag` em hex (32 caracteres). */
  tag: string;
  gen: number;
  /** K_u em base64url (43 caracteres). */
  ku: string;
  names: boolean;
  members: UnitMember[];
  revoked: RevokedEntry[];
}

export interface BoxItem {
  p: string;
  st: PackageStatus;
  rcv: number;
  cls?: number;
  car: Carrier;
  end?: string;
  nome?: string;
  nomePendente?: true;
}

/** Conteúdo da caixa do apto (a projeção de 2.2, com versão e `gen`). */
export interface UnitBox {
  v: 1;
  label: string;
  gen: number;
  asOf: number;
  retentionDays: number;
  names: boolean;
  items: BoxItem[];
  gone: { p: string; at: number }[];
}

/** Conteúdo do envelope (2.4). */
export interface EnvelopePayload {
  label: string;
  tag: string;
  gen: number;
  ku: string;
  condoId: string;
  apiOrigin: string;
  /** Só na primeira entrega: base64url de 65 B. */
  ksPub?: string;
}

export const isRecord = isObject;
export const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(o).every((k) => allowed.includes(k));
const isArr = (v: unknown): v is unknown[] => Array.isArray(v);

export const isU32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
export const isGen = (v: unknown): v is number => isU32(v) && v >= 1;
export const isHex = (v: unknown, bytes: number): v is string => typeof v === 'string' && v.length === bytes * 2 && /^[0-9a-f]*$/.test(v);
export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export const isLabel = (v: unknown): v is string => typeof v === 'string' && /^[0-9A-Z]{0,10}\|[0-9A-Z]{1,10}$/.test(v);
const isB64Bytes = (v: unknown, bytes: number): v is string => {
  if (typeof v !== 'string') return false;
  const b = fromBase64Url(v);
  return b !== null && b.length === bytes;
};
/** Minutos desde o epoch, u32, de 2020 até no máximo 24 h depois de `nowMin` (quando dado). */
const isMinutes = (v: unknown, nowMin: number | null): v is number =>
  isU32(v) && v >= MIN_MINUTES && (nowMin === null || v <= nowMin + DAY_MINUTES);

export function isRevokedEntry(v: unknown, nowMin: number | null = null): v is RevokedEntry {
  return isRecord(v) && onlyKeys(v, ['pkh', 'on']) && isHex(v.pkh, 16) && isMinutes(v.on, nowMin);
}

/** Lista `revoked` estrita: entradas válidas (u32) e sem `pkh` repetido. `nowMin`: na geração, `on` até agora + 1 dia. */
export function parseRevoked(raw: unknown, max = REVOKED_MAX, nowMin: number | null = null): RevokedEntry[] | null {
  if (!isArr(raw) || raw.length > max) return null;
  const seen = new Set<string>();
  const out: RevokedEntry[] = [];
  for (const e of raw) {
    if (!isRevokedEntry(e, nowMin) || seen.has(e.pkh)) return null;
    seen.add(e.pkh);
    out.push({ pkh: e.pkh, on: e.on });
  }
  return out;
}

/** `revoked` compacto no cartão: 20 B por entrada (pkh 16 B + `on` u32 BE em minutos), em base64url num campo só. */
export function packRevoked(list: readonly RevokedEntry[]): string {
  const out = new Uint8Array(list.length * 20);
  list.forEach((e, i) => {
    out.set(fromHex(e.pkh) ?? new Uint8Array(16), i * 20);
    new DataView(out.buffer).setUint32(i * 20 + 16, e.on, false);
  });
  return toBase64Url(out);
}

export function unpackRevoked(text: unknown, nowMin: number | null = null): RevokedEntry[] | null {
  if (typeof text !== 'string') return null;
  const b = fromBase64Url(text);
  if (b === null || b.length % 20 !== 0 || b.length / 20 > REVOKED_MAX) return null;
  const list: unknown[] = [];
  for (let i = 0; i < b.length; i += 20) {
    list.push({ pkh: toHex(b.subarray(i, i + 16)), on: new DataView(b.buffer, b.byteOffset + i + 16, 4).getUint32(0, false) });
  }
  return parseRevoked(list, REVOKED_MAX, nowMin);
}

/** Forma gravada no cartão cifrado: igual ao objeto, com `revoked` empacotado. */
export const cardToWire = (card: UnitCard): Record<string, unknown> => ({ ...card, revoked: packRevoked(card.revoked) });

export function cardFromWire(raw: unknown, nowMin: number | null = null): UnitCard | null {
  if (!isRecord(raw)) return null;
  const revoked = unpackRevoked(raw.revoked, nowMin);
  return revoked === null ? null : parseUnitCard({ ...raw, revoked }, nowMin);
}

/** `nowMin`: na geração do cartão, datas até agora + 1 dia. Sem ele, só o piso de 2020 e o teto u32. */
export function parseUnitCard(raw: unknown, nowMin: number | null = null): UnitCard | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['v', 'label', 'tag', 'gen', 'ku', 'names', 'members', 'revoked'])) return null;
  if (raw.v !== 1 || !isLabel(raw.label) || !isHex(raw.tag, 16) || !isGen(raw.gen) || !isB64Bytes(raw.ku, 32)) return null;
  if (typeof raw.names !== 'boolean' || !isArr(raw.members) || raw.members.length > MEMBERS_MAX) return null;
  const members: UnitMember[] = [];
  const ids = new Set<string>();
  for (const m of raw.members) {
    if (!isRecord(m) || !onlyKeys(m, ['id', 'pkh', 'since', 'by'])) return null;
    if (!isUuid(m.id) || !isHex(m.pkh, 16) || !isMinutes(m.since, nowMin) || !isUuid(m.by) || ids.has(m.id)) return null;
    ids.add(m.id);
    members.push({ id: m.id, pkh: m.pkh, since: m.since, by: m.by });
  }
  const revoked = parseRevoked(raw.revoked, REVOKED_MAX, nowMin);
  if (revoked === null) return null;
  return { v: 1, label: raw.label, tag: raw.tag, gen: raw.gen, ku: raw.ku, names: raw.names, members, revoked };
}

const STATUSES: readonly PackageStatus[] = ['aguardando', 'entregue', 'devolvido', 'cancelado'];
const CARRIERS: readonly Carrier[] = ['mercado_livre', 'correios', 'outra'];
const isStatus = (v: unknown): v is PackageStatus => STATUSES.some((x) => x === v);
const isCarrier = (v: unknown): v is Carrier => CARRIERS.some((x) => x === v);
const NAME_MAX = 16;
const ITEMS_MAX = 400;
const ITEM_KEYS = ['p', 'st', 'rcv', 'cls', 'car', 'end', 'nome', 'nomePendente'] as const;

const cleanName = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && cleanText(v, NAME_MAX) === v && !/[\p{Cf}\p{Cc}]/u.test(v);

function parseBoxItem(it: unknown, names: boolean, nowMin: number): BoxItem | null {
  if (!isRecord(it) || !onlyKeys(it, ITEM_KEYS)) return null;
  const { p, st, rcv, car, cls, end, nome, nomePendente } = it;
  if (!isB64Bytes(p, 16) || !isStatus(st) || !isMinutes(rcv, nowMin) || !isCarrier(car)) return null;
  if (cls !== undefined && !isMinutes(cls, nowMin)) return null;
  if (end !== undefined && !(typeof end === 'string' && /^[A-Za-z0-9\-_.]{1,4}$/.test(end))) return null;
  if (nome !== undefined && !cleanName(nome)) return null;
  if (nomePendente !== undefined && nomePendente !== true) return null;
  if (nome !== undefined && nomePendente !== undefined) return null;
  if (!names && (nome !== undefined || nomePendente !== undefined)) return null;
  const item: BoxItem = { p, st, rcv, car };
  if (typeof cls === 'number') item.cls = cls;
  if (typeof end === 'string') item.end = end;
  if (typeof nome === 'string') item.nome = nome;
  if (nomePendente === true) item.nomePendente = true;
  return item;
}

function parseGone(raw: unknown[], nowMin: number): { p: string; at: number }[] | null {
  const gone: { p: string; at: number }[] = [];
  const seen = new Set<string>();
  for (const g of raw) {
    if (!isRecord(g) || !onlyKeys(g, ['p', 'at']) || !isB64Bytes(g.p, 16) || seen.has(g.p) || !isMinutes(g.at, nowMin)) return null;
    seen.add(g.p);
    gone.push({ p: g.p, at: g.at });
  }
  return gone;
}

/**
 * Caixa estrita (B2). `nowMin`: minutos agora; datas passam de 2020 e não mais de 24 h no futuro.
 * `nome` e `nomePendente` são exclusivos, e com `names: false` nenhum dos dois pode aparecer.
 */
export function parseUnitBox(raw: unknown, nowMin: number): UnitBox | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['v', 'label', 'gen', 'asOf', 'retentionDays', 'names', 'items', 'gone'])) return null;
  const { label, gen, asOf, retentionDays, names, items: rawItems, gone: rawGone } = raw;
  if (raw.v !== 1 || !isLabel(label) || !isGen(gen) || !isMinutes(asOf, nowMin)) return null;
  if (typeof retentionDays !== 'number' || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 90) return null;
  if (typeof names !== 'boolean' || !isArr(rawItems) || rawItems.length > ITEMS_MAX || !isArr(rawGone) || rawGone.length > ITEMS_MAX) return null;
  const items: BoxItem[] = [];
  const seen = new Set<string>();
  for (const it of rawItems) {
    const item = parseBoxItem(it, names, nowMin);
    if (item === null || seen.has(item.p)) return null;
    seen.add(item.p);
    items.push(item);
  }
  const gone = parseGone(rawGone, nowMin);
  if (gone === null) return null;
  return { v: 1, label, gen, asOf, retentionDays, names, items, gone };
}

export function parseEnvelopePayload(raw: unknown): EnvelopePayload | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['label', 'tag', 'gen', 'ku', 'condoId', 'apiOrigin', 'ksPub'])) return null;
  if (!isLabel(raw.label) || !isHex(raw.tag, 16) || !isGen(raw.gen) || !isB64Bytes(raw.ku, 32) || !isUuid(raw.condoId)) return null;
  if (typeof raw.apiOrigin !== 'string' || raw.apiOrigin.length > 128 || !isOrigin(raw.apiOrigin)) return null;
  const out: EnvelopePayload = { label: raw.label, tag: raw.tag, gen: raw.gen, ku: raw.ku, condoId: raw.condoId, apiOrigin: raw.apiOrigin };
  if (raw.ksPub !== undefined) {
    if (typeof raw.ksPub !== 'string' || !isB64Bytes(raw.ksPub, 65) || fromBase64Url(raw.ksPub)?.[0] !== 4) return null;
    out.ksPub = raw.ksPub;
  }
  return out;
}

function isOrigin(v: string): boolean {
  try {
    const u = new URL(v);
    if (u.origin !== v) return false;
    // Só https; http apenas para desenvolvimento local.
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
  } catch {
    return false;
  }
}

// --- enchimento (B5) ------------------------------------------------------------------------------------------------

/** `u32 BE (tamanho) ‖ bytes ‖ zeros` até `size`. null se não couber. */
export function padFrame(data: Uint8Array, size: number): Uint8Array<ArrayBuffer> | null {
  if (data.length + 4 > size) return null;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, data.length, false);
  out.set(data, 4);
  return out;
}

/** Inverso estrito de `padFrame`: o enchimento precisa ser só zeros. null se o formato não bater. */
export function unpadFrame(framed: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (framed.length < 4) return null;
  const len = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(0, false);
  if (len > framed.length - 4) return null;
  for (let i = 4 + len; i < framed.length; i++) if (framed[i] !== 0) return null;
  return Uint8Array.from(framed.subarray(4, 4 + len));
}

/** Menor faixa da caixa que comporta `n` bytes de JSON (com o prefixo); null se passar de 16 KiB. */
export function boxTierFor(n: number): number | null {
  return BOX_TIERS.find((t) => n + 4 <= t) ?? null;
}
