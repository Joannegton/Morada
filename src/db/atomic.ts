import type { IDBPTransaction, StoreNames } from 'idb';
import type { Db, PortariaSchema } from './database';

export type StoreName = StoreNames<PortariaSchema>;
export type WriteTx = IDBPTransaction<PortariaSchema, StoreName[], 'readwrite'>;

const noop = () => undefined;

/**
 * Abre uma transação readwrite e confirma tudo ou nada.
 * `fill` precisa ser SÍNCRONO: registra cada pedido com `add` antes de emitir o próximo.
 * Um erro síncrono no meio (ou um pedido que falhe) aborta a transação inteira, sem confirmar parte.
 */
export async function atomicWrite(
  db: Db,
  stores: StoreName[],
  fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void,
): Promise<void> {
  const tx: WriteTx = db.transaction(stores, 'readwrite');
  const ops: Promise<unknown>[] = [tx.done];
  try {
    const result: unknown = fill(tx, (op) => {
      ops.push(op);
    });
    if (result instanceof Promise) {
      result.catch(noop);
      throw new Error('atomicWrite: fill deve ser síncrono');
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
