import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createPgDb } from '../src/db-pg.ts';
import { runMigrations } from '../src/migrate.ts';
import { centralScenarios } from './helpers/central.ts';
import { RESET_PUBLIC } from './helpers/realpg.ts';

// Roda só com um Postgres de verdade (CI: service container; local: TEST_DATABASE_URL).
//   TEST_DATABASE_URL      dono do schema (portaria_owner) ou superusuário; o teste APAGA as tabelas do app.
//   TEST_APP_DATABASE_URL  papel portaria_app (deploy/roles.sql aplicado); habilita o teste de privilégios.
const url = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const REAL_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
const skip = !url && 'TEST_DATABASE_URL não definida';

// Derruba só as tabelas (não o schema): preserva os privilégios padrão dos papéis.
const RESET = RESET_PUBLIC;

test('adaptador pg: migrations, idempotência, rollback e lock entre instâncias', { skip }, async () => {
  const a = createPgDb(url!);
  const b = createPgDb(url!);
  try {
    await a.exec(RESET);

    // Duas instâncias subindo ao mesmo tempo: o esquema é aplicado uma única vez.
    const [r1, r2] = await Promise.all([runMigrations(a, REAL_DIR), runMigrations(b, REAL_DIR)]);
    assert.deepEqual([...r1, ...r2], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(await runMigrations(a, REAL_DIR), []);

    await assert.rejects(
      a.transaction(async (tx) => {
        await tx.query("INSERT INTO cli_codes (code_hash, purpose, expires_at) VALUES (decode(repeat('01', 32), 'hex'), 'enroll', now())");
        throw new Error('falha');
      }),
    );
    const n = await a.query('SELECT 1 FROM cli_codes');
    assert.equal(n.rows.length, 0);
  } finally {
    await a.close();
    await b.close();
  }
});

test('pool: transações que falham mais vezes que o tamanho do pool não o esgotam', { skip }, async () => {
  const db = createPgDb(url!, { max: 3 });
  try {
    for (let i = 0; i < 10; i++) {
      await assert.rejects(
        db.transaction(async (tx) => {
          await tx.query('SELECT 1');
          throw new Error('falha');
        }),
      );
      // Erro de SQL dentro da transação (estado "aborted") também devolve a conexão limpa.
      await assert.rejects(db.transaction((tx) => tx.query('SELECT coluna_inexistente')));
    }
    const r = await db.query<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(r.rows[0]?.ok, 1);
    // Em paralelo, mais tarefas que conexões: todas terminam.
    await Promise.all(Array.from({ length: 12 }, () => db.transaction((tx) => tx.query('SELECT pg_sleep(0.05)'))));
  } finally {
    await db.close();
  }
});

test('pool: statement_timeout derruba consulta lenta e a conexão continua utilizável', { skip }, async () => {
  const db = createPgDb(url!, { max: 1, statementTimeoutMs: 300 });
  try {
    await assert.rejects(db.query('SELECT pg_sleep(5)'), /statement timeout/);
    const r = await db.query<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(r.rows[0]?.ok, 1);
  } finally {
    await db.close();
  }
});

test('papel portaria_app: usa as tabelas, mas não consegue DDL nem criar papéis/bancos', { skip: skip || (!appUrl && 'TEST_APP_DATABASE_URL não definida') }, async () => {
  const owner = createPgDb(url!);
  const app = createPgDb(appUrl!);
  try {
    await owner.exec(RESET);
    await runMigrations(owner, REAL_DIR);

    // Tabelas criadas pelo dono depois do GRANT já saem com os privilégios padrão.
    await app.query("INSERT INTO cli_codes (code_hash, purpose, expires_at) VALUES (decode(repeat('01', 32), 'hex'), 'enroll', now())");
    await app.query('UPDATE cli_codes SET used = true');
    assert.equal((await app.query('SELECT 1 FROM cli_codes')).rows.length, 1);
    await app.query("INSERT INTO sync_condos (id, key_id) VALUES (gen_random_uuid(), decode(repeat('00', 16), 'hex'))");
    await app.query("INSERT INTO security_events (condo_id, type) SELECT id, 'device-added' FROM sync_condos"); // usa a sequence
    await app.query('DELETE FROM cli_codes');
    // A API não reescreve eventos de segurança nem mexe em schema_migrations.
    await assert.rejects(app.query("UPDATE security_events SET via_recovery = true"), /permission denied/);
    await assert.rejects(app.query('DELETE FROM security_events'), /permission denied/);
    await assert.rejects(app.query('SELECT 1 FROM schema_migrations'), /permission denied/);

    await assert.rejects(app.query('CREATE TABLE intruso (x int)'), /permission denied/);
    await assert.rejects(app.query('DROP TABLE records'), /must be owner|permission denied/);
    await assert.rejects(app.query('ALTER TABLE records ADD COLUMN x int'), /must be owner|permission denied/);
    await assert.rejects(app.query('TRUNCATE records'), /permission denied/);
    await assert.rejects(app.query('CREATE ROLE intruso'), /permission denied/);
    await assert.rejects(app.query('CREATE DATABASE intruso'), /permission denied/);
    await assert.rejects(app.query('CREATE SCHEMA intruso'), /permission denied/);

    const flags = await app.query<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
      'SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(flags.rows[0], { rolsuper: false, rolcreaterole: false, rolcreatedb: false });
    const t = await app.query<{ idle_in_transaction_session_timeout: string }>('SHOW idle_in_transaction_session_timeout');
    assert.equal(t.rows[0]?.idle_in_transaction_session_timeout, '15s');
  } finally {
    await app.close();
    await owner.close();
  }
});

// Esquema central com os papéis de produção (deploy/roles.sql aplicado, inclusive portaria_maint).
//   TEST_MAINT_DATABASE_URL (opcional) habilita o cenário da cadeia da instalação (condo nulo).
test('esquema central no Postgres real: RLS, privilégios, FKs compostas, auditoria e auth_*', { skip: skip || (!appUrl && 'TEST_APP_DATABASE_URL não definida') }, async (t) => {
  const admin = createPgDb(url!);
  const app = createPgDb(appUrl!);
  const maintUrl = process.env.TEST_MAINT_DATABASE_URL;
  const maint = maintUrl ? createPgDb(maintUrl) : undefined;
  try {
    await admin.exec(RESET);
    await runMigrations(admin, REAL_DIR);
    for (const [name, fn] of centralScenarios) await t.test(name, () => fn({ admin, app, ...(maint ? { maint } : {}) }));
  } finally {
    await maint?.close();
    await app.close();
    await admin.close();
  }
});
