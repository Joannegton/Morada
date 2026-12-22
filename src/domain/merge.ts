import type { CondoSettings, PackageEvent, PackageRecord } from './types';
import type { ContactEntry } from './contacts';
import { unitKey } from './packages';
import { canonicalJson } from './canonical';

export { canonicalJson };

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Datas chegam já no formato ISO canônico (sync-envelope); a ordem do texto é a ordem do tempo. */
const cmpOpt = (a: string | undefined, b: string | undefined): number => cmp(a ?? '', b ?? '');

// ---------- encomendas ----------

const eventKey = (e: PackageEvent): string => canonicalJson([e.at, e.by, e.action, e.detail ?? null]);
const cmpEvent = (a: PackageEvent, b: PackageEvent): number =>
  cmp(a.at, b.at) || cmp(a.by, b.by) || cmp(a.action, b.action) || cmpOpt(a.detail, b.detail);

function unionEvents(a: PackageEvent[], b: PackageEvent[]): PackageEvent[] {
  const seen = new Map<string, PackageEvent>();
  for (const e of [...a, ...b]) {
    const k = eventKey(e);
    if (!seen.has(k)) seen.set(k, e.detail === undefined ? { at: e.at, by: e.by, action: e.action } : { ...e });
  }
  return [...seen.values()].sort(cmpEvent);
}

interface Closure {
  status: PackageRecord['status'];
  deliveredAt?: string;
  deliveredBy?: string;
  pickedUpBy?: string;
  signatureId?: string;
  closedReason?: string;
}

const closureOf = (p: PackageRecord): Closure => ({
  status: p.status,
  deliveredAt: p.deliveredAt,
  deliveredBy: p.deliveredBy,
  pickedUpBy: p.pickedUpBy,
  signatureId: p.signatureId,
  closedReason: p.closedReason,
});

/** Ordem total das baixas: o menor vence. */
function cmpClosure(a: Closure, b: Closure): number {
  // Assinatura é monotônica: entregue COM assinatura vence entregue reparado (sem assinatura), que vence os demais.
  const rank = (c: Closure): number => (c.status === 'entregue' ? (c.signatureId !== undefined ? 0 : 1) : 2);
  const ae = rank(a);
  const be = rank(b);
  if (ae !== be) return ae - be;
  const byDate = cmpOpt(a.deliveredAt, b.deliveredAt);
  if (byDate) return byDate;
  if (ae <= 1) {
    const bySig = cmpOpt(a.signatureId, b.signatureId);
    if (bySig) return bySig;
  } else {
    const r = cmp(a.status, b.status) || cmpOpt(a.closedReason, b.closedReason);
    if (r) return r;
  }
  return cmp(canonicalJson(a), canonicalJson(b));
}

/** Chave do último apto_alterado (ou null = criação). */
function unitKeyOf(p: PackageRecord): PackageEvent | null {
  let best: PackageEvent | null = null;
  for (const e of p.events) {
    if (e.action === 'apto_alterado' && (best === null || cmpEvent(e, best) > 0)) best = e;
  }
  return best;
}

function cmpUnitVersion(a: PackageRecord, b: PackageRecord): number {
  const ka = unitKeyOf(a);
  const kb = unitKeyOf(b);
  if (ka === null && kb === null) return 0;
  if (ka === null) return -1;
  if (kb === null) return 1;
  return cmpEvent(ka, kb);
}

const immutablesOf = (p: PackageRecord) => [p.code, p.carrier, p.recipientName, p.receivedBy];

/**
 * Une duas versões da mesma encomenda (seção 5.1). Comutativo, associativo, idempotente e monotônico.
 * Entradas já validadas (datas ISO canônicas).
 */
export function mergePackage(a: PackageRecord, b: PackageRecord): PackageRecord {
  return mergePackageDetailed(a, b).value;
}

export interface PackageMerge {
  value: PackageRecord;
  /** Campos imutáveis (código, transportadora, nome, recebimento) diferem entre as versões: nunca silencioso. */
  immutablesDiverge: boolean;
  /** Mais de uma baixa distinta na trilha (ou assinaturas extras): mostrar "duas baixas em aparelhos diferentes". */
  conflictingClosures: boolean;
}

