import { isPostedAt, isRotationId } from '../domain/rotation';
import { parsePendingRotation, sameLockAnchors, type PendingRotation } from '../crypto/rotation';
import { decryptJson, encryptJson, type EncryptedBlob } from '../crypto/vault';
import { hmacRid, toHex } from '../crypto/keys';
import { canonicalJson } from '../domain/canonical';
import { parseRemovedNotice, parseSyncConfig, type RemovedNotice, type SyncConfig } from '../domain/sync-config';
import type { SyncKind } from '../domain/sync-rules';
import type { Db, StoredRecord, SyncEntry } from './database';
import type { WriteTx } from './atomic';
import { UserError } from '../errors';
import { readStoredHeader } from './vault-header';

/**
 * Armazenamento da sincronização: configuração cifrada, entradas por rid e chaves auxiliares do `meta`.
 * Tudo que identifica um item (tipo, id, datas de visto) vai cifrado; em claro só rev, dirty e contadores.
 */

export const SYNC_CONFIG_CONTEXT = 'sync-config';

/** Dados cifrados de uma entrada: o que o rid (HMAC) esconde. */
export interface SyncInfo {
  k: SyncKind;
  /** Id do item (uuid; `BLOCO|APTO` em telefones; `condo-settings` nos ajustes). */
  id: string;
  /** Quando este aparelho viu a assinatura ou a auditoria pela primeira vez. */
  seenAt?: string;
  /** Quando este aparelho viu a baixa vencedora da encomenda. */
  closedSeenAt?: string;
  /** Quando o id foi expurgado (lembrado até o GC do servidor). */
  purgedAt?: string;
  /** Telefone removido (exclusão lógica): quando e por quem. */
  deletedAt?: string;
  deletedBy?: string;
}

const KINDS: readonly string[] = ['pkg', 'sig', 'contact', 'condo-settings', 'audit'];
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isIso = (v: unknown): v is string => typeof v === 'string' && ISO_RE.test(v);

export function parseSyncInfo(raw: unknown): SyncInfo | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.k !== 'string' || !KINDS.includes(r.k) || typeof r.id !== 'string' || r.id.length === 0 || r.id.length > 64) return null;
  const out: SyncInfo = { k: r.k as SyncKind, id: r.id };
  for (const f of ['seenAt', 'closedSeenAt', 'purgedAt', 'deletedAt'] as const) {
    if (r[f] === undefined) continue;
    if (!isIso(r[f])) return null;
    out[f] = r[f];
  }
  if (r.deletedBy !== undefined) {
    if (typeof r.deletedBy !== 'string' || r.deletedBy.length > 40) return null;
    out.deletedBy = r.deletedBy;
  }
  return out;
}

export const infoContext = (ridHex: string): string => `syncinfo:${ridHex}`;

export async function sealInfo(dataKey: CryptoKey, ridHex: string, info: SyncInfo): Promise<EncryptedBlob> {
  return encryptJson(dataKey, info, infoContext(ridHex));
}

/** Entrada cuja `info` não decifra ou não valida é tratada como sem informação (nunca apaga nada por isso). */
export async function openInfo(dataKey: CryptoKey, ridHex: string, entry: SyncEntry | undefined): Promise<SyncInfo | null> {
  if (!entry?.info) return null;
  try {
    return parseSyncInfo(await decryptJson<unknown>(dataKey, entry.info, infoContext(ridHex)));
  } catch {
    return null;
  }
}

export async function ridHexOf(ridKey: CryptoKey, kind: SyncKind, id: string): Promise<string> {
  return toHex(await hmacRid(ridKey, kind, id));
}

// ---------- configuração ----------

export async function sealSyncConfig(dataKey: CryptoKey, cfg: SyncConfig): Promise<StoredRecord> {
  return { id: 'sync-config', ...(await encryptJson(dataKey, cfg, SYNC_CONFIG_CONTEXT)) };
}

