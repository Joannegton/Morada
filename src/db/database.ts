import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { PendingRotation } from '../crypto/rotation';
import type { VaultHeaderV4 } from '../crypto/locks';
import type { Bytes, EncryptedBlob, VaultHeader } from '../crypto/vault';
import type { RemovedNotice } from '../domain/sync-config';
import { atomicWrite, type StoreName, type WriteTx } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';

/** Registro cifrado como fica gravado no IndexedDB: só IV + bytes opacos. */
export interface StoredRecord {
  id: string;
  iv: Bytes;
  data: ArrayBuffer;
}

export interface LockoutState {
  failures: number;
  lockedUntil: number;
}

/** Marca de que a migração do cofre não roda sozinha: há registros corrompidos. Sem dado pessoal. */
export interface MigrationBlocked {
  reason: 'corrupt';
  count: number;
}

/**
 * Estado de sincronização de um item (chave = rid em hex). Só metadado técnico em claro; tudo o que identifica
 * o item (tipo, id, datas em que este aparelho o viu) fica em `info`, cifrado.
 */
export interface SyncEntry {
  /** Rev do servidor que este aparelho conhece (0 = nunca enviado/visto). */
  rev: number;
  dirty: boolean;
  /** Soma 1 a cada gravação local: o envio só limpa `dirty` se o valor não mudou no meio (4.5). */
  gen?: number;
  /** O servidor recusou este item: só volta a ser enviado depois de uma nova gravação local. */
  rejected?: true;
  /** Impressão do último conteúdo enviado: o mesmo conteúdo não sobe de novo (evita laço entre aparelhos). */
  sent?: string;
  /** Rev do servidor em que `sent` foi aceito: só com a mesma rev atual o reenvio é dispensado. */
  sentRev?: number;
  /** Rev em que este item já foi contado como suspeito (um resync não conta de novo a mesma versão). */
  susRev?: number;
  /** Id expurgado: lembrado até o GC dos tombstones do servidor (90 dias). */
  tomb?: true;
  info?: EncryptedBlob;
}

/** Marca gravada quando a sincronização acaba sem PIN à mão: o próximo desbloqueio gera o M local novo (N14). */
export interface MasterRenewalMark {
  pending: true;
}

/**
 * Índice de entrada (ID-058u): acha a fechadura de um usuário SEM gravar o usuário. `tag` = HMAC-SHA-256 (chave não extraível,
 * só deste aparelho) de "pe:login:v1:" + usuário normalizado. Local: fora de backup, sincronização e cópia. Ver `login-index.ts`.
 */
export interface LoginIndex {
  v: 1;
  key: CryptoKey;
  entries: { tag: Bytes; lock: number }[];
}

export interface PortariaSchema extends DBSchema {
  meta: {
    key:
      | 'vault'
      | 'vault-epoch'
      | 'lockout'
      | 'approval-lockout'
      | 'settings'
      | 'migrationBlocked'
      | 'sync-config'
      | 'sync-removed'
      | 'master-renewal'
      | 'pending-activation'
      | 'pending-rotation'
      | 'login-index'
      | `audit:${string}`
      | `quarantine:${string}`
      | `prev:${string}`;
    value: VaultHeader | VaultHeaderV4 | LockoutState | StoredRecord | MigrationBlocked | RemovedNotice | MasterRenewalMark | PendingRotation | LoginIndex;
  };
  packages: { key: string; value: StoredRecord };
  signatures: { key: string; value: StoredRecord };
  contacts: { key: string; value: StoredRecord };
  /** Equipe (nome e papel), cifrada como os outros registros. Não sincroniza ainda. */
  staff: { key: string; value: StoredRecord };
  /** Estado de sincronização por rid (hex). Vazio enquanto o aparelho não sincroniza. */
  sync: { key: string; value: SyncEntry };
}

export type Db = IDBPDatabase<PortariaSchema>;
export type MetaKey = PortariaSchema['meta']['key'];

export const DB_NAME = 'portaria-encomendas';

/**
 * 5 (ID-057d): sem mudança de esquema. Sobe só para que abas com o código antigo (que gravam cofre v2) recebam `versionchange`,
 * fechem e peçam "Recarregue": uma aba antiga restaurando um backup poria um cabeçalho v2 por cima do v4.
 */
