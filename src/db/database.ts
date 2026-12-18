import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Bytes, VaultHeader } from '../crypto/vault';
import { atomicWrite } from './atomic';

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

export interface PortariaSchema extends DBSchema {
  meta: {
    key: 'vault' | 'lockout' | 'settings';
    value: VaultHeader | LockoutState | StoredRecord;
  };
  packages: { key: string; value: StoredRecord };
  signatures: { key: string; value: StoredRecord };
}

export type Db = IDBPDatabase<PortariaSchema>;

export const DB_NAME = 'portaria-encomendas';

export function openDatabase(name: string = DB_NAME): Promise<Db> {
  return openDB<PortariaSchema>(name, 1, {
    upgrade(db) {
      db.createObjectStore('meta');
      db.createObjectStore('packages', { keyPath: 'id' });
      db.createObjectStore('signatures', { keyPath: 'id' });
    },
  });
}

export async function readVaultHeader(db: Db): Promise<VaultHeader | undefined> {
  return (await db.get('meta', 'vault')) as VaultHeader | undefined;
}

export async function readLockout(db: Db): Promise<LockoutState> {
  return ((await db.get('meta', 'lockout')) as LockoutState | undefined) ?? { failures: 0, lockedUntil: 0 };
}

export async function writeLockout(db: Db, state: LockoutState): Promise<void> {
  await db.put('meta', state, 'lockout');
}

/** Apaga tudo (usado em "Apagar todos os dados"; a restauração de backup limpa na própria transação). */
export async function wipe(db: Db): Promise<void> {
  await atomicWrite(db, ['meta', 'packages', 'signatures'], (tx, add) => {
    add(tx.objectStore('meta').clear());
    add(tx.objectStore('packages').clear());
    add(tx.objectStore('signatures').clear());
  });
}

/**
 * Atraso progressivo depois de 5 PINs errados (30s, 1min, 2min... até 15min).
 * É uma barreira de uso; a proteção real contra quem copia o banco é o PBKDF2.
 */
export function lockoutDelayMs(failures: number): number {
  if (failures < 5) return 0;
  return Math.min(30_000 * 2 ** (failures - 5), 15 * 60_000);
}
