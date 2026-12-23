import { randomUUID } from 'node:crypto';
import type { Db } from '../../src/db.ts';
import { createPgDb } from '../../src/db-pg.ts';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '../../src/migrate.ts';
import { MIGRATIONS_DIR } from './env.ts';

export const REAL_PG_URL = process.env.TEST_DATABASE_URL;
export const SKIP_REAL_PG = !REAL_PG_URL && 'TEST_DATABASE_URL não definida';

/**
 * Migrations do sync legado (0001-0007) copiadas para uma pasta do diretório temporário do sistema. As do esquema
 * central (0008 em diante) usam `public.` fixo nas funções (search_path pinado, S2) e só valem no schema public:
 * são testadas em pg.test.ts. Os testes do sync legado, que usam um schema próprio por teste, não precisam delas.
 * Some junto com o sync no PR 2b.
 */
function legacyMigrationsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'portaria-migrations-legado-'));
  for (const f of readdirSync(MIGRATIONS_DIR)) if (Number(f.slice(0, 4)) <= 7) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
  // Só o rename do início da 0008 (o código do sync legado já usa sync_condos).
  writeFileSync(
    join(dir, '0008_sync_condos_rename.sql'),
    'ALTER TABLE condos RENAME TO sync_condos;\n' +
      'ALTER INDEX condos_pkey RENAME TO sync_condos_pkey;\n' +
      'ALTER INDEX condos_recovery_auth_hash_key RENAME TO sync_condos_recovery_auth_hash_key;\n',
  );
  return dir;
}

/** Um schema novo por teste, no Postgres real (TEST_DATABASE_URL), com pool de 10 conexões, só com as migrations do sync legado (0001-0007). */
export async function withRealPg(fn: (db: Db) => Promise<void>): Promise<void> {
  const schema = `t034_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = createPgDb(REAL_PG_URL!);
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const u = new URL(REAL_PG_URL!);
  u.searchParams.set('options', `-c search_path=${schema}`);
  const db = createPgDb(u.toString(), { max: 10 });
  const migrations = legacyMigrationsDir();
  try {
    await runMigrations(db, migrations);
    await fn(db);
  } finally {
    rmSync(migrations, { recursive: true, force: true });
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
