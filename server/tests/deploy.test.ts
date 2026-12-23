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

/** Texto sem as linhas de comentário (`# ...`). */
const noComments = (t: string): string => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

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
  for (const f of ['../Dockerfile', 'backup/Dockerfile', 'caddy/Dockerfile', 'offsite/Dockerfile']) {
    const froms = [...read(f).matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!);
    assert.ok(froms.length > 0);
    for (const i of froms) assert.match(i, /@sha256:[0-9a-f]{64}$/, `${f}: ${i}`);
  }
});

test('Postgres sem IP, SQL nem tempos nos logs; WAL arquivado desligado', () => {
  const db = service('db');
  for (const flag of ['log_statement=none', 'log_connections=off', 'log_disconnections=off', 'log_hostname=off', 'log_min_duration_statement=-1', 'archive_mode=off', 'log_min_error_statement=panic', 'log_error_verbosity=terse']) {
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

/** Cabeçalhos de public/_headers: bloco `/*` e `/sw.js`, como { nome: valor }. */
function parseHeadersFile(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let cur: Record<string, string> | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      cur = {};
      out[line.trim()] = cur;
      continue;
    }
    const m = /^\s+([A-Za-z-]+): (.*)$/.exec(line);
    assert.ok(m && cur, `linha de _headers: ${line}`);
    cur[m[1]!] = m[2]!.trim();
  }
  return out;
}

test('Caddy (S21): cabeçalhos de segurança EXATAMENTE os de public/_headers; /sw.js sem cache; sem log de acesso', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const want = parseHeadersFile(readFileSync(join(root, 'public/_headers'), 'utf8'));
  const block = /^\theader \{\n((?:\t\t.*\n)+)\t\}/m.exec(caddyfile);
  assert.ok(block, 'bloco header do site');
  const got: Record<string, string> = {};
  for (const line of block[1]!.split('\n').filter((l) => l.trim() && !l.trim().startsWith('-'))) {
    const m = /^\t\t([A-Za-z-]+) "(.*)"$/.exec(line);
    assert.ok(m, `linha do header: ${line}`);
    got[m[1]!] = m[2]!;
  }
  assert.deepEqual(got, want['/*']);
  assert.match(got['Content-Security-Policy']!, /script-src 'self'/);
  assert.match(got['Strict-Transport-Security']!, /includeSubDomains/);
  assert.deepEqual(want['/sw.js'], { 'Cache-Control': 'no-cache' });
  assert.match(caddyfile, /@sw path \/sw\.js\n\theader @sw Cache-Control "no-cache"/);
  // Sem `log` dentro do bloco do site (o Caddy não grava access log) e nada de IP, URL ou cabeçalhos no log global.
  const site = caddyfile.slice(caddyfile.indexOf('{$SITE_ADDRESS'));
  assert.doesNotMatch(site, /^\s*log\b/m);
  for (const f of ['remote_ip', 'remote_port', 'client_ip', 'uri', 'headers']) assert.match(caddyfile, new RegExp(`request>${f} delete`));
});

test('Caddy (S4, S11, S21): sobrescreve X-Forwarded-For com {remote_host}, repassa X-Client-Port; app estático, só /api e /healthz vão à API', () => {
  assert.match(caddyfile, /^\t\t\theader_up X-Forwarded-For \{remote_host\}$/m);
  assert.match(caddyfile, /^\t\t\theader_up X-Client-Port \{remote_port\}$/m);
  // Nunca anexa: sem `+X-Forwarded-For` nem `header_up ... {http.request.header.X-Forwarded-For}`.
  assert.doesNotMatch(caddyfile, /\+X-Forwarded-For|http\.request\.header\.X-Forwarded-For/i);
  assert.match(caddyfile, /root \* \/srv\n\t\tencode zstd gzip\n\t\tfile_server/);
  assert.equal(caddyfile.match(/reverse_proxy/g)?.length, 1);
  // O compose constrói o Caddy a partir da raiz do repositório (o app é compilado na imagem).
  assert.match(service('caddy'), /context: \.\.\/\.\.\n\s+dockerfile: server\/deploy\/caddy\/Dockerfile/);
});

