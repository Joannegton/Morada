import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const deploy = fileURLToPath(new URL('../deploy/', import.meta.url));
const read = (rel: string): string => readFileSync(join(deploy, rel), 'utf8');
const compose = read('docker-compose.yml');
const caddyfile = read('Caddyfile');

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Linhas de um serviço (do `  nome:` até o próximo serviço ou seção). */
function service(name: string): string {
  const m = new RegExp(`^  ${name}:\\n((?:(?:    .*|\\s*)\\n)+)`, 'm').exec(compose);
  assert.ok(m, `serviço ${name}`);
  return m[1]!;
}

test('compose: só o Caddy publica porta; a API não, e não há mais porta administrativa', () => {
  const published = [...compose.matchAll(/^\s+- "?((?:\d{1,3}(?:\.\d{1,3}){3}:)?\d+:\d+(?:\/udp)?)"?\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(published, ['80:80', '443:443', '443:443/udp']);
  assert.doesNotMatch(service('api'), /^\s+ports:/m);
  assert.doesNotMatch(service('db'), /^\s+ports:/m);
  assert.match(service('caddy'), /^\s+ports:/m);
  assert.doesNotMatch(compose, /8788:/);
  // db e caddy sem capabilities extras; o caddy roda como usuário comum e sem NET_BIND_SERVICE.
  assert.match(service('db'), /cap_drop:\n\s+- ALL/);
  assert.match(service('caddy'), /cap_drop:\n\s+- ALL/);
  assert.doesNotMatch(service('caddy'), /NET_BIND_SERVICE|cap_add/);
  assert.match(service('caddy'), /net\.ipv4\.ip_unprivileged_port_start: 0/);
  assert.match(read('caddy/Dockerfile'), /^USER 1001:1001$/m);
  assert.match(service('backup'), /start_interval: 10s/);
  assert.match(service('db'), /- "log_line_prefix=%m \[%p\] "/);
  assert.match(compose, /TRUST_PROXY: \$\{TRUST_PROXY-caddy\}/);
  assert.doesNotMatch(compose, /ADMIN_PORT|ADMIN_SECRET_PATH|CORS_ORIGIN|JOURNAL_DIR/);
  assert.match(service('api'), /APP_ORIGIN: \$\{APP_ORIGIN:\?/);
  assert.match(service('api'), /ACCESS_LOG: \$\{ACCESS_LOG:-off\}/);
  assert.match(service('api'), /tmpfs:\n\s+- \/tmp/);
  // A API não tem rede com saída: só `backend` e `proxy`, ambas internas.
  assert.match(service('api'), /networks: \[backend, proxy\]/);
  assert.match(compose, /\n  backend:\n    internal: true/);
  assert.match(compose, /\n  proxy:\n    internal: true/);
});

test('imagens fixadas por digest (compose e Dockerfiles)', () => {
  const images = [...compose.matchAll(/^\s+image: (\S+)/gm)].map((m) => m[1]!).filter((i) => !i.startsWith('portaria-'));
  assert.ok(images.length >= 1);
  for (const i of images) assert.match(i, /@sha256:[0-9a-f]{64}$/, i);
  for (const f of ['../Dockerfile', 'backup/Dockerfile', 'caddy/Dockerfile']) {
    const froms = [...read(f).matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!);
    assert.ok(froms.length > 0);
    for (const i of froms) assert.match(i, /@sha256:[0-9a-f]{64}$/, `${f}: ${i}`);
  }
});

test('Postgres sem IP, SQL nem tempos nos logs; WAL arquivado desligado', () => {
  const db = service('db');
  for (const flag of ['log_statement=none', 'log_connections=off', 'log_disconnections=off', 'log_hostname=off', 'log_min_duration_statement=-1', 'archive_mode=off']) {
    assert.ok(db.includes(`- ${flag}`), flag);
  }
  assert.ok(!/log_line_prefix=[^\n]*%h/.test(db) && !/log_line_prefix=[^\n]*%r/.test(db), 'prefixo sem %h nem %r');
  assert.match(caddyfile, /request>remote_ip delete/);
  assert.match(caddyfile, /request>uri delete/);
  assert.doesNotMatch(caddyfile, /^\s*log\s*\{[^}]*output file/m);
});

test('Caddy: corpo de 4 MiB, HSTS, só /healthz e /api/* (sem /v1 nem porta administrativa)', () => {
  assert.match(caddyfile, /request_body \{\s*max_size 4MiB\s*\}/);
  assert.match(caddyfile, /Strict-Transport-Security/);
  assert.match(caddyfile, /@api path \/healthz \/api\/\*/);
  assert.doesNotMatch(caddyfile, /\/v1/);
  assert.match(caddyfile, /reverse_proxy api:8080/);
  assert.doesNotMatch(caddyfile, /8788/);
  assert.match(caddyfile, /^\s*admin off$/m);
  assert.match(caddyfile, /read_body 30s/);
  assert.match(caddyfile, /header_up -CF-Connecting-IP/);
});

test('sem restos do sync antigo: sem diário, offsite, CLI antiga nem listener administrativo', () => {
  assert.doesNotMatch(compose, /journal|offsite|JOURNAL|backup_ssh_key|backup_known_hosts/);
  assert.doesNotMatch(read('env.example'), /JOURNAL/);
  assert.doesNotMatch(read('../Dockerfile'), /journal/);
  assert.doesNotMatch(read('backup/backup.sh'), /journal|offsite|rsync/i);
  assert.doesNotMatch(read('restore.sh'), /cli\.ts|restore-journal|diario|diário/);
  for (const f of ['journal', 'admin-server', 'admin', 'cli', 'restore', 'writer-lock', 'sync']) assert.ok(!existsSync(join(deploy, `../src/${f}.ts`)), f);
});

test('scripts: umask 077, restore confere o SHA-256 antes de tudo e restaura numa transação', () => {
  for (const f of ['backup/backup.sh', 'restore.sh', 'gerar-segredos.sh']) assert.match(read(f), /^umask 077$/m, f);
  const restore = read('restore.sh');
  const at = (t: string): number => {
    const i = restore.indexOf(t);
    assert.ok(i >= 0, t);
    return i;
  };
  assert.ok(at('sha256sum <"$dump"') < at('$compose stop api'));
  assert.ok(at('$compose stop api') < at('exec -T db sh -c'));
  assert.ok(at('exec -T db sh -c') < at('run --rm --no-deps -T api-migrate'));
  assert.ok(at('pending=1') < at('exec -T db sh -c') && at('exec -T db sh -c') < restore.lastIndexOf('pending=0'));
  assert.match(restore, /NÃO suba a API/);
  assert.match(restore, /-U portaria_owner/);
  assert.doesNotMatch(restore, /pg_restore -U postgres_admin/);
  assert.match(restore, /sha256sum <"\$dump"/);
  assert.match(restore, /BACKUP_DIR não pode começar com/);
  assert.match(restore, /up -d --wait api caddy/);
  assert.match(restore, /--single-transaction/);
  assert.match(read('gerar-segredos.sh'), /adjust 700 1000:1000 backups/);
  assert.match(read('gerar-segredos.sh'), /adjust 640 1000:70/);
  assert.match(read('initdb/10-roles.sh'), /^set -eu$/m);
  assert.doesNotMatch(read('roles.sql'), /pg_read_all_data/);
  assert.match(read('roles.sql'), /GRANT SELECT ON ALL TABLES IN SCHEMA public TO portaria_backup/);
  assert.match(read('roles.sql'), /CONNECTION LIMIT 2/);
  // S2: o papel das funções auth_* é BYPASSRLS e o segredo dele não vai para a API.
  assert.match(read('roles.sql'), /CREATE ROLE portaria_maint LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB BYPASSRLS/);
  assert.match(read('roles.sql'), /ALTER ROLE portaria_backup BYPASSRLS/);
  assert.doesNotMatch(read('roles.sql'), /GRANT CREATE ON SCHEMA public TO portaria_maint/);
  assert.match(read('initdb/10-roles.sh'), /maint_pw/);
  const compose = read('docker-compose.yml');
  assert.match(compose, /secrets: \[postgres_password, owner_password, app_password, backup_password, maint_password\]/);
  // S2: o segredo do maint só no db (initdb) e no support; a api e os demais nunca o recebem.
  for (const s of ['api', 'api-migrate', 'caddy', 'backup']) assert.doesNotMatch(service(s), /maint/, `${s} sem o segredo do maint`);
  assert.match(service('support'), /secrets: \[maint_password\]/);
  assert.match(service('support'), /SUPPORT_DATABASE_URL: postgres:\/\/portaria_maint@db:5432\/portaria/);
  assert.match(service('support'), /SUPPORT_DATABASE_PASSWORD_FILE: \/run\/secrets\/maint_password/);
  assert.equal(compose.match(/^\s+(?:secrets: \[.*\bmaint_password\b.*\]|maint_password:)$/gm)?.length, 3, 'maint_password: db, support e a definição');
});

test('compose: o contêiner support é de profile, sem rede proxy, sem log do Docker e só roda a CLI', () => {
  const s = service('support');
  assert.match(s, /^\s+profiles: \[support\]$/m);
  assert.match(s, /^\s+networks: \[backend\]$/m);
  assert.doesNotMatch(s, /proxy|edge|ports:/);
  assert.match(s, /^\s+entrypoint: \["node", "src\/cli\/main\.ts"\]$/m);
  // A provisória sai no terminal de quem roda: nada de docker logs (S7).
  assert.match(s, /logging:\n\s+driver: none/);
  assert.match(s, /read_only: true/);
  assert.match(s, /- \/tmp:noexec,nosuid,size=16m/);
  // Mesma imagem da api, sem build próprio: a CLI roda o mesmo código que a API.
  const img = (t: string) => /^\s+image: (\S+)$/m.exec(t)?.[1];
  assert.ok(img(s));
  assert.equal(img(s), img(service('api')));
  assert.doesNotMatch(s, /^\s+build:/m);
  assert.match(service('api'), /^\s+build:/m);
  assert.match(s, /SUPPORT_OPERATOR/);
  assert.match(s, /cap_drop:\n\s+- ALL/);
});

const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
const hasShellcheck = spawnSync('shellcheck', ['--version']).status === 0;

test('shellcheck nos scripts (se estiver instalado)', { skip: !hasShellcheck }, () => {
  for (const f of ['backup/backup.sh', 'restore.sh', 'gerar-segredos.sh', 'initdb/10-roles.sh']) {
    const r = spawnSync('shellcheck', ['-s', 'sh', join(deploy, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}\n${r.stdout}`);
  }
});

test('backup.sh dump: pg_dump fake, permissões 0700/0600 e rotação 7 + 4', { skip: !hasSh }, () => {
  const root = mkdtempSync(join(tmpdir(), 'portaria-backup-'));
  dirs.push(root);
  const bin = join(root, 'bin');
  const out = join(root, 'backups');
  mkdirSync(bin);
  mkdirSync(join(root, 'tmp'));
  // pg_dump de mentira: grava o arquivo pedido em -f e confere que a senha não veio pela linha de comando.
  writeFileSync(
    join(bin, 'pg_dump'),
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -f) shift; echo dump > "$1";; esac; shift; done\n[ -f "$PGPASSFILE" ] || exit 1\n',
    { mode: 0o755 },
  );
  const password = join(root, 'pw');
  writeFileSync(password, 'senha-de-teste-123456');
  // Já existem 9 diários e 6 semanais (nomes com carimbo antigo).
  for (const [sub, prefix, ext, n] of [
    ['daily', 'portaria', 'dump', 9],
    ['weekly', 'portaria', 'dump', 6],
  ] as const) {
    mkdirSync(join(out, sub), { recursive: true });
    for (let i = 1; i <= n; i++) writeFileSync(join(out, sub, `${prefix}-2020010${i}-000000.${ext}`), 'velho');
  }
  // `pre-restauracao-*` com mais de 7 dias é podado; o recente fica.
  mkdirSync(out, { recursive: true });
  const oldPre = join(out, 'pre-restauracao-20200101-000000.dump');
  const newPre = join(out, 'pre-restauracao-recente.dump');
  writeFileSync(oldPre, 'x');
  writeFileSync(newPre, 'x');
  const tenDays = new Date(Date.now() - 10 * 86_400_000);
  utimesSync(oldPre, tenDays, tenDays);
  const run = (extra: Record<string, string> = {}) =>
    spawnSync('sh', [join(deploy, 'backup/backup.sh'), 'dump'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        BACKUP_DIR: out,
        BACKUP_PASSWORD_FILE: password,
        TMPDIR: join(root, 'tmp'),
        ...extra,
      },
    });
  const r = run({ BACKUP_DOW: '7' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stdout + r.stderr, /senha-de-teste/);
  const names = (sub: string) => readdirSync(join(out, sub)).filter((f) => !f.endsWith('.sha256')).sort();
  assert.equal(names('daily').length, 7);
  assert.equal(names('weekly').length, 4);
  assert.ok(names('daily').at(-1)!.startsWith(`portaria-${new Date().getUTCFullYear()}`), 'o dump novo é o mais recente e fica');
  assert.ok(!existsSync(oldPre) && existsSync(newPre), 'pre-restauracao antigo podado');
  assert.ok(!existsSync(join(root, 'tmp', '.pgpass')), '.pgpass removido');
  assert.ok(existsSync(join(root, 'tmp', 'ultimo-dump-ok')));
  if (process.platform !== 'win32') {
    for (const sub of ['', 'daily', 'weekly']) {
      const d = join(out, sub);
      if (sub) assert.equal(statSync(d).mode & 0o777, 0o700, sub);
      for (const f of readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile())) {
        if (f.name.startsWith('portaria-2020')) continue; // criados pelo próprio teste
        assert.equal(statSync(join(d, f.name)).mode & 0o777, 0o600, `${sub}/${f.name}`);
      }
    }
  }
  // Dump que falha: nada de arquivo parcial, e o marcador de saúde não é atualizado.
  chmodSync(join(bin, 'pg_dump'), 0o755);
  writeFileSync(join(bin, 'pg_dump'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  rmSync(join(root, 'tmp', 'ultimo-dump-ok'));
  const bad = run();
  assert.notEqual(bad.status, 0);
  assert.ok(!readdirSync(join(out, 'daily')).some((f) => f.endsWith('.tmp')));
  assert.ok(!existsSync(join(root, 'tmp', 'ultimo-dump-ok')));
});

test('backup.sh dump: falha no cp ou no mv não marca ok; .dump.tmp órfão é limpo; .sha256 acompanha o dump', { skip: !hasSh }, () => {
  for (const failing of ['cp', 'mv', 'none']) {
    const root = mkdtempSync(join(tmpdir(), 'portaria-backup-f-'));
    dirs.push(root);
    const bin = join(root, 'bin');
    const out = join(root, 'backups');
    mkdirSync(bin);
    mkdirSync(join(root, 'tmp'));
    mkdirSync(join(out, 'daily'), { recursive: true });
    writeFileSync(join(out, 'daily', 'portaria-2020-orfao.dump.tmp'), 'parcial');
    writeFileSync(join(bin, 'pg_dump'), '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -f) shift; echo dump > "$1";; esac; shift; done\n', { mode: 0o755 });
    if (failing !== 'none') writeFileSync(join(bin, failing), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const password = join(root, 'pw');
    writeFileSync(password, 'senha-de-teste-123456');
    const r = spawnSync('sh', [join(deploy, 'backup/backup.sh'), 'dump'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BACKUP_DIR: out, BACKUP_PASSWORD_FILE: password, TMPDIR: join(root, 'tmp'), ...(failing === 'cp' ? { BACKUP_DOW: '7' } : {}) },
    });
    const marked = existsSync(join(root, 'tmp', 'ultimo-dump-ok'));
    if (failing === 'none') {
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.ok(marked);
      const files = readdirSync(join(out, 'daily'));
      assert.ok(!files.some((f) => f.endsWith('.tmp')), 'órfão limpo');
      const dump = files.find((f) => f.endsWith('.dump'))!;
      assert.ok(files.includes(`${dump}.sha256`));
      assert.match(readFileSync(join(out, 'daily', `${dump}.sha256`), 'utf8'), /^[0-9a-f]{64} [ *]portaria-.*\.dump\n$/);
    } else {
      assert.notEqual(r.status, 0, `${failing} falhando deveria falhar o dump`);
      assert.ok(!marked, `${failing}: não pode marcar ok`);
    }
  }
});
