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

/**
 * Derruba as tabelas e funções do app no schema public (não o schema: preserva os privilégios padrão dos papéis).
 * Para os testes que usam o public de um Postgres real; lista nova aqui quando uma migration criar tabela ou função.
 */
export const RESET_PUBLIC = `
  DROP TABLE IF EXISTS access_log, audit_log, resident_invites, contacts, package_events, packages, signatures,
    instance_settings, login_failures, sessions, users, units, condos, sync_condos,
    security_events, pairings, records, devices, cli_codes, journal_state, schema_migrations CASCADE;
  DROP FUNCTION IF EXISTS journal_state_monotonic();
  DROP FUNCTION IF EXISTS audit_chain_trg();
  DROP FUNCTION IF EXISTS audit_verify(uuid, bigint);
  DROP FUNCTION IF EXISTS maint_purge_login_failures();
  DROP FUNCTION IF EXISTS auth_lock_state(text, text);
  DROP FUNCTION IF EXISTS audit_head(uuid);
  DROP FUNCTION IF EXISTS auth_login(text, text);
  DROP FUNCTION IF EXISTS auth_session(bytea);
  DROP FUNCTION IF EXISTS auth_fail(text, text, text);
  DROP FUNCTION IF EXISTS auth_ok(uuid, bytea, timestamptz, text, text);
  DROP FUNCTION IF EXISTS auth_touch(bytea);
  DROP FUNCTION IF EXISTS auth_logout(bytea);
  DROP FUNCTION IF EXISTS auth_drop_sessions(uuid, bytea)`;
