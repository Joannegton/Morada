import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

/**
 * Teste de restauração de verdade (S19), com Postgres, pg_dump, pg_restore e age reais: gera 2 pares de chaves age de teste,
 * faz o backup com o backup.sh (pg_dump | age), restaura com a MESMA cadeia do restore.sh (age -d | pg_restore numa transação,
 * como portaria_owner) num banco limpo e confere os dados. Roda quando há as ferramentas e as URLs; o CI as fornece.
 *   TEST_ADMIN_DATABASE_URL (superusuário), TEST_DATABASE_URL (portaria_owner), TEST_APP_DATABASE_URL,
 *   TEST_MAINT_DATABASE_URL e TEST_BACKUP_DATABASE_URL (portaria_backup): os papéis de deploy/roles.sql.
 */
const server = fileURLToPath(new URL('../', import.meta.url));
const has = (cmd: string, arg = '--version'): boolean => spawnSync(cmd, [arg]).status === 0;
const urls = ['TEST_ADMIN_DATABASE_URL', 'TEST_DATABASE_URL', 'TEST_APP_DATABASE_URL', 'TEST_MAINT_DATABASE_URL', 'TEST_BACKUP_DATABASE_URL'].map((k) => process.env[k]);
const ready = urls.every(Boolean) && has('age') && has('age-keygen') && has('pg_dump') && has('pg_restore') && has('psql') && spawnSync('sh', ['-c', 'true']).status === 0;

const dirs: string[] = [];
const dbs: string[] = [];
after(() => {
  if (ready) for (const d of dbs) psql(urls[0]!, `DROP DATABASE IF EXISTS ${d}`, 'postgres');
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function conn(url: string) {
  const u = new URL(url);
  return { host: u.hostname, port: u.port || '5432', user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}
function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
function psql(url: string, sql: string, db?: string, vars: string[] = []): string {
  const c = conn(url);
  const r = spawnSync('psql', ['-h', c.host, '-p', c.port, '-U', c.user, '-d', db ?? new URL(url).pathname.slice(1), '-v', 'ON_ERROR_STOP=1', '-tA', ...vars, '-c', sql], {
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: c.password },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function sh(script: string, env: Record<string, string>): SpawnSyncReturns<string> {
  return spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...env } });
}

/** Banco novo, com os papéis de deploy/roles.sql aplicados (como o initdb faz) e dono portaria_owner. */
function newDb(name: string): void {
  const [admin, owner, app, maint, backup] = urls as string[];
  psql(admin!, `CREATE DATABASE ${name} OWNER portaria_owner`, 'postgres');
  dbs.push(name);
  const c = conn(admin!);
  const r = spawnSync(
    'psql',
    ['-h', c.host, '-p', c.port, '-U', c.user, '-d', name, '-v', 'ON_ERROR_STOP=1', '-q',
      '-v', `owner_pw=${conn(owner!).password}`, '-v', `app_pw=${conn(app!).password}`, '-v', `backup_pw=${conn(backup!).password}`, '-v', `maint_pw=${conn(maint!).password}`,
      '-f', join(server, 'deploy/roles.sql')],
    { encoding: 'utf8', env: { ...process.env, PGPASSWORD: c.password } },
  );
  assert.equal(r.status, 0, r.stderr);
}

test('teste de restauração (S19): backup.sh cifrado com age -> restauração num banco limpo com a chave privada -> dados conferem', { skip: !ready }, () => {
  const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const src = `bk_src_${stamp}`;
  const dst = `bk_dst_${stamp}`;
  const root = mkdtempSync(join(tmpdir(), 'portaria-restauracao-'));
  dirs.push(root);
  const [admin, owner, , , backup] = urls as string[];

  // Banco de origem: migrations reais + dados.
  newDb(src);
  const mig = spawnSync('node', ['src/migrate-cli.ts'], { cwd: server, encoding: 'utf8', env: { ...process.env, MIGRATION_DATABASE_URL: withDb(owner!, src) } });
  assert.equal(mig.status, 0, mig.stderr + mig.stdout);
  psql(admin!, "INSERT INTO condos (name) VALUES ('Condominio Restauracao Teste'), ('Outro Condominio')", src);
  const before = psql(admin!, 'SELECT count(*) || \':\' || (SELECT count(*) FROM schema_migrations) FROM condos', src);
  assert.match(before, /^2:\d+$/);

  // Dois pares de chaves age de teste (as "2 cópias offline").
  const keys = ['A', 'B'].map((n) => {
    const file = join(root, `chave-${n}.txt`);
    const r = spawnSync('age-keygen', ['-o', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return { file, pub: /(age1\S+)/.exec(r.stderr + readFileSync(file, 'utf8'))![1]! };
  });
  const recipients = join(root, 'age-recipients.txt');
  writeFileSync(recipients, keys.map((k) => k.pub).join('\n') + '\n');
  const pwFile = join(root, 'backup-pw');
  const b = conn(backup!);
  writeFileSync(pwFile, b.password);
  mkdirSync(join(root, 'backups'), { recursive: true });

  const run = sh(`sh "${join(server, 'deploy/backup/backup.sh')}" dump`, {
    BACKUP_DIR: join(root, 'backups'),
    BACKUP_PASSWORD_FILE: pwFile,
    AGE_RECIPIENTS_FILE: recipients,
    PGHOST: b.host,
    PGPORT: b.port,
    PGUSER: b.user,
    PGDATABASE: src,
    TMPDIR: root,
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const daily = join(root, 'backups', 'daily');
  const file = join(daily, readdirSync(daily).find((f) => f.endsWith('.dump.age'))!);
  assert.ok(existsSync(`${file}.sha256`));
  // Nunca em claro: o arquivo não é um dump do Postgres e não há .dump solto em lugar nenhum.
  assert.ok(!readFileSync(file).subarray(0, 5).equals(Buffer.from('PGDMP')));
  assert.ok(!readdirSync(root, { recursive: true, encoding: 'utf8' }).some((f) => f.endsWith('.dump')));
  const sha = sh(`cd "${daily}" && sha256sum -c "${file}.sha256"`, {});
  assert.equal(sha.status, 0, sha.stderr);

  // Restauração com cada uma das chaves, num banco limpo, pela mesma cadeia do restore.sh (age -d | pg_restore, uma transação).
  const o = conn(owner!);
  for (const [i, key] of keys.entries()) {
    const target = i === 0 ? dst : `${dst}_b`;
    newDb(target);
    const r = sh(
      `age -d -i "${key.file}" "${file}" | pg_restore -h "${o.host}" -p "${o.port}" -U portaria_owner -d "${target}" --clean --if-exists --no-owner --exit-on-error --single-transaction`,
      { PGPASSWORD: o.password },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(psql(admin!, "SELECT count(*) || ':' || (SELECT count(*) FROM schema_migrations) FROM condos", target), before, `chave ${i === 0 ? 'A' : 'B'}`);
    assert.equal(psql(admin!, "SELECT name FROM condos WHERE name LIKE 'Condominio Rest%'", target), 'Condominio Restauracao Teste');
  }

  // Chave que não é destinatária não abre o dump, e a falha não deixa nada em claro.
  const outsider = join(root, 'estranha.txt');
  assert.equal(spawnSync('age-keygen', ['-o', outsider]).status, 0);
  assert.notEqual(spawnSync('age', ['-d', '-i', outsider, file]).status, 0);
});
