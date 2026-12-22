import { randomUUID } from 'node:crypto';
import type { Db } from '../../src/db.ts';
import { createPgDb } from '../../src/db-pg.ts';
import { runMigrations } from '../../src/migrate.ts';
import { MIGRATIONS_DIR } from './env.ts';

export const REAL_PG_URL = process.env.TEST_DATABASE_URL;
export const SKIP_REAL_PG = !REAL_PG_URL && 'TEST_DATABASE_URL não definida';

/** Um schema novo por teste, no Postgres real (TEST_DATABASE_URL), com pool de 10 conexões. */
export async function withRealPg(fn: (db: Db) => Promise<void>): Promise<void> {
  const schema = `t034_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = createPgDb(REAL_PG_URL!);
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const u = new URL(REAL_PG_URL!);
  u.searchParams.set('options', `-c search_path=${schema}`);
  const db = createPgDb(u.toString(), { max: 10 });
  try {
    await runMigrations(db, MIGRATIONS_DIR);
    await fn(db);
  } finally {
    await db.close();
    await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  }
}
