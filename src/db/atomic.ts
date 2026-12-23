import { unwrap, type IDBPTransaction, type StoreNames } from 'idb';
import type { Db, PortariaSchema, StoredRecord } from './database';
import type { StoredVaultHeader } from './vault-header';

export type StoreName = StoreNames<PortariaSchema>;
export type WriteTx = IDBPTransaction<PortariaSchema, StoreName[], 'readwrite'>;

/**
 * Conferência do cabeçalho do cofre DENTRO da transação de escrita: lê meta.get('vault') e só chama
 * `fill` se `accept` aprovar (síncrono). Senão aborta a transação e rejeita com `reject()`.
 * Exige o store 'meta' na transação.
 */
export interface VaultGuard {
  /** `header` vem cru do banco (sem validar): use `sameStoredHeader`, que é seguro com dado malformado. */
  accept: (header: StoredVaultHeader | undefined) => boolean;
  reject: () => Error;
  /**
   * Opcional: depois do cabeçalho, lê estes stores inteiros na mesma transação e só chama `fill`
   * se `accept` aprovar (síncrono). Senão aborta e rejeita com `reject()`. Os stores devem estar na transação.
   */
  snapshot?: {
    stores: StoreName[];
    /** Chaves do store meta lidas uma a uma; os registros existentes entram em data.meta. */
    metaKeys?: string[];
    accept: (data: Record<string, StoredRecord[]>) => boolean;
    reject: () => Error;
  };
}

const noop = () => undefined;

/**
 * Abre uma transação readwrite e confirma tudo ou nada.
 * `fill` precisa ser SÍNCRONO: registra cada pedido com `add` antes de emitir o próximo.
 * Um erro síncrono no meio (ou um pedido que falhe) aborta a transação inteira, sem confirmar parte.
 * Com `guard`, o cabeçalho é lido na própria transação e `fill` roda no callback dessa leitura
 * (a transação continua viva), sem janela entre a conferência e a gravação.
 */
export async function atomicWrite(
  db: Db,
  stores: StoreName[],
  fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void,
  guard?: VaultGuard,
): Promise<void> {
  const tx: WriteTx = db.transaction(stores, 'readwrite');
  const ops: Promise<unknown>[] = [tx.done];
  const runFill = () => {
    const result: unknown = fill(tx, (op) => {
      ops.push(op);
    });
    if (result instanceof Promise) {
      result.catch(noop);
      throw new Error('atomicWrite: fill deve ser síncrono');
    }
  };
  try {
    if (guard) {
      await new Promise<void>((resolve, reject) => {
        const fail = (e: Error) => {
          tx.abort(); // antes de qualquer gravação
          reject(e);
        };
        const proceed = () => {
          try {
            runFill();
            resolve();
          } catch (e) {
            reject(e);
          }
        };
        const req = unwrap(tx.objectStore('meta')).get('vault');
        req.onerror = () => reject(req.error ?? new Error('Falha ao ler o cabeçalho.'));
        req.onsuccess = () => {
          try {
            if (!guard.accept(req.result as StoredVaultHeader | undefined)) {
              fail(guard.reject());
              return;
            }
            const snap = guard.snapshot;
            if (!snap) {
              proceed();
              return;
            }
            const data: Record<string, StoredRecord[]> = {};
            const metaKeys = snap.metaKeys ?? [];
            if (metaKeys.length > 0) data.meta = [];
            let pending = snap.stores.length + metaKeys.length;
            if (pending === 0) {
              proceed();
              return;
            }
            const done = () => {
              try {
                if (--pending > 0) return;
                if (!snap.accept(data)) {
                  fail(snap.reject());
                  return;
                }
                proceed();
              } catch (e) {
                reject(e);
              }
            };
            for (const name of snap.stores) {
              const r = unwrap(tx.objectStore(name)).getAll();
              r.onerror = () => reject(r.error ?? new Error('Falha ao ler o banco.'));
              r.onsuccess = () => {
                data[name] = r.result as StoredRecord[];
                done();
              };
            }
            for (const k of metaKeys) {
              const r = unwrap(tx.objectStore('meta')).get(k);
              r.onerror = () => reject(r.error ?? new Error('Falha ao ler o banco.'));
              r.onsuccess = () => {
                if (r.result) data.meta!.push(r.result as StoredRecord);
                done();
              };
            }
          } catch (e) {
            reject(e);
          }
        };
      });
    } else {
      runFill();
    }
    await Promise.all(ops);
  } catch (e) {
    for (const op of ops) op.catch(noop); // evita rejeição não tratada dos pedidos abortados
    try {
      tx.abort();
    } catch {
      // já finalizada
    }
    throw e;
  }
}
