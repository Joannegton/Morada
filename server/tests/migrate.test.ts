import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { applyGrants, listMigrations, runMigrations } from '../src/migrate.ts';
import { createPgliteDb } from './helpers/pglite-db.ts';

const REAL_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

async function tempDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mig-'));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  return dir;
}

async function tables(db: ReturnType<typeof createPgliteDb>): Promise<string[]> {
  const r = await db.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
  );
  return r.rows.map((x) => x.table_name);
}

test('migrations reais aplicam o esquema central e a 0009 apaga o sync antigo', async () => {
  const db = createPgliteDb();
  try {
    assert.deepEqual(await runMigrations(db, REAL_DIR), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    assert.deepEqual(await tables(db), [
      'access_log', 'audit_log', 'condos', 'contacts', 'instance_settings', 'login_failures', 'package_events',
      'packages', 'resident_invites', 'schema_migrations', 'sessions', 'signatures', 'units', 'users',
    ]);
    const fn = await db.query("SELECT 1 FROM pg_proc WHERE proname = 'journal_state_monotonic'");
    assert.equal(fn.rows.length, 0);
    const v = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    assert.deepEqual(v.rows.map((r) => r.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  } finally {
    await db.close();
  }
});

test('idempotência: rodar de novo não aplica nada', async () => {
  const db = createPgliteDb();
  try {
    await runMigrations(db, REAL_DIR);
    assert.deepEqual(await runMigrations(db, REAL_DIR), []);
    const v = await db.query('SELECT version FROM schema_migrations');
    assert.equal(v.rows.length, 16);
  } finally {
    await db.close();
  }
});

test('migration nova é aplicada depois, sem repetir as antigas', async () => {
  const db = createPgliteDb();
  const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (x int);' });
  try {
    assert.deepEqual(await runMigrations(db, dir), [1]);
    await writeFile(join(dir, '0002_b.sql'), 'CREATE TABLE b (x int);');
    assert.deepEqual(await runMigrations(db, dir), [2]);
    assert.deepEqual(await tables(db), ['a', 'b', 'schema_migrations']);
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

test('falha no meio de uma migration faz rollback dela, preservando as anteriores', async () => {
  const db = createPgliteDb();
  const dir = await tempDir({
    '0001_ok.sql': 'CREATE TABLE ok (x int);',
    '0002_quebra.sql': 'CREATE TABLE meio (x int); INSERT INTO meio VALUES (1); SELECT coluna_que_nao_existe FROM meio;',
    '0003_nunca.sql': 'CREATE TABLE nunca (x int);',
  });
  try {
    await assert.rejects(runMigrations(db, dir));
    assert.deepEqual(await tables(db), ['ok', 'schema_migrations']);
    const v = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    assert.deepEqual(v.rows, [{ version: 1 }]);
    // Corrigida a migration, a próxima execução retoma de onde parou.
    await writeFile(join(dir, '0002_quebra.sql'), 'CREATE TABLE meio (x int);');
    assert.deepEqual(await runMigrations(db, dir), [2, 3]);
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

test('nomes inválidos (inclusive .SQL e outros arquivos) ou versões repetidas são recusados', async () => {
  const bad = await tempDir({ 'init.sql': 'SELECT 1;' });
  const upper = await tempDir({ '0001_a.sql': 'SELECT 1;', '0002_b.SQL': 'SELECT 1;' });
  const other = await tempDir({ '0001_a.sql': 'SELECT 1;', 'notas.txt': 'x' });
  const dup = await tempDir({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 1;' });
  try {
    await assert.rejects(listMigrations(bad), /inválido/);
    await assert.rejects(listMigrations(upper), /0002_b\.SQL/);
    await assert.rejects(listMigrations(other), /notas\.txt/);
    await assert.rejects(listMigrations(dup), /repetida/);
    const db = createPgliteDb();
    await assert.rejects(runMigrations(db, upper));
    assert.deepEqual(await tables(db), []); // nada foi aplicado
    await db.close();
  } finally {
    for (const d of [bad, upper, other, dup]) await rm(d, { recursive: true });
  }
});

test('migration aplicada e depois editada: erro (checksum), nada novo é aplicado', async () => {
  const db = createPgliteDb();
  const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (x int);' });
  try {
    await runMigrations(db, dir);
    const sum = await db.query<{ checksum: string }>('SELECT checksum FROM schema_migrations');
    assert.match(sum.rows[0]?.checksum ?? '', /^[0-9a-f]{64}$/);
    await writeFile(join(dir, '0001_a.sql'), 'CREATE TABLE a (x int, y int);');
    await writeFile(join(dir, '0002_b.sql'), 'CREATE TABLE b (x int);');
    await assert.rejects(runMigrations(db, dir), /editada/);
    assert.deepEqual(await tables(db), ['a', 'schema_migrations']);
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

test('fim de linha CRLF não muda o checksum', async () => {
  const db = createPgliteDb();
  const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (x int);\n-- fim\n' });
  try {
    await runMigrations(db, dir);
    await writeFile(join(dir, '0001_a.sql'), 'CREATE TABLE a (x int);\r\n-- fim\r\n');
    assert.deepEqual(await runMigrations(db, dir), []);
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

test('migration com número menor que a última aplicada é recusada', async () => {
  const db = createPgliteDb();
  const dir = await tempDir({ '0002_b.sql': 'CREATE TABLE b (x int);' });
  try {
    await runMigrations(db, dir);
    await writeFile(join(dir, '0001_a.sql'), 'CREATE TABLE a (x int);');
    await assert.rejects(runMigrations(db, dir), /anterior à última aplicada/);
    assert.deepEqual(await tables(db), ['b', 'schema_migrations']);
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

test('migration aplicada cujo arquivo sumiu: erro', async () => {
  const db = createPgliteDb();
  const dir = await tempDir({ '0001_a.sql': 'CREATE TABLE a (x int);', '0002_b.sql': 'CREATE TABLE b (x int);' });
  try {
    await runMigrations(db, dir);
    await rm(join(dir, '0002_b.sql'));
    await assert.rejects(runMigrations(db, dir), /não existe em migrations/);
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

test('applyGrants (o que o migrate-cli chama): sem o papel não faz nada; com ele, desfaz um GRANT indevido e nega o resto', async () => {
  const bare = createPgliteDb();
  try {
    await runMigrations(bare, REAL_DIR);
    assert.equal(await applyGrants(bare), false, 'sem portaria_app: nada a aplicar');
  } finally {
    await bare.close();
  }
  const db = createPgliteDb();
  try {
    await db.exec('CREATE ROLE portaria_app NOSUPERUSER; CREATE ROLE portaria_maint NOSUPERUSER BYPASSRLS');
    await runMigrations(db, REAL_DIR);
    const can = async (sql: string): Promise<boolean> => (await db.query<{ v: boolean }>(sql)).rows[0]!.v;
    const reads = "SELECT has_table_privilege('portaria_app', 'sessions', 'SELECT') AS v";
    const execs = "SELECT has_function_privilege('portaria_app', 'portaria_apply_grants()', 'EXECUTE') AS v";
    assert.equal(await can(reads), false);
    // Estado "restaurado à mão": a API ganhou leitura de sessions, execução da função e UPDATE em audit_log; PUBLIC executa funções.
    await db.exec('GRANT SELECT ON sessions TO portaria_app; GRANT UPDATE ON audit_log TO portaria_app; GRANT EXECUTE ON FUNCTION portaria_apply_grants() TO PUBLIC');
    assert.equal(await can(reads), true);
    assert.equal(await applyGrants(db), true);
    assert.equal(await can(reads), false);
    assert.equal(await can(execs), false);
    assert.equal(await can("SELECT has_table_privilege('portaria_app', 'audit_log', 'UPDATE') AS v"), false);
    assert.equal(await can("SELECT has_table_privilege('portaria_app', 'audit_log', 'INSERT') AS v"), true);
    assert.equal(await can("SELECT has_function_privilege('portaria_app', 'auth_login(text, text)', 'EXECUTE') AS v"), true, 'auth_* segue executável pela API');
    assert.equal(await can("SELECT has_function_privilege('public', 'portaria_apply_grants()', 'EXECUTE') AS v"), false);
    assert.equal(await applyGrants(db), true, 'idempotente');
  } finally {
    await db.close();
  }
});