/** Lê e valida. Qualquer falha (ausente, não decifra, formato) devolve null: o aparelho conta como sem sincronização. */
export async function readSyncConfig(db: Db, dataKey: CryptoKey): Promise<SyncConfig | null> {
  const stored = (await db.get('meta', 'sync-config')) as StoredRecord | undefined;
  if (!stored) return null;
  try {
    return parseSyncConfig(await decryptJson<unknown>(dataKey, stored, SYNC_CONFIG_CONTEXT));
  } catch {
    return null;
  }
}

export async function readRemovedNotice(db: Db): Promise<RemovedNotice | null> {
  return parseRemovedNotice(await db.get('meta', 'sync-removed'));
}

/** Troca de chave preparada e ainda não concluída (ID-040), ou null. Registro com formato inválido conta como ausente. */
export async function readPendingRotation(db: Db): Promise<PendingRotation | null> {
  const rec = parsePendingRotation(await db.get('meta', 'pending-rotation'));
  if (!rec) return null;
  // ID-057c: o registro precisa ser da geração do cofre gravado. `v:1` (cabeçalho v2) sobre cofre v4 é ilegível e nunca é adotado
  // (adotá-lo gravaria um cabeçalho v2 por cima do v4); `v:2` sobre v1/v2 também. Cabeçalho ilegível: o registro não vale.
  let stored;
  try {
    stored = await readStoredHeader(db);
  } catch (e) {
    if (e instanceof UserError) return null; // cabeçalho adulterado (VaultTamperedError) ou versão desconhecida; o resto sobe
    throw e;
  }
  if ((rec.v === 2) !== (stored?.version === 4)) return null;
  // `next` v4 amarrado à âncora atual (fechaduras iguais); senão o registro não vale.
  return rec.v === 2 && stored?.version === 4 && !sameLockAnchors(rec.next, stored) ? null : rec;
}

/** Existe `pending-rotation` (mesmo ilegível)? Decide o que fica bloqueado, então não depende de o registro validar. */
export async function hasPendingRotation(db: Db): Promise<boolean> {
  return (await db.getKey('meta', 'pending-rotation')) !== undefined;
}

/** O que se vê do pendente sem abri-lo: id e instante do primeiro envio (em claro), mesmo que o resto esteja quebrado. */
export interface PendingSeen {
  rotationId: string | null;
  postedAt: string | null;
}

export async function readPendingSeen(db: Db): Promise<PendingSeen | null> {
  const raw = await db.get('meta', 'pending-rotation');
  if (raw === undefined) return null;
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return { rotationId: isRotationId(r.rotationId) ? r.rotationId : null, postedAt: isPostedAt(r.postedAt) ? r.postedAt : null };
}

export const samePendingSeen = (a: PendingSeen | null, b: PendingSeen | null): boolean =>
  a === null || b === null ? a === b : a.rotationId === b.rotationId && a.postedAt === b.postedAt;

/** `unreadable`: a chave existe, mas o registro não tem o formato esperado (corrompido). */
export async function pendingRotationState(db: Db): Promise<'none' | 'readable' | 'unreadable'> {
  if (!(await hasPendingRotation(db))) return 'none';
  return (await readPendingRotation(db)) ? 'readable' : 'unreadable';
}

/**
 * Impressão de um conteúdo (para `sent`): HMAC-SHA-256 com a chave de ids (não extraível), truncado, em hex. Com chave,
 * quem lê o banco não confirma um palpite sobre o conteúdo comparando hashes.
 */
export async function fingerprint(ridKey: CryptoKey, value: unknown): Promise<string> {
  const d = await crypto.subtle.sign('HMAC', ridKey, new TextEncoder().encode(`fp:${canonicalJson(value)}`));
  return toHex(new Uint8Array(d).slice(0, 12));
}

// ---------- chaves auxiliares do meta ----------

