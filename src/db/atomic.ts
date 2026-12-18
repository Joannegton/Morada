import { unwrap, type IDBPTransaction, type StoreNames } from 'idb';
import type { VaultHeader } from '../crypto/vault';
import type { Db, PortariaSchema } from './database';

export type StoreName = StoreNames<PortariaSchema>;
export type WriteTx = IDBPTransaction<PortariaSchema, StoreName[], 'readwrite'>;

/**
 * Conferência do cabeçalho do cofre DENTRO da transação de escrita: lê meta.get('vault') e só chama
 * `fill` se `accept` aprovar (síncrono). Senão aborta a transação e rejeita com `reject()`.
 * Exige o store 'meta' na transação.
 */
export interface VaultGuard {
  accept: (header: VaultHeader | undefined) => boolean;
  reject: () => Error;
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
        const req = unwrap(tx.objectStore('meta')).get('vault');
        req.onerror = () => reject(req.error ?? new Error('Falha ao ler o cabeçalho.'));
        req.onsuccess = () => {
          try {
            if (!guard.accept(req.result as VaultHeader | undefined)) {
              tx.abort(); // antes de qualquer gravação
              reject(guard.reject());
              return;
            }
            runFill();
            resolve();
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
