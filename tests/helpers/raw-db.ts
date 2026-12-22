import type { Db } from '../../src/db/database';

/** Tudo o que há no store `meta` e no `sync`, como o IndexedDB guarda (para provar que um segredo não está lá). */
export async function readAllMeta(db: Db): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const store of ['meta', 'sync'] as const) {
    const keys = await db.getAllKeys(store);
    for (const k of keys) out.push([store, String(k), await db.get(store, k)]);
  }
  return out;
}