export const DB_VERSION = 5;

/** Abre (e migra o esquema, por versão, sem tocar nos registros) o banco. `onBlocked`: outra janela com versão antiga ainda aberta. */
export function openDatabase(name: string = DB_NAME, opts: { onBlocked?: () => void } = {}): Promise<Db> {
  return openDB<PortariaSchema>(name, DB_VERSION, {
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        db.createObjectStore('meta');
        db.createObjectStore('packages', { keyPath: 'id' });
        db.createObjectStore('signatures', { keyPath: 'id' });
      }
      if (oldVersion < 2) {
        db.createObjectStore('contacts', { keyPath: 'id' });
      }
      if (oldVersion < 3) {
        db.createObjectStore('sync');
        // Cofre v1 existente: a migração para o v2 roda no próximo desbloqueio (cabeçalho com version 1). O upgrade não toca nos registros.
      }
      if (oldVersion < 4) {
        db.createObjectStore('staff', { keyPath: 'id' });
      }
    },
    blocked() {
      opts.onBlocked?.();
    },
  });
}

export async function readLockout(db: Db): Promise<LockoutState> {
  return ((await db.get('meta', 'lockout')) as LockoutState | undefined) ?? { failures: 0, lockedUntil: 0 };
}

/** Contador SEPARADO das tentativas de confirmação de administrador por outra pessoa (`changeOwnPassword`, ID-058e). */
export async function readApprovalLockout(db: Db): Promise<LockoutState> {
  return ((await db.get('meta', 'approval-lockout')) as LockoutState | undefined) ?? { failures: 0, lockedUntil: 0 };
}

export async function writeApprovalLockout(db: Db, state: LockoutState): Promise<void> {
  await db.put('meta', state, 'approval-lockout');
}

export async function writeLockout(db: Db, state: LockoutState): Promise<void> {
  await db.put('meta', state, 'lockout');
}

/**
 * Apaga tudo (a restauração de backup limpa na própria transação).
 * Sem trava de propósito: quem chama já está na seção crítica (Session.exclusive) ou usa wipeAll.
 * A trava não é reentrante; pegá-la aqui de novo travaria a própria aba.
 */
export async function wipe(db: Db): Promise<void> {
  await atomicWrite(db, ALL_STORES, (tx, add) => clearAllStores(tx, add));
  // O marcador `pe:cofre-v4` NÃO é apagado (é monotônico): um cofre novo nasce com epoch acima dele (`newVaultBaseEpoch`).
}

/** Todos os stores do aparelho. */
export const ALL_STORES: StoreName[] = ['meta', 'packages', 'signatures', 'contacts', 'staff', 'sync'];

/** Esvazia todos os stores (inclusive `lockout`), na transação de quem chama. Cofre novo sobre banco com dados não pode herdar nada. */
export function clearAllStores(tx: WriteTx, add: (op: Promise<unknown>) => void): void {
  for (const name of ALL_STORES) add(tx.objectStore(name).clear());
}

/** "Apagar todos os dados" fora de uma sessão: apaga dentro da trava de escrita e avisa as outras abas. */
export async function wipeAll(db: Db, coord: TabCoordinator = browserCoordinator()): Promise<void> {
  await coord.withWriteLock(() => wipe(db));
  coord.announce('wiped');
}

/**
 * Avisa quando a conexão com o banco acaba: outra aba pediu upgrade (versionchange, e então esta
 * conexão fecha para não bloquear) ou o navegador fechou o banco. Devolve a função que cancela.
 */
export function watchClose(db: Db, cb: () => void): () => void {
  const onVersionChange = () => {
    db.close();
    cb();
  };
  db.addEventListener('versionchange', onVersionChange);
  db.addEventListener('close', cb);
  return () => {
    db.removeEventListener('versionchange', onVersionChange);
    db.removeEventListener('close', cb);
  };
}

/**
 * Atraso progressivo depois de 5 PINs errados (30s, 1min, 2min... até 15min).
 * É uma barreira de uso; a proteção real contra quem copia o banco é o PBKDF2.
 */
export function lockoutDelayMs(failures: number): number {
  if (failures < 5) return 0;
  return Math.min(30_000 * 2 ** (failures - 5), 15 * 60_000);
}
