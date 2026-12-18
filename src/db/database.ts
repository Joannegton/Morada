import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Bytes, VaultHeader } from '../crypto/vault';
import { atomicWrite } from './atomic';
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

export interface PortariaSchema extends DBSchema {
  meta: {
    key: 'vault' | 'lockout' | 'settings';
    value: VaultHeader | LockoutState | StoredRecord;
  };
  packages: { key: string; value: StoredRecord };
  signatures: { key: string; value: StoredRecord };
  contacts: { key: string; value: StoredRecord };
}

export type Db = IDBPDatabase<PortariaSchema>;

export const DB_NAME = 'portaria-encomendas';

export const DB_VERSION = 2;

/** Abre (e migra, por versão, sem tocar nos dados) o banco. `onBlocked`: outra janela com versão antiga ainda aberta. */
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
    },
    blocked() {
      opts.onBlocked?.();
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

/**
 * Apaga tudo (a restauração de backup limpa na própria transação).
 * Sem trava de propósito: quem chama já está na seção crítica (Session.exclusive) ou usa wipeAll.
 * A trava não é reentrante; pegá-la aqui de novo travaria a própria aba.
 */
export async function wipe(db: Db): Promise<void> {
  await atomicWrite(db, ['meta', 'packages', 'signatures', 'contacts'], (tx, add) => {
    add(tx.objectStore('meta').clear());
    add(tx.objectStore('packages').clear());
    add(tx.objectStore('signatures').clear());
    add(tx.objectStore('contacts').clear());
  });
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