const immutableKey = (p: PackageRecord): string => canonicalJson([p.receivedAt, ...immutablesOf(p)]);

/** Os campos imutáveis (código, transportadora, nome, recebimento) das duas versões diferem? */
export const immutablesDiffer = (a: PackageRecord, b: PackageRecord): boolean => immutableKey(a) !== immutableKey(b);

export interface MergeOptions {
  /** `a` é a cópia local: se os imutáveis divergirem, ficam os de `a` (e o recebido de `a`); o resto é unido. */
  keepLocalImmutables?: boolean;
}

export function mergePackageDetailed(a: PackageRecord, b: PackageRecord, opts: MergeOptions = {}): PackageMerge {
  if (a.id !== b.id) throw new Error('mergePackage: ids diferentes');

  let events = unionEvents(a.events, b.events);

  // Imutáveis: vem tudo da versão de menor receivedAt (empate: menor JSON canônico).
  const first =
    opts.keepLocalImmutables
      ? a
      : cmp(a.receivedAt, b.receivedAt) !== 0
      ? cmp(a.receivedAt, b.receivedAt) < 0
        ? a
        : b
      : cmp(canonicalJson(immutablesOf(a)), canonicalJson(immutablesOf(b))) <= 0
        ? a
        : b;

  // Recebimento: só o evento "recebido" que combina com a versão escolhida para os imutáveis.
  events = events.filter((e) => e.action !== 'recebido' || (e.at === first.receivedAt && e.by === first.receivedBy));

  // Bloco e apto: da versão com o apto_alterado mais recente.
  const unitSrc = ((): PackageRecord => {
    const c = cmpUnitVersion(a, b);
    if (c !== 0) return c > 0 ? a : b;
    return cmp(canonicalJson([a.block, a.unit]), canonicalJson([b.block, b.unit])) <= 0 ? a : b;
  })();

  // Baixa
  const aClosed = a.status !== 'aguardando';
  const bClosed = b.status !== 'aguardando';
  let winner: PackageRecord | null = null;
  if (aClosed && bClosed) winner = cmpClosure(closureOf(a), closureOf(b)) <= 0 ? a : b;
  else if (aClosed) winner = a;
  else if (bClosed) winner = b;

  const sigs = new Set<string>();
  for (const p of [a, b]) {
    if (p.signatureId) sigs.add(p.signatureId);
    for (const s of p.extraSignatureIds ?? []) sigs.add(s);
  }
  if (winner?.signatureId) sigs.delete(winner.signatureId);
  const extra = [...sigs].sort();

  // Hashes das assinaturas: união por id; conflito no mesmo id fica com o menor (determinístico) e é suspeito.
  const hashes: Record<string, string> = {};
  let hashConflict = false;
  for (const p of [a, b]) {
    for (const [k, v] of Object.entries(p.signatureHashes ?? {})) {
      const cur = hashes[k];
      if (cur !== undefined && cur !== v) hashConflict = true;
      if (cur === undefined || v < cur) hashes[k] = v;
    }
  }
  const keep = new Set([...(winner?.signatureId ? [winner.signatureId] : []), ...extra]);
  const outHashes = Object.fromEntries(Object.entries(hashes).filter(([k]) => keep.has(k)).sort(([x], [y]) => cmp(x, y)));

  const out: PackageRecord = {
    id: a.id,
    code: first.code,
    carrier: first.carrier,
    block: unitSrc.block,
    unit: unitSrc.unit,
    recipientName: first.recipientName,
    status: winner ? winner.status : 'aguardando',
    receivedAt: first.receivedAt,
    receivedBy: first.receivedBy,
    events,
  };
  if (winner) {
    if (winner.deliveredAt !== undefined) out.deliveredAt = winner.deliveredAt;
    if (winner.deliveredBy !== undefined) out.deliveredBy = winner.deliveredBy;
    if (winner.pickedUpBy !== undefined) out.pickedUpBy = winner.pickedUpBy;
    if (winner.signatureId !== undefined) out.signatureId = winner.signatureId;
    if (winner.closedReason !== undefined) out.closedReason = winner.closedReason;
  }
  if (extra.length > 0) out.extraSignatureIds = extra;
  if (Object.keys(outHashes).length > 0) out.signatureHashes = outHashes;
  return { value: out, immutablesDiverge: hashConflict || immutableKey(a) !== immutableKey(b), conflictingClosures: hasConflictingClosures(out) };
}

