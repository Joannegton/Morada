import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../../src/db.ts';

/** Postgres real em WASM, em memória. Conexão única: sem teste de concorrência aqui. */
export function createPgliteDb(): Db {
  return wrap(new PGlite());
}

/** Banco que sabe tirar um "dump" (cópia do diretório de dados) e voltar a abrir a partir dele: simula o pg_dump/pg_restore. */
export function createDumpablePglite(from?: Blob | File): { db: Db; dump: () => Promise<Blob | File> } {
  const lite = new PGlite(from ? { loadDataDir: from } : {});
  return { db: wrap(lite), dump: () => lite.dumpDataDir('none') };
}

function wrap(lite: PGlite): Db {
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
