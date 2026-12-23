import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { listMigrations, runMigrations } from '../src/migrate.ts';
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

test('migrations reais aplicam o esquema completo da seção 4.1', async () => {
  const db = createPgliteDb();
  try {
    assert.deepEqual(await runMigrations(db, REAL_DIR), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(await tables(db), [
      'access_log', 'audit_log', 'cli_codes', 'condos', 'contacts', 'devices', 'instance_settings', 'journal_state', 'login_failures', 'package_events',
      'packages', 'pairings', 'records', 'resident_invites', 'schema_migrations', 'security_events', 'sessions', 'signatures', 'sync_condos', 'units', 'users',
    ]);
    const idx = await db.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', ['records_by_rev']);
    assert.equal(idx.rows.length, 1);
    const gc = await db.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', ['records_gc']);
    assert.equal(gc.rows.length, 1);
    const v = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
    assert.deepEqual(v.rows, [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }]);
    // Constraints do desenho valem de fato.
    await assert.rejects(
      db.query("INSERT INTO sync_condos (id, key_id) VALUES (gen_random_uuid(), '\\x00'::bytea)"),
      'key_id deve ter 16 bytes',
    );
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
    assert.equal(v.rows.length, 8);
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

test('limites de tamanho do esquema (seções 4.1/7)', async () => {
  const db = createPgliteDb();
  const C = "'11111111-1111-4111-8111-111111111111'";
  try {
    await runMigrations(db, REAL_DIR);
    await db.query(`INSERT INTO sync_condos (id, key_id) VALUES (${C}, decode(repeat('00', 16), 'hex'))`);
    let n = 0;
    const insert = (len: number, deleted: boolean) =>
      db.query(
        `INSERT INTO records (condo_id, rid, rev, blob, deleted, deleted_on) VALUES (${C}, decode(repeat($1, 16), 'hex'), $2, decode(repeat('00', $3::int), 'hex'), $4, $5)`,
        [String(10 + ++n), n, len, deleted, deleted ? '2026-01-01' : null],
      );
    await insert(284, true); // tombstone
    await insert(540, false); // vivo no mínimo
    await insert(262172, false);
    await assert.rejects(insert(539, false), 'vivo abaixo de 540');
    await assert.rejects(insert(262173, false), 'vivo acima do máximo');
    await assert.rejects(insert(540, true), 'tombstone com 284 exatos');
    await assert.rejects(insert(283, true));
    await assert.rejects(insert(284, false), 'vivo de 284 não existe');
    await assert.rejects(
      db.query(`INSERT INTO records (condo_id, rid, rev, blob, deleted) VALUES (${C}, decode(repeat('99', 16), 'hex'), 99, decode(repeat('00', 284), 'hex'), true)`),
      'tombstone exige deleted_on',
    );

    const dev = "'22222222-2222-4222-8222-222222222222'";
    const device = (id: string, revokedOn: string | null, reason: string | null) =>
      db.query(
        `INSERT INTO devices (id, condo_id, token_hash, revoked_on, revoked_reason) VALUES ($1, ${C}, decode(repeat($2, 32), 'hex'), $3, $4)`,
        [id, id.slice(0, 2), revokedOn, reason],
      );
    await device('22222222-2222-4222-8222-222222222222', null, null);
    await device('23333333-3333-4333-8333-333333333333', '2026-01-01', 'left');
    await assert.rejects(device('24444444-4444-4444-8444-444444444444', '2026-01-01', null), 'revoked_on sem reason');
    await assert.rejects(device('25555555-5555-4555-8555-555555555555', null, 'left'), 'reason sem revoked_on');
    await assert.rejects(device('26666666-6666-4666-8666-666666666666', '2026-01-01', 'outro'), 'reason fora da lista');

    const pairing = (id: string, authLen: number, blobLen: number, claimed: string | null = null) =>
      db.query(
        `INSERT INTO pairings (id, condo_id, created_by, auth_hash, blob, expires_at, claimed_device) VALUES ($1, ${C}, ${dev}, decode(repeat('02', $2::int), 'hex'), decode(repeat('00', $3::int), 'hex'), now(), $4)`,
        [id, authLen, blobLen, claimed],
      );
    await pairing('33333333-3333-4333-8333-333333333331', 32, 512);
    await assert.rejects(pairing('33333333-3333-4333-8333-333333333332', 32, 10), 'auth_hash único');
    await assert.rejects(pairing('33333333-3333-4333-8333-333333333333', 31, 10), 'auth_hash com 32 bytes');
    await db.query("UPDATE pairings SET auth_hash = decode(repeat('03', 32), 'hex')");
    await assert.rejects(pairing('33333333-3333-4333-8333-333333333334', 32, 513), 'blob até 512');
    await assert.rejects(
      pairing('33333333-3333-4333-8333-333333333335', 32, 10, '99999999-9999-4999-8999-999999999999'),
      'claimed_device referencia devices',
    );

    await assert.rejects(db.query("UPDATE sync_condos SET recovery_blob = decode(repeat('00', 513), 'hex')"), 'recovery_blob até 512');
    await db.query("UPDATE sync_condos SET recovery_blob = decode(repeat('00', 512), 'hex'), last_rotation_id = gen_random_uuid()");

    const tipos = [
      'device-added', 'device-revoked', 'device-left', 'pairing-rejected', 'pairing-expired', 'recovery-created',
      'recovery-changed', 'recovery-used', 'recovery-reset', 'key-rotated', 'condo-reenrolled', 'restore-applied',
    ];
    for (const t of tipos) await db.query(`INSERT INTO security_events (condo_id, type) VALUES (${C}, $1)`, [t]);
    await assert.rejects(db.query(`INSERT INTO security_events (condo_id, type) VALUES (${C}, 'qualquer')`));
    const ev = await db.query<{ via_recovery: boolean }>('SELECT via_recovery FROM security_events LIMIT 1');
    assert.equal(ev.rows[0]?.via_recovery, false);
    const idx = await db.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', ['security_events_by_day']);
    assert.equal(idx.rows.length, 1);

    // cli_codes: enroll sem condo; reenroll/rotation exigem condo.
    const code = (n: string, purpose: string, condo: string | null) =>
      db.query("INSERT INTO cli_codes (code_hash, purpose, condo_id, expires_at) VALUES (decode(repeat($1, 32), 'hex'), $2, $3, now())", [n, purpose, condo]);
    await code('01', 'enroll', null);
    await code('02', 'reenroll', '11111111-1111-4111-8111-111111111111');
    await code('03', 'rotation', '11111111-1111-4111-8111-111111111111');
    await assert.rejects(code('04', 'enroll', '11111111-1111-4111-8111-111111111111'), 'enroll sem condo');
    await assert.rejects(code('05', 'reenroll', null), 'reenroll com condo');
    await assert.rejects(code('06', 'outro', null));
  } finally {
    await db.close();
  }
});
