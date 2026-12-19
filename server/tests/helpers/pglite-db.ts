import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../../src/db.ts';

/** Postgres real em WASM, em memória. Conexão única: sem teste de concorrência aqui. */
export function createPgliteDb(): Db {
  const lite = new PGlite();
  return {
    async query<T extends object>(sql: string, params?: readonly unknown[]) {
      const r = await lite.query<T>(sql, params ? [...params] : undefined);
      return { rows: r.rows };
    },
    async exec(sql) {
      await lite.exec(sql);
    },
    transaction: (fn) =>
      lite.transaction((tx) =>
        fn({
          async query<T extends object>(sql: string, params?: readonly unknown[]) {
            const r = await tx.query<T>(sql, params ? [...params] : undefined);
            return { rows: r.rows };
          },
          async exec(sql) {
            await tx.exec(sql);
          },
        }),
      ),
    close: () => lite.close(),
  };
}