test('imagem do app (Caddy, S22): build do dist/ em estágio à parte; a imagem final é só Caddy + dist/, sem node nem dev-server', () => {
  const d = read('caddy/Dockerfile');
  const stages = d.split(/^FROM /m).slice(1);
  assert.equal(stages.length, 2);
  assert.match(stages[0]!, /^node:24-alpine@sha256:[0-9a-f]{64} AS build/);
  assert.match(stages[0]!, /npx vite build/);
  assert.doesNotMatch(stages[0]!, /VITE_SYNC_ORIGIN=|vite (dev|preview)|\bnpm run (dev|preview)\b/);
  assert.match(stages[1]!, /^caddy:2-alpine@sha256:[0-9a-f]{64}/);
  assert.match(stages[1]!, /COPY --from=build \/app\/dist \/srv/);
  assert.match(stages[1]!, /^USER 1001:1001$/m);
  assert.doesNotMatch(stages[1]!, /node|npm|vite|COPY (?!--from=build)/);
  assert.match(read('caddy/Dockerfile.dockerignore'), /^\*$/m);
});

test('imagem do servidor (S22): só produção; sem dev-server, PGlite, testes, deploy nem docs', () => {
  const d = read('../Dockerfile');
  assert.match(d, /npm ci --omit=dev/);
  const copies = [...d.matchAll(/^COPY (\S+) (\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(copies, ['server/package.json', 'server/src', 'server/migrations', 'shared']);
  assert.doesNotMatch(d, /dev-server|pglite|tests|deploy|docs/i);
  // Sem o dev-server no repositório do servidor e com o PGlite só em devDependencies (o --omit=dev o deixa de fora).
  assert.ok(!existsSync(join(deploy, '../src/dev-server.ts')));
  const pkg = JSON.parse(readFileSync(join(deploy, '../package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string>; scripts: Record<string, string> };
  assert.deepEqual(Object.keys(pkg.dependencies), ['pg']);
  assert.ok('@electric-sql/pglite' in pkg.devDependencies);
  // Nenhum arquivo de src/ de produção importa o PGlite nem os testes.
  for (const f of readdirSync(join(deploy, '../src'), { recursive: true, encoding: 'utf8' }).filter((n) => n.endsWith('.ts'))) {
    assert.doesNotMatch(readFileSync(join(deploy, '../src', f), 'utf8'), /(?:from|import\()\s*['"][^'"]*(?:pglite|\/tests?\/)/i, f);
  }
  // O contexto do build exclui testes e deploy.
  const ignore = readFileSync(join(deploy, '../../.dockerignore'), 'utf8');
  assert.match(ignore, /^\*$/m);
  assert.doesNotMatch(ignore, /^!server\/(tests|deploy)/m);
  // S10: a medição do scrypt roda no contêiner e por npm.
  assert.equal(pkg.scripts['bench:scrypt'], 'node src/bench-scrypt.ts');
  assert.ok(existsSync(join(deploy, '../src/bench-scrypt.ts')));
});

test('compose backup/offsite (S19): chaves públicas só leitura; offsite em profile, só envia, sem banco; age só na imagem do backup', () => {
  const b = service('backup');
  assert.match(b, /\/age-recipients\.txt:ro/);
  assert.match(b, /networks: \[backend\]/);
  assert.doesNotMatch(b, /edge|ports:/);
  const o = service('offsite');
  assert.match(o, /^\s+profiles: \[offsite\]$/m);
  assert.match(o, /networks: \[edge\]/);
  assert.match(o, /\/backups:ro/);
  assert.match(o, /secrets: \[backup_ssh_key, backup_known_hosts\]/);
  assert.doesNotMatch(o, /password|backend|age-recipients/);
  assert.match(read('backup/Dockerfile'), /apk add --no-cache age\b/);
  for (const f of ['../Dockerfile', 'caddy/Dockerfile', 'offsite/Dockerfile']) assert.doesNotMatch(noComments(read(f)), /\bage\b/, f);
  assert.match(read('offsite/Dockerfile'), /apk add --no-cache rsync openssh-client/);
  assert.match(read('offsite/offsite.sh'), /StrictHostKeyChecking=yes/);
  assert.match(read('offsite/offsite.sh'), /--include='\*\.dump\.age'/);
  assert.doesNotMatch(noComments(read('offsite/offsite.sh')), /--delete/);
  assert.match(read('env.example'), /^AGE_RECIPIENTS_FILE=/m);
  assert.match(read('env.example'), /^BACKUP_OFFSITE_TARGET=/m);
});

test('backup.sh (S19): pg_dump | age sem arquivo em claro; 2+ destinatários; só chave pública', () => {
  const b = noComments(read('backup/backup.sh'));
  assert.match(b, /pg_dump [^\n]*-Fc \|\| : >"\$failed"; \} \| age -R "\$RECIPIENTS_FILE" -o "\$dump\.tmp"/);
  // pg_dump nunca grava em arquivo (-f) nem redireciona a saída para disco.
  assert.doesNotMatch(b, /pg_dump[^\n]*( -f |-f"|--file)/);
  assert.match(b, /-ge 2/);
  assert.match(b, /AGE-SECRET-KEY/);
  assert.match(b, /portaria-\$stamp\.dump\.age/);
  assert.doesNotMatch(b, /\.dump"|\.dump\.tmp|\.dump\.sha256/);
  assert.match(b, /KEEP_DAILY:-7/);
  assert.match(b, /KEEP_WEEKLY:-4/);
});

test('restore.sh (S19): só .dump.age, chave privada fornecida na hora (fora da VPS), pré-restauração cifrada, nada em claro em disco', () => {
  const r = read('restore.sh');
  assert.match(r, /--chave\) want_key=1/);
  assert.match(r, /\*\.dump\.age\) ;;/);
  assert.match(r, /AGE-SECRET-KEY-/);
  assert.match(r, /\/dev\/shm/);
  // A chave entra por stdin do contêiner descartável e o dump decifrado só passa por pipe.
  assert.match(r, /backup -d -i - \/entrada\.age <"\$key"/);
  assert.match(r, /age_decrypt \|\| : >"\$agefail"; \} \| \$compose exec -T db sh -c/);
  // Pré-restauração: pg_dump -> age_encrypt -> arquivo .dump.age; nunca pg_dump direto para arquivo.
  assert.match(r, /pre-restauracao-\$\(date -u \+%Y%m%d-%H%M%S\)\.dump\.age/);
  assert.match(r, /pg_dump -U postgres_admin -d portaria -Fc 2>\/dev\/null \|\| : >"\$failed"; \} \| age_encrypt >"\$before"/);
  assert.match(r, /backup -R \/age-recipients\.txt/);
  assert.doesNotMatch(r, /\.dump"\s*$|\.dump\.tmp/m);
  assert.match(r, /\$compose exec -T db sh -c '.*--single-transaction'/);
  // A cópia prévia (cifrada) entra na mesma poda de 7 dias do backup.sh.
  assert.match(read('backup/backup.sh'), /pre-restauracao-\*/);
});

test('guia de deploy: passo a passo, S19/S20 honestos, FIDO2 sem root nem senha (S6), medição do scrypt (S10)', () => {
  const g = readFileSync(join(deploy, '../../docs/deploy-vps.md'), 'utf8');
  for (const t of ['APP_ORIGIN', 'TRUST_PROXY_FROM', 'gerar-segredos.sh', 'age-keygen', 'age-recipients.txt', 'duas cópias', 'condo criar', 'sindico criar', 'expurgar', 'backup.sh dump', 'restore.sh', 'FIDO2', 'PermitRootLogin no', 'PasswordAuthentication no', 'bench:scrypt', '100', '300', 'em claro', 'fora da VPS', 'ed25519-sk', 'teste de restauração']) {
    assert.ok(g.includes(t), `guia sem "${t}"`);
  }
  assert.match(readFileSync(join(deploy, '../README.md'), 'utf8'), /docs\/deploy-vps\.md/);
});

test('sem restos do sync antigo: sem diário, offsite, CLI antiga nem listener administrativo', () => {
  assert.doesNotMatch(compose, /journal|JOURNAL/);
  assert.doesNotMatch(read('env.example'), /JOURNAL/);
  assert.doesNotMatch(read('../Dockerfile'), /journal/);
  assert.doesNotMatch(read('backup/backup.sh'), /journal|offsite|rsync/i);
  assert.doesNotMatch(read('offsite/offsite.sh'), /journal|pg_dump|age -d|AGE-SECRET/i);
  assert.doesNotMatch(read('restore.sh'), /cli\.ts|restore-journal|diario|diário/);
  for (const f of ['journal', 'admin-server', 'admin', 'cli', 'restore', 'writer-lock', 'sync']) assert.ok(!existsSync(join(deploy, `../src/${f}.ts`)), f);
});

test('scripts: umask 077, restore confere o SHA-256 antes de tudo e restaura numa transação', () => {
  for (const f of ['backup/backup.sh', 'offsite/offsite.sh', 'restore.sh', 'gerar-segredos.sh']) assert.match(read(f), /^umask 077$/m, f);
  const restore = read('restore.sh');
  const at = (t: string): number => {
    const i = restore.indexOf(t);
    assert.ok(i >= 0, t);
    return i;
  };
  assert.ok(at('sha256sum <"$dump"') < at('age_decrypt >/dev/null') && at('age_decrypt >/dev/null') < at('$compose stop api'));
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
  for (const f of ['backup/backup.sh', 'offsite/offsite.sh', 'restore.sh', 'gerar-segredos.sh', 'initdb/10-roles.sh']) {
    const r = spawnSync('shellcheck', ['-s', 'sh', join(deploy, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}\n${r.stdout}`);
  }
});

/** pg_dump de mentira: despeja bytes de "dump" na SAÍDA PADRÃO (nunca em -f) e confere que a senha vem por PGPASSFILE. */
const FAKE_PG_DUMP = '#!/bin/sh\nfor a in "$@"; do case "$a" in -f|--file*) exit 3;; esac; done\n[ -f "$PGPASSFILE" ] || exit 1\nprintf "PGDMP-conteudo-secreto"\n';
/** age de mentira (-R lista -o saída): "cifra" em base64 com um cabeçalho, para o teste achar texto em claro se vazar. */
const FAKE_AGE = '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o) shift; out=$1;; -R) shift; [ -f "$1" ] || exit 2;; esac; shift; done\n{ echo AGE-FAKE; base64; } > "$out"\n';
const PUBLIC_A = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const PUBLIC_B = 'age1pppppppppppppppppppppppppppppppppppppppppppppppppppppppppppp';

function backupEnv(root: string, recipients: string[], extraBin = ''): { out: string; run: (extra?: Record<string, string>) => ReturnType<typeof spawnSync> } {
  const bin = join(root, 'bin');
  const out = join(root, 'backups');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  writeFileSync(join(bin, 'pg_dump'), FAKE_PG_DUMP, { mode: 0o755 });
  if (!extraBin) writeFileSync(join(bin, 'age'), FAKE_AGE, { mode: 0o755 });
  const pw = join(root, 'pw');
  writeFileSync(pw, 'senha-de-teste-123456');
  const rec = join(root, 'age-recipients.txt');
  writeFileSync(rec, recipients.join('\n') + '\n');
  return {
    out,
    run: (extra = {}) =>
      spawnSync('sh', [join(deploy, 'backup/backup.sh'), 'dump'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BACKUP_DIR: out, BACKUP_PASSWORD_FILE: pw, AGE_RECIPIENTS_FILE: rec, TMPDIR: join(root, 'tmp'), ...extra },
      }),
  };
}

/** Todos os arquivos (caminhos) sob `dir`. */
const walk = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((f) => join(dir, f))
    .filter((f) => statSync(f).isFile());

test('backup.sh dump: cifra por pipe (nada em claro em disco), permissões 0700/0600 e rotação 7 + 4', { skip: !hasSh }, () => {
  const root = mkdtempSync(join(tmpdir(), 'portaria-backup-'));
  dirs.push(root);
  const { out, run } = backupEnv(root, [PUBLIC_A, PUBLIC_B]);
  // Já existem 9 diários e 6 semanais (nomes com carimbo antigo).
  for (const [sub, n] of [['daily', 9], ['weekly', 6]] as const) {
    mkdirSync(join(out, sub), { recursive: true });
    for (let i = 1; i <= n; i++) writeFileSync(join(out, sub, `portaria-2020010${i}-000000.dump.age`), 'velho');
  }
  // `pre-restauracao-*` com mais de 7 dias é podado; o recente fica.
  const oldPre = join(out, 'pre-restauracao-20200101-000000.dump.age');
  const newPre = join(out, 'pre-restauracao-recente.dump.age');
  writeFileSync(oldPre, 'x');
  writeFileSync(newPre, 'x');
  const tenDays = new Date(Date.now() - 10 * 86_400_000);
  utimesSync(oldPre, tenDays, tenDays);
  const r = run({ BACKUP_DOW: '7' });
  assert.equal(r.status, 0, String(r.stderr) + String(r.stdout));
  assert.doesNotMatch(String(r.stdout) + String(r.stderr), /senha-de-teste|PGDMP/);
  const names = (sub: string) => readdirSync(join(out, sub)).filter((f) => !f.endsWith('.sha256')).sort();
  assert.equal(names('daily').length, 7);
  assert.equal(names('weekly').length, 4);
  const newest = names('daily').at(-1)!;
  assert.match(newest, new RegExp(`^portaria-${new Date().getUTCFullYear()}\\d{4}-\\d{6}\\.dump\\.age$`), 'o dump novo é o mais recente e fica');
  assert.ok(names('weekly').includes(newest), 'domingo entra na série semanal');
  assert.ok(!existsSync(oldPre) && existsSync(newPre), 'pre-restauracao antigo podado');
  assert.ok(!existsSync(join(root, 'tmp', '.pgpass')), '.pgpass removido');
  assert.ok(existsSync(join(root, 'tmp', 'ultimo-dump-ok')));
  // O .sha256 é do arquivo cifrado.
  assert.match(readFileSync(join(out, 'daily', `${newest}.sha256`), 'utf8'), /^[0-9a-f]{64} [ *]portaria-.*\.dump\.age\n$/);
  // Nenhum byte do dump em claro em lugar nenhum (backups nem tmp): o conteúdo aparece só cifrado.
  for (const f of walk(root).filter((f) => !f.includes(`${join(root, 'bin')}`))) assert.ok(!readFileSync(f).includes('PGDMP'), `texto em claro em ${f}`);
  assert.ok(!walk(out).some((f) => f.endsWith('.dump')), 'nenhum .dump em claro');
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
  // pg_dump que falha: nada de arquivo parcial, e o marcador de saúde não é atualizado.
  writeFileSync(join(root, 'bin', 'pg_dump'), '#!/bin/sh\nprintf parcial\nexit 1\n', { mode: 0o755 });
  rmSync(join(root, 'tmp', 'ultimo-dump-ok'));
  const bad = run();
  assert.notEqual(bad.status, 0);
  assert.ok(!walk(out).some((f) => f.endsWith('.tmp')));
  assert.ok(!existsSync(join(root, 'tmp', 'ultimo-dump-ok')));
});

test('backup.sh dump: recusa menos de 2 destinatários, chave privada no arquivo e arquivo ausente (nada é gravado)', { skip: !hasSh }, () => {
  for (const [rec, motivo] of [
    [[PUBLIC_A], /2 ou mais chaves públicas/],
    [[PUBLIC_A, '# comentário', 'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ'], /chave PRIVADA/],
    [[], /2 ou mais chaves públicas/],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), 'portaria-backup-r-'));
    dirs.push(root);
    const { out, run } = backupEnv(root, [...rec]);
    const r = run();
    assert.notEqual(r.status, 0);
    assert.match(String(r.stdout) + String(r.stderr), motivo);
    assert.ok(!existsSync(join(root, 'tmp', 'ultimo-dump-ok')));
    assert.ok(!walk(out).some((f) => /\.dump/.test(f)), 'nada gravado');
  }
  const root = mkdtempSync(join(tmpdir(), 'portaria-backup-n-'));
  dirs.push(root);
  const { run } = backupEnv(root, [PUBLIC_A, PUBLIC_B]);
  const r = run({ AGE_RECIPIENTS_FILE: join(root, 'nao-existe.txt') });
  assert.notEqual(r.status, 0);
  assert.match(String(r.stdout) + String(r.stderr), /não existe/);
});

test('backup.sh dump: falha no age, no cp ou no mv não marca ok; .tmp órfão é limpo; .sha256 acompanha o dump', { skip: !hasSh }, () => {
  for (const failing of ['age', 'cp', 'mv', 'none']) {
    const root = mkdtempSync(join(tmpdir(), 'portaria-backup-f-'));
    dirs.push(root);
    const { out, run } = backupEnv(root, [PUBLIC_A, PUBLIC_B]);
    mkdirSync(join(out, 'daily'), { recursive: true });
    writeFileSync(join(out, 'daily', 'portaria-2020-orfao.dump.age.tmp'), 'parcial');
    if (failing !== 'none') writeFileSync(join(root, 'bin', failing), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = run(failing === 'cp' ? { BACKUP_DOW: '7' } : {});
    const marked = existsSync(join(root, 'tmp', 'ultimo-dump-ok'));
    if (failing === 'none') {
      assert.equal(r.status, 0, String(r.stderr) + String(r.stdout));
      assert.ok(marked);
      const files = readdirSync(join(out, 'daily'));
      assert.ok(!files.some((f) => f.endsWith('.tmp')), 'órfão limpo');
      const dump = files.find((f) => f.endsWith('.dump.age'))!;
      assert.ok(files.includes(`${dump}.sha256`));
    } else {
      assert.notEqual(r.status, 0, `${failing} falhando deveria falhar o dump`);
      assert.ok(!marked, `${failing}: não pode marcar ok`);
      if (failing === 'age') assert.ok(!walk(out).some((f) => f.endsWith('.tmp')), 'sem parcial');
    }
  }
});

const hasAge = spawnSync('age', ['--version']).status === 0 && spawnSync('age-keygen', ['--version']).status === 0;

test('backup.sh com o age de verdade: ilegível sem chave; qualquer das 2 chaves privadas abre o dump; chave estranha não', { skip: !hasSh || !hasAge }, () => {
  const root = mkdtempSync(join(tmpdir(), 'portaria-backup-age-'));
  dirs.push(root);
  const keygen = (name: string): { file: string; pub: string } => {
    const file = join(root, name);
    const r = spawnSync('age-keygen', ['-o', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return { file, pub: /(age1\S+)/.exec(r.stderr + readFileSync(file, 'utf8'))![1]! };
  };
  const k1 = keygen('k1.txt');
  const k2 = keygen('k2.txt');
  const outsider = keygen('k3.txt');
  const { out, run } = backupEnv(root, [k1.pub, k2.pub], 'age-real');
  const r = run();
  assert.equal(r.status, 0, String(r.stderr) + String(r.stdout));
  const file = join(out, 'daily', readdirSync(join(out, 'daily')).find((f) => f.endsWith('.dump.age'))!);
  assert.ok(!readFileSync(file).includes('PGDMP'));
  for (const k of [k1, k2]) {
    const d = spawnSync('age', ['-d', '-i', k.file, file], { encoding: 'utf8' });
    assert.equal(d.status, 0, d.stderr);
    assert.equal(d.stdout, 'PGDMP-conteudo-secreto');
  }
  assert.notEqual(spawnSync('age', ['-d', '-i', outsider.file, file]).status, 0);
});
