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
const ready = urls.every(Boolean) && has('age') && has('age-keygen') && has('pg_dump') && has('pg_restore') && has('psql') && spawnSync('ssh-keygen', ['-?']).error === undefined && spawnSync('sh', ['-c', 'true']).status === 0;
// No CI (CI=true) a falta de ferramenta ou de URL é FALHA, não pulo: o teste de restauração não pode sumir em silêncio.
const skip = ready || process.env.CI === 'true' ? false : 'precisa de age, pg_dump/pg_restore/psql, ssh-keygen e TEST_*_DATABASE_URL';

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

test('teste de restauração (S19): backup.sh cifrado com age -> restauração num banco limpo com a chave privada -> dados conferem', { skip }, () => {
  assert.ok(ready, 'CI: age, pg_dump/pg_restore/psql (17), ssh-keygen e as TEST_*_DATABASE_URL são obrigatórios');
  const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const src = `bk_src_${stamp}`;
  const dst = `bk_dst_${stamp}`;
  const root = mkdtempSync(join(tmpdir(), 'portaria-restauracao-'));
  dirs.push(root);
  const [admin, owner, app, , backup] = urls as string[];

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
  // Chave de assinatura dos .sha256 (a que o gerar-segredos.sh cria) e o allowed_signers que o restore.sh confere.
  const signKey = join(root, 'sign-key');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'teste', '-f', signKey]).status, 0);
  const signers = join(root, 'allowed_signers');
  writeFileSync(signers, `backup ${readFileSync(`${signKey}.pub`, 'utf8')}`);
  const pwFile = join(root, 'backup-pw');
  const b = conn(backup!);
  writeFileSync(pwFile, b.password);
  mkdirSync(join(root, 'backups'), { recursive: true });

  const run = sh(`sh "${join(server, 'deploy/backup/backup.sh')}" dump`, {
    BACKUP_DIR: join(root, 'backups'),
    BACKUP_PASSWORD_FILE: pwFile,
    AGE_RECIPIENTS_FILE: recipients,
    BACKUP_SIGN_KEY: signKey,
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
  const verify = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signers, '-I', 'backup', '-n', 'portaria-backup', '-s', `${file}.sha256.sig`], { input: readFileSync(`${file}.sha256`), encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  const sha = sh(`cd "${daily}" && sha256sum -c "${file}.sha256"`, {});
  assert.equal(sha.status, 0, sha.stderr);

  // Restauração com cada uma das chaves, num banco limpo, pela mesma cadeia do restore.sh (age -d | pg_restore, uma transação).
  const o = conn(owner!);
  for (const [i, key] of keys.entries()) {
    const target = i === 0 ? dst : `${dst}_b`;
    newDb(target);
    const r = sh(
      `age -d -i "${key.file}" "${file}" | pg_restore -h "${o.host}" -p "${o.port}" -U portaria_owner -d "${target}" --clean --if-exists --no-owner --no-acl --exit-on-error --single-transaction`,
      { PGPASSWORD: o.password },
    );
    assert.equal(r.status, 0, r.stderr);
    // Mesmo passo do restore.sh depois do pg_restore: privilégios canônicos (o pg_restore, como dono e sem ACLs, deixa a API com
    // o que os default privileges dão). Idempotente: duas vezes dá o mesmo.
    psql(owner!, 'SELECT portaria_apply_grants()', target);
    psql(owner!, 'SELECT portaria_apply_grants()', target);
    assert.equal(psql(admin!, "SELECT count(*) || ':' || (SELECT count(*) FROM schema_migrations) FROM condos", target), before, `chave ${i === 0 ? 'A' : 'B'}`);
    assert.equal(psql(admin!, "SELECT name FROM condos WHERE name LIKE 'Condominio Rest%'", target), 'Condominio Restauracao Teste');
    // A restauração leva junto a segurança: políticas de RLS iguais às da origem, RLS forçado e o papel da API funcionando.
    const policies = (db: string): string => psql(admin!, 'SELECT count(*) FROM pg_policies', db);
    assert.ok(Number(policies(src)) > 0);
    assert.equal(policies(target), policies(src), 'pg_policies igual à origem');
    assert.equal(psql(admin!, "SELECT count(*) FROM pg_class WHERE relname IN ('users', 'packages') AND relforcerowsecurity", target), '2', 'FORCE RLS preservado');
    // Como portaria_app: sem app.condo_id a RLS devolve zero linhas; com o id do condomínio, enxerga só o dele.
    const appUrl = withDb(app!, target);
    const condoId = psql(admin!, "SELECT id FROM condos WHERE name = 'Condominio Restauracao Teste'", target);
    const asApp = (...cmds: string[]): string => {
      const ap = conn(appUrl);
      const r = spawnSync('psql', ['-h', ap.host, '-p', ap.port, '-U', ap.user, '-d', target, '-v', 'ON_ERROR_STOP=1', '-tA', ...cmds.flatMap((c) => ['-c', c])], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: ap.password } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim().split('\n').at(-1)!;
    };
    assert.equal(asApp('SELECT count(*) FROM condos'), '0', 'sem app.condo_id, RLS: zero linhas');
    assert.equal(asApp(`SET app.condo_id = '${condoId}'`, 'SELECT count(*) FROM condos'), '1', 'com o condomínio: só o dele');
    const c = conn(appUrl);
    const denied = spawnSync('psql', ['-h', c.host, '-p', c.port, '-U', c.user, '-d', target, '-tA', '-c', 'SELECT count(*) FROM sessions'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: c.password } });
    assert.notEqual(denied.status, 0, 'portaria_app não lê sessions');
    // O que a API nunca pode: ler o hash da senha ou o access_log, e alterar/apagar a trilha de auditoria.
    for (const sql of [
      'SELECT password_hash FROM users',
      'SELECT count(*) FROM access_log',
      'UPDATE audit_log SET action = action',
      'DELETE FROM audit_log',
      'UPDATE package_events SET kind = kind',
      'DELETE FROM package_events',
      'SELECT * FROM users',
      'SELECT count(*) FROM schema_migrations',
      'SELECT portaria_apply_grants()',
    ]) {
      const d = spawnSync('psql', ['-h', c.host, '-p', c.port, '-U', c.user, '-d', target, '-tA', '-c', sql], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: c.password } });
      assert.notEqual(d.status, 0, `portaria_app não pode: ${sql}`);
      assert.match(d.stderr, /permission denied|permissão negada|column .* does not exist/i, sql);
    }
    // Donos e EXECUTE iguais aos da origem: as funções de autenticação são do maint (BYPASSRLS), só a API as executa.
    const funcs = (db: string): string =>
      psql(admin!, "SELECT string_agg(proname || ':' || pg_get_userbyid(proowner) || ':' || coalesce(proacl::text, ''), ';' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND 1 = 1", db);
    assert.equal(funcs(target), funcs(src), 'donos e ACL das funções iguais à origem');
    assert.match(funcs(target), /auth_login:portaria_maint:/);
    // Privilégios de tabela e coluna iguais aos da origem (a restauração termina sempre no estado canônico).
    const acl = (db: string): string =>
      psql(admin!, "SELECT string_agg(c.relname || ':' || coalesce(c.relacl::text, ''), ';' ORDER BY c.relname) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S')", db);
    assert.equal(acl(target), acl(src), 'ACL de tabelas e sequences igual à origem');
    // roles.sql: função nova do dono não nasce executável por PUBLIC nem pela API.
    psql(owner!, 'CREATE FUNCTION zz_sonda() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$', target);
    assert.equal(psql(admin!, "SELECT has_function_privilege('portaria_app', 'zz_sonda()', 'EXECUTE') OR has_function_privilege('public', 'zz_sonda()', 'EXECUTE')", target), 'f');
    psql(owner!, 'DROP FUNCTION zz_sonda()', target);
  }

  // Chave que não é destinatária não abre o dump, e a falha não deixa nada em claro.
  const outsider = join(root, 'estranha.txt');
  assert.equal(spawnSync('age-keygen', ['-o', outsider]).status, 0);
  assert.notEqual(spawnSync('age', ['-d', '-i', outsider, file]).status, 0);
});