const CLOSING = new Set(['entregue', 'devolvido', 'cancelado']);

/** Duas baixas em aparelhos diferentes: mais de um evento de fechamento distinto, ou assinaturas extras. */
export function hasConflictingClosures(p: PackageRecord): boolean {
  if ((p.extraSignatureIds?.length ?? 0) > 0) return true;
  return new Set(p.events.filter((e) => CLOSING.has(e.action)).map(eventKey)).size > 1;
}

// ---------- contatos e ajustes (LWW) ----------

/** Contato como viaja na sincronização. `deleted` é exclusão lógica (entries vazio), não tombstone. */
export interface SyncedContact {
  block: string;
  unit: string;
  entries: ContactEntry[];
  updatedAt: string;
  deleted?: true;
  deviceId: string;
}

export type SyncedCondoSettings = CondoSettings & { deviceId: string };

function lww<T extends { updatedAt: string; deviceId: string }>(a: T, b: T): T {
  const c = cmp(a.updatedAt, b.updatedAt) || cmp(a.deviceId, b.deviceId) || cmp(canonicalJson(a), canonicalJson(b));
  return c >= 0 ? a : b;
}

/** Última escrita vence, por (updatedAt, deviceId); empate total: maior JSON canônico. */
export function mergeContact(a: SyncedContact, b: SyncedContact): SyncedContact {
  if (unitKey(a.block, a.unit) !== unitKey(b.block, b.unit)) throw new Error('mergeContact: apartamentos diferentes');
  return lww(a, b);
}

export function mergeCondoSettings(a: SyncedCondoSettings, b: SyncedCondoSettings): SyncedCondoSettings {
  return lww(a, b);
}

// ---------- imutáveis (assinatura, auditoria) ----------

export interface ImmutableMerge<T> {
  /** Versão que vale. */
  winner: T;
  /** Versão divergente do mesmo id: vai para quarentena local, nunca é descartada. */
  loser?: T;
  /** Versões diferentes do mesmo id imutável: sempre suspeito (mostrar as duas). */
  divergent: boolean;
}

/**
 * Assinatura e auditoria são imutáveis. Iguais: sem divergência. Diferentes: vence a versão que `prefer`
 * aponta (assinatura: a cujo SHA-256 confere com o da encomenda vencedora), se só uma satisfizer; caso contrário
 * (nenhuma ou sem referência, e na auditoria sempre) vale a LOCAL. Não converge entre aparelhos nesse caso,
 * mas é seguro e fica marcado como divergente.
 */
export function mergeImmutable<T>(local: T, incoming: T, prefer?: (v: T) => boolean): ImmutableMerge<T> {
  if (canonicalJson(local) === canonicalJson(incoming)) return { winner: local, divergent: false };
  const pl = prefer?.(local) ?? false;
  const pi = prefer?.(incoming) ?? false;
  return pi && !pl
    ? { winner: incoming, loser: local, divergent: true }
    : { winner: local, loser: incoming, divergent: true };
}

/** Assinatura como o domínio a vê: o PNG (base64url) e seu SHA-256 em hex, calculado pela camada de cripto. */
export interface SignatureVersion {
  png: string;
  sha256: string;
}

/**
 * Assinatura divergente do mesmo id: se este aparelho já tem o PNG, a versão LOCAL vale sempre (com ou sem hash
 * local), `divergent` fica marcado e a incoming vai para a quarentena local (`loser`). A incoming só é adotada
 * quando não há cópia local, e nesse caso esta função nem é chamada.
 */
export function mergeSignature(local: SignatureVersion, incoming: SignatureVersion): ImmutableMerge<SignatureVersion> {
  return mergeImmutable(local, incoming);
}