export const auditKey = (id: string) => `audit:${id}` as const;
export const quarantineKey = (kind: SyncKind, id: string) => `quarantine:${kind}:${id}` as const;
export const prevKey = (kind: SyncKind, id: string) => `prev:${kind}:${id}` as const;
const prefixRange = (p: string): IDBKeyRange => IDBKeyRange.bound(`${p}:`, `${p};`);

/** Registros auxiliares (auditoria, quarentena, versões anteriores) lidos em lote. */
export async function readMetaGroup(db: Db, prefix: 'audit' | 'quarantine' | 'prev'): Promise<StoredRecord[]> {
  return (await db.getAll('meta', prefixRange(prefix))) as StoredRecord[];
}

/**
 * Apaga tudo o que é da sincronização, dentro de uma transação já aberta (stores `meta` e `sync`):
 * entradas, configuração e auditoria. Quarentenas (`quarantine:*`) e versões anteriores (`prev:*`) ficam: são cópias
 * de dados que este aparelho recebeu e que o usuário ainda pode querer recuperar.
 */
/** Marcas de "fora do condomínio" que uma ativação ou entrada apaga (aviso de remoção, troca de M pendente, ativação interrompida). */
export function clearSyncMarkers(tx: WriteTx, add: (op: Promise<unknown>) => void): void {
  const meta = tx.objectStore('meta');
  add(meta.delete('sync-removed'));
  add(meta.delete('master-renewal'));
  add(meta.delete('pending-activation'));
  add(meta.delete('pending-rotation'));
}

/** Quarentenas e versões anteriores recebidas de um condomínio (saem ao entrar em OUTRO condomínio; o backup as leva). */
export function clearSyncAux(tx: WriteTx, add: (op: Promise<unknown>) => void): void {
  const meta = tx.objectStore('meta');
  add(meta.delete(prefixRange('quarantine')));
  add(meta.delete(prefixRange('prev')));
}

export function clearSyncData(tx: WriteTx, add: (op: Promise<unknown>) => void): void {
  const meta = tx.objectStore('meta');
  add(tx.objectStore('sync').clear());
  add(meta.delete('sync-config'));
  add(meta.delete('pending-activation'));
  add(meta.delete(prefixRange('audit')));
}

// ---------- marcação de "dirty" ----------

/** Pedido de marcar um item como alterado localmente, na mesma transação da gravação (já com a `info` cifrada). */
export interface SyncTouch {
  rid: string;
  info: EncryptedBlob;
  /** Troca a `info` existente (senão ela é mantida, para não perder `seenAt`/`closedSeenAt`). */
  replaceInfo: boolean;
  /** O id passa a ser lembrado como expurgado. */
  tomb?: true;
}

/** O que a Session quer marcar; ela cifra a `info` e calcula o rid antes de abrir a transação. */
export interface TouchSpec {
  kind: SyncKind;
  id: string;
  info?: Omit<SyncInfo, 'k' | 'id'>;
  replace?: boolean;
  tomb?: boolean;
}

/**
 * Dentro da transação de escrita (stores `meta` e `sync` presentes): se a sincronização está ligada (existe
 * `sync-config`), marca cada item como `dirty` e soma 1 em `gen`. Nunca cifra aqui dentro: a transação não aguenta.
 */
export function markDirty(tx: WriteTx, add: (op: Promise<unknown>) => void, touches: readonly SyncTouch[]): void {
  if (touches.length === 0) return;
  const sync = tx.objectStore('sync');
  const meta = tx.objectStore('meta');
  add(
    (async () => {
      if ((await meta.getKey('sync-config')) === undefined) return;
      for (const t of touches) {
        const cur = await sync.get(t.rid);
        const next: SyncEntry = {
          rev: cur?.rev ?? 0,
          dirty: true,
          gen: (cur?.gen ?? 0) + 1,
          ...(t.tomb && { tomb: true as const }),
          info: t.replaceInfo || !cur?.info ? t.info : cur.info,
        };
        await sync.put(next, t.rid);
      }
    })(),
  );
}
