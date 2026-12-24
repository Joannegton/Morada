import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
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

/**
 * Teste que depende de ferramenta externa: localmente pula sem ela; no CI (CI=true) NÃO pula (o teste roda e falha se faltar).
 * Retorna a opção `skip` do node:test.
 */
const skipUnlessCi = (available: boolean, motivo: string): string | false => (available || process.env.CI === 'true' ? false : motivo);
const needTool = (available: boolean, nome: string): void => assert.ok(available, `${nome} é obrigatório no CI`);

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

test('modo Cloudflare Tunnel (override): Caddy sem porta, cloudflared em sub-rede própria, API confia só nela (S4)', () => {
  const tunnel = read('docker-compose.tunnel.yml');
  const svc = (name: string): string => {
    const m = new RegExp(`^  ${name}:\\n((?:(?:    .*|\\s*)\\n)+)`, 'm').exec(tunnel);
    assert.ok(m, `serviço ${name} no override`);
    return m[1]!;
  };
  // Caddy: nenhuma porta publicada, sem a rede edge, HTTP interno (o TLS é o da Cloudflare).
  assert.match(svc('caddy'), /ports: !override \[\]/);
  assert.match(svc('caddy'), /networks: !override \[proxy, tunnel\]/);
  assert.doesNotMatch(noComments(svc('caddy')), /edge/);
  assert.match(svc('caddy'), /SITE_ADDRESS: ":80"/);
  // API: TRUST_PROXY=cloudflare e TRUST_PROXY_FROM só a sub-rede do túnel, nunca a do Caddy (172.29.41.0/24).
  assert.match(svc('api'), /TRUST_PROXY: cloudflare/);
  assert.match(svc('api'), /TRUST_PROXY_FROM: 172\.29\.42\.0\/24/);
  assert.doesNotMatch(svc('api'), /172\.29\.41/);
  assert.match(svc('api'), /networks: \[backend, proxy, tunnel\]/);
  // cloudflared: imagem por digest, token obrigatório do .env, só tunnel+edge, sem porta, sem capabilities.
  const cf = svc('cloudflared');
  assert.match(cf, /image: cloudflare\/cloudflared@sha256:[0-9a-f]{64}/);
  assert.match(cf, /TUNNEL_TOKEN: \$\{CLOUDFLARE_TUNNEL_TOKEN:\?/);
  assert.match(cf, /networks: \[tunnel, edge\]/);
  assert.doesNotMatch(cf, /ports:|backend|proxy/);
  assert.match(cf, /cap_drop:\n\s+- ALL/);
  assert.match(cf, /no-new-privileges/);
  // Rede do túnel interna, com a sub-rede fixa que o TRUST_PROXY_FROM espera.
  assert.match(tunnel, /\n  tunnel:\n    internal: true\n    ipam:\n      config:\n        - subnet: 172\.29\.42\.0\/24/);
  // O override não publica porta nenhuma e não mexe no banco/backup/suporte.
  assert.doesNotMatch(tunnel, /^\s+- "?\d+:\d+/m);
  for (const s of ['db', 'backup', 'support', 'api-migrate', 'offsite']) assert.doesNotMatch(tunnel, new RegExp(`^  ${s}:`, 'm'), s);
  // env.example e guia documentam o modo (token, ingress direto na API, aviso LGPD).
  assert.match(read('env.example'), /^CLOUDFLARE_TUNNEL_TOKEN=/m);
  assert.match(read('env.example'), /SITE_ADDRESS=:80/);
  const guide = readFileSync(join(deploy, '../../docs/deploy-vps.md'), 'utf8');
  for (const t of ['docker-compose.tunnel.yml', 'CLOUDFLARE_TUNNEL_TOKEN', 'http://api:8080', 'http://caddy:80', 'TRUST_PROXY=cloudflare', '172.29.42.0/24', 'suboperador']) assert.ok(guide.includes(t), `guia do túnel sem "${t}"`);
});

test('imagens fixadas por digest (compose e Dockerfiles)', () => {
  const images = [...compose.matchAll(/^\s+image: (\S+)/gm)].map((m) => m[1]!).filter((i) => !i.startsWith('portaria-'));
  assert.ok(images.length >= 1);
  for (const i of images) assert.match(i, /@sha256:[0-9a-f]{64}$/, i);
  for (const f of ['../Dockerfile', 'backup/Dockerfile', 'caddy/Dockerfile', 'offsite/Dockerfile']) {
    const froms = [...read(f).matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!).filter((i) => !(f === '../Dockerfile' && i === 'api'));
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

/** Linhas `Nome "valor"` de um bloco `header { ... }` (sem as de remoção `-Nome`). */
function headerLines(block: string): Record<string, string> {
  const got: Record<string, string> = {};
  for (const line of block.split('\n').filter((l) => l.trim() && !l.trim().startsWith('-'))) {
    const m = /^\t+([A-Za-z-]+) "(.*)"$/.exec(line);
    assert.ok(m, `linha do header: ${line}`);
    got[m[1]!] = m[2]!;
  }
  return got;
}

test('Caddy (S21): cabeçalhos do app EXATAMENTE os de public/_headers (HSTS no site, o resto só no app); a API não recebe a CSP do app', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const want = parseHeadersFile(readFileSync(join(root, 'public/_headers'), 'utf8'));
  const site = /^\theader \{\n((?:\t\t.*\n)+)\t\}/m.exec(caddyfile);
  const appHandle = /^\thandle \{\n((?:\t\t.*\n|\n)+)\t\}/m.exec(caddyfile);
  const apiHandle = /^\thandle @api \{\n((?:\t\t.*\n)+)\t\}/m.exec(caddyfile);
  assert.ok(site && appHandle && apiHandle, 'blocos do Caddyfile');
  const appHeader = /^\t\theader \{\n((?:\t\t\t.*\n)+)\t\t\}/m.exec(appHandle[1]!);
  assert.ok(appHeader, 'header do handle estático');
  const siteHeaders = headerLines(site[1]!);
  const appHeaders = headerLines(appHeader[1]!);
  // Nada repetido, e a união é exatamente o _headers.
  assert.deepEqual(Object.keys(siteHeaders), ['Strict-Transport-Security']);
  assert.deepEqual({ ...appHeaders, ...siteHeaders }, want['/*']);
  assert.match(siteHeaders['Strict-Transport-Security']!, /includeSubDomains/);
  assert.match(appHeaders['Content-Security-Policy']!, /script-src 'self'/);
  // A CSP e os demais cabeçalhos do app não estão no site inteiro nem na API (a API define os dela: CSP sandbox da assinatura, S12).
  assert.doesNotMatch(site[1]!, /Content-Security-Policy|X-Frame-Options|Permissions-Policy/);
  assert.doesNotMatch(apiHandle[1]!, /Content-Security-Policy|X-Frame-Options|Referrer-Policy|Permissions-Policy|Cross-Origin|X-Content-Type/);
  assert.equal(caddyfile.match(/Content-Security-Policy/g)?.length, 1, 'a CSP aparece uma vez só (no app)');
  // /sw.js sem cache e /assets/* (com hash) imutáveis, só no app.
  assert.deepEqual(want['/sw.js'], { 'Cache-Control': 'no-cache' });
  assert.match(appHandle[1]!, /@sw path \/sw\.js\n\t\theader @sw Cache-Control "no-cache"/);
  assert.match(appHandle[1]!, /@assets path \/assets\/\*\n\t\theader @assets Cache-Control "public, max-age=31536000, immutable"/);
  // Sem `log` dentro do bloco do site (o Caddy não grava access log) e nada de IP, URL ou cabeçalhos no log global.
  const siteText = caddyfile.slice(caddyfile.indexOf('{$SITE_ADDRESS'));
  assert.doesNotMatch(siteText, /^\s*log\b/m);
  for (const f of ['remote_ip', 'remote_port', 'client_ip', 'uri', 'headers']) assert.match(caddyfile, new RegExp(`request>${f} delete`));
});

test('Caddy (S4, S11, S21): sobrescreve X-Forwarded-For com {remote_host}, repassa X-Client-Port; app estático, só /api e /healthz vão à API', () => {
  assert.match(caddyfile, /^\t\t\theader_up X-Forwarded-For \{remote_host\}$/m);
  assert.match(caddyfile, /^\t\t\theader_up X-Client-Port \{remote_port\}$/m);
  // Nunca anexa: sem `+X-Forwarded-For` nem `header_up ... {http.request.header.X-Forwarded-For}`.
  assert.doesNotMatch(caddyfile, /\+X-Forwarded-For|http\.request\.header\.X-Forwarded-For/i);
  assert.match(caddyfile, /root \* \/srv\n\t\tencode zstd gzip\n\t\tfile_server/);
  assert.match(caddyfile, /handle @api \{\n(?:\t\t#.*\n)*\t\tencode zstd gzip\n\t\treverse_proxy api:8080/, 'a API também sai comprimida');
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
  assert.doesNotMatch(stages[0]!, /VITE_|vite (dev|preview)|\bnpm run (dev|preview)\b/);
  assert.match(stages[1]!, /^caddy:2-alpine@sha256:[0-9a-f]{64}/);
  assert.match(stages[1]!, /COPY --from=build \/app\/dist \/srv/);
  assert.match(stages[1]!, /^USER 1001:1001$/m);
  assert.doesNotMatch(stages[1]!, /node|npm|vite|COPY (?!--from=build)/);
  assert.match(read('caddy/Dockerfile.dockerignore'), /^\*$/m);
});

test('imagem do servidor (S22): só produção; sem dev-server, PGlite, testes, deploy nem docs', () => {
  const d = read('../Dockerfile');
  assert.match(d, /npm ci --omit=dev --ignore-scripts/);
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
  assert.match(read('backup/Dockerfile'), /apk add --no-cache postgresql17-client age openssh-keygen/);
  assert.doesNotMatch(noComments(read('backup/Dockerfile')), /FROM postgres/, 'sem a imagem do postgres (VOLUME anônimo)');
  assert.match(b, /^\s+init: true$/m);
  assert.match(b, /secrets: \[backup_password, backup_sign_key\]/);
  // A chave de assinatura só no backup; a cópia externa recebe as assinaturas, nunca a chave.
  for (const sv of ['api', 'api-migrate', 'caddy', 'offsite', 'db', 'support']) assert.doesNotMatch(service(sv), /backup_sign_key/, sv);
  assert.match(read('offsite/offsite.sh'), /--include='\*\.dump\.age\.sha256\.sig'/);
  // api-migrate e api: mesma imagem (um build só).
  const img = (t: string) => /^\s+image: (\S+)$/m.exec(t)?.[1];
  assert.equal(img(service('api-migrate')), img(service('api')));
  for (const f of ['caddy/Dockerfile', 'offsite/Dockerfile']) assert.doesNotMatch(noComments(read(f)), /\bage\b/, f);
  // Estágio api sem age; o support deriva dele e só acrescenta o age (versão fixada), voltando a USER node.
  const [apiStage, supportStage] = noComments(read('../Dockerfile')).split(/^FROM api AS support$/m);
  assert.ok(apiStage && supportStage !== undefined, 'estágio support');
  assert.match(apiStage, /^FROM \S+@sha256:[0-9a-f]{64} AS api$/m);
  assert.doesNotMatch(apiStage, /\bage\b/);
  assert.match(supportStage, /^\s*USER root\nRUN apk add --no-cache 'age~=\d+\.\d+'\nUSER node\s*$/);
  assert.doesNotMatch(supportStage, /COPY|FROM|CMD|ENTRYPOINT/);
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
  assert.match(b, /sort -u \| wc -l/);
  assert.match(b, /mkdir "\$LOCK_DIR"/);
  assert.match(b, /-name '\*\.tmp' -mmin \+60/);
  assert.match(b, /ssh-keygen -Y sign -q -f "\$SIGN_KEY" -n portaria-backup/);
  assert.match(b, /AGE-SECRET-KEY/);
  assert.match(b, /portaria-\$stamp\.dump\.age/);
  assert.doesNotMatch(b, /\.dump"|\.dump\.tmp|\.dump\.sha256/);
  assert.match(b, /KEEP_DAILY:-7/);
  assert.match(b, /KEEP_WEEKLY:-4/);
});

test('restore.sh (S19): age só em docker run sem log do Docker nem rede; pré-restauração cifrada; nada em claro em disco', () => {
  const r = noComments(read('restore.sh'));
  // Todo caminho que vê texto em claro (decifrar e cifrar): contêiner descartável, log desligado, sem rede, só leitura.
  const m = /docker_age="([^"]+)"/.exec(r);
  assert.ok(m, 'docker_age');
  for (const flag of ['docker run', '--rm', '-i', '--log-driver none', '--network none', '--read-only', '--cap-drop ALL', 'no-new-privileges', '--entrypoint age']) assert.ok(m[1]!.includes(flag), flag);
  assert.equal([...r.matchAll(/\$docker_age /g)].length, 2, 'decifrar e cifrar usam o mesmo isolamento');
  // Nenhum `compose run` com age (o log json-file guardaria o dump em claro em /var/lib/docker).
  assert.doesNotMatch(r, /\$compose run[^\n]*\bage\b/);
  assert.match(r, /-d -i - \/entrada\.age <"\$key"/);
  assert.match(r, /\$compose exec -T db sh -c '.*--single-transaction'/);
  assert.doesNotMatch(r, /pg_dump[^|\n]*>\s*"\$before"/, 'pg_dump nunca direto para arquivo');
  assert.doesNotMatch(r, /\.dump"\s*$|\.dump\.tmp/m);
  assert.match(read('backup/backup.sh'), /pre-restauracao-\*/);
});

test('guia de deploy: passo a passo, S19/S20 honestos, FIDO2 sem root nem senha (S6), medição do scrypt (S10)', () => {
  const g = readFileSync(join(deploy, '../../docs/deploy-vps.md'), 'utf8');
  for (const t of ['APP_ORIGIN', 'TRUST_PROXY_FROM', 'gerar-segredos.sh', 'age-keygen', 'age-recipients.txt', 'duas cópias', 'condo criar', 'sindico criar', 'expurgar', 'backup.sh dump', 'restore.sh', 'FIDO2', 'PermitRootLogin no', 'PasswordAuthentication no', 'bench:scrypt', '100', '300', 'em claro', 'fora da VPS', 'ed25519-sk', 'teste de restauração', 'sk-ssh-ed25519@openssh.com', 'AllowUsers suporte', 'AuthenticationMethods publickey', 'verify-required', '--stdin', 'backup_sign_key.pub', 'VPS nova', 'confidenciais', 'falsificação']) {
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
  assert.ok(at('ssh-keygen -Y verify') < at('sha256sum <"$dump"') && at('sha256sum <"$dump"') < at('age_decrypt >/dev/null') && at('age_decrypt >/dev/null') < at('$compose stop api'));
  assert.ok(at('mktemp "$backups/') < at('$compose stop api'), 'testa a gravação da cópia prévia antes de parar a API');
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
  // Estágio `support` do mesmo Dockerfile (a API mais o age); api e api-migrate usam o estágio `api`.
  const img = (t: string) => /^\s+image: (\S+)$/m.exec(t)?.[1];
  assert.equal(img(s), 'portaria-support:local');
  assert.match(s, /^\s+target: support$/m);
  assert.match(s, /dockerfile: server\/Dockerfile/);
  assert.match(service('api'), /^\s+target: api$/m);
  assert.match(service('api-migrate'), /^\s+target: api$/m);
  assert.notEqual(img(s), img(service('api')));
  assert.match(s, /SUPPORT_OPERATOR/);
  assert.match(s, /cap_drop:\n\s+- ALL/);
});

const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
const hasShellcheck = spawnSync('shellcheck', ['--version']).status === 0;

test('shellcheck nos scripts (no CI é obrigatório)', { skip: skipUnlessCi(hasShellcheck, 'shellcheck ausente') }, () => {
  needTool(hasShellcheck, 'shellcheck');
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

/** ssh-keygen de mentira: `-Y sign ... arquivo` grava `arquivo.sig`. */
const FAKE_SSH_KEYGEN = '#!/bin/sh\nfor a in "$@"; do f=$a; done\nprintf "ASSINATURA-FALSA\\n" > "$f.sig"\n';

/** `real`: usa o age e o ssh-keygen de verdade (com uma chave de assinatura gerada); senão, os de mentira. */
function backupEnv(root: string, recipients: string[], real = false): { out: string; sign: string; run: (extra?: Record<string, string>) => ReturnType<typeof spawnSync> } {
  const bin = join(root, 'bin');
  const out = join(root, 'backups');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  writeFileSync(join(bin, 'pg_dump'), FAKE_PG_DUMP, { mode: 0o755 });
  const sign = join(root, 'sign-key');
  if (real) {
    const k = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'teste', '-f', sign], { encoding: 'utf8' });
    assert.equal(k.status, 0, k.stderr);
  } else {
    writeFileSync(join(bin, 'age'), FAKE_AGE, { mode: 0o755 });
    writeFileSync(join(bin, 'ssh-keygen'), FAKE_SSH_KEYGEN, { mode: 0o755 });
    writeFileSync(sign, 'chave-de-assinatura-falsa\n');
  }
  const pw = join(root, 'pw');
  writeFileSync(pw, 'senha-de-teste-123456');
  const rec = join(root, 'age-recipients.txt');
  writeFileSync(rec, recipients.join('\n') + '\n');
  return {
    out,
    sign,
    run: (extra = {}) =>
      spawnSync('sh', [join(deploy, 'backup/backup.sh'), 'dump'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BACKUP_DIR: out, BACKUP_PASSWORD_FILE: pw, AGE_RECIPIENTS_FILE: rec, BACKUP_SIGN_KEY: sign, TMPDIR: join(root, 'tmp'), ...extra },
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
  const names = (sub: string) => readdirSync(join(out, sub)).filter((f) => !/\.sha256(\.sig)?$/.test(f)).sort();
  assert.equal(names('daily').length, 7);
  assert.equal(names('weekly').length, 4);
  const newest = names('daily').at(-1)!;
  assert.match(newest, new RegExp(`^portaria-${new Date().getUTCFullYear()}\\d{4}-\\d{6}\\.dump\\.age$`), 'o dump novo é o mais recente e fica');
  assert.ok(names('weekly').includes(newest), 'domingo entra na série semanal');
  assert.ok(!existsSync(oldPre) && existsSync(newPre), 'pre-restauracao antigo podado');
  assert.ok(!existsSync(join(root, 'tmp', '.pgpass')), '.pgpass removido');
  assert.ok(existsSync(join(root, 'tmp', 'ultimo-dump-ok')));
  // A assinatura do .sha256 acompanha o dump (diário e semanal) e a rotação a leva junto.
  assert.ok(existsSync(join(out, 'daily', `${newest}.sha256.sig`)) && existsSync(join(out, 'weekly', `${newest}.sha256.sig`)));
  assert.ok(!readdirSync(join(out, 'daily')).some((f) => f.includes('2020010') && f.endsWith('.sig')));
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

test('backup.sh dump: falha no age, no cp, no mv ou na assinatura não marca ok; só .tmp com mais de 1 h é limpo; .sha256 e assinatura acompanham', { skip: !hasSh }, () => {
  for (const failing of ['age', 'cp', 'mv', 'ssh-keygen', 'none']) {
    const root = mkdtempSync(join(tmpdir(), 'portaria-backup-f-'));
    dirs.push(root);
    const { out, run } = backupEnv(root, [PUBLIC_A, PUBLIC_B]);
    mkdirSync(join(out, 'daily'), { recursive: true });
    const stale = join(out, 'daily', 'portaria-2020-velho.dump.age.tmp');
    const fresh = join(out, 'daily', 'portaria-2020-recente.dump.age.tmp');
    writeFileSync(stale, 'parcial');
    writeFileSync(fresh, 'em andamento');
    const twoHours = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(stale, twoHours, twoHours);
    if (failing !== 'none') writeFileSync(join(root, 'bin', failing), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = run(failing === 'cp' ? { BACKUP_DOW: '7' } : {});
    const marked = existsSync(join(root, 'tmp', 'ultimo-dump-ok'));
    assert.ok(!existsSync(stale) && existsSync(fresh), `${failing}: só o .tmp velho é limpo`);
    if (failing === 'none') {
      assert.equal(r.status, 0, String(r.stderr) + String(r.stdout));
      assert.ok(marked);
      const files = readdirSync(join(out, 'daily'));
      const dump = files.find((f) => f.endsWith('.dump.age'))!;
      assert.ok(files.includes(`${dump}.sha256`) && files.includes(`${dump}.sha256.sig`));
    } else {
      assert.notEqual(r.status, 0, `${failing} falhando deveria falhar o dump`);
      assert.ok(!marked, `${failing}: não pode marcar ok`);
      if (failing === 'ssh-keygen') assert.ok(!readdirSync(join(out, 'daily')).some((f) => f.startsWith('portaria-2') && !f.includes('2020')), 'sem dump sem assinatura');
      if (failing === 'age') assert.ok(!walk(out).some((f) => f.endsWith('.tmp') && !f.includes('2020')), 'sem parcial');
    }
  }
});

test('backup.sh dump: sem chave de assinatura não grava dump; dois dumps ao mesmo tempo (lock) recusam o segundo', { skip: !hasSh }, () => {
  const root = mkdtempSync(join(tmpdir(), 'portaria-backup-l-'));
  dirs.push(root);
  const { out, run } = backupEnv(root, [PUBLIC_A, PUBLIC_B]);
  const noKey = run({ BACKUP_SIGN_KEY: join(root, 'nao-existe') });
  assert.notEqual(noKey.status, 0);
  assert.match(String(noKey.stdout) + String(noKey.stderr), /chave de assinatura/);
  assert.ok(!walk(out).some((f) => f.endsWith('.dump.age')), 'dump sem assinatura é apagado');
  // Lock: com o diretório de lock presente, outro dump não roda e não mexe em nada.
  mkdirSync(join(root, 'tmp', 'backup.lock'));
  const locked = run();
  assert.notEqual(locked.status, 0);
  assert.match(String(locked.stdout) + String(locked.stderr), /outro dump em andamento/);
  assert.ok(existsSync(join(root, 'tmp', 'backup.lock')), 'o lock de outro dump não é removido');
  rmSync(join(root, 'tmp', 'backup.lock'), { recursive: true });
  assert.equal(run().status, 0);
  assert.ok(!existsSync(join(root, 'tmp', 'backup.lock')), 'lock liberado no fim');
});

const hasAge = spawnSync('age', ['--version']).status === 0 && spawnSync('age-keygen', ['--version']).status === 0 && spawnSync('ssh-keygen', ['-?']).error === undefined;

test('backup.sh com o age de verdade: ilegível sem chave; qualquer das 2 chaves privadas abre o dump; chave estranha não', { skip: skipUnlessCi(hasSh && hasAge, 'age ou ssh-keygen ausente') }, () => {
  needTool(hasSh && hasAge, 'age, age-keygen e ssh-keygen');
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
  const { out, run } = backupEnv(root, [k1.pub, k2.pub], true);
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
  // A assinatura do .sha256 confere com a chave pública e NÃO confere se o .sha256 for trocado (dump falsificado, mesmo cifrado).
  const signers = join(root, 'allowed_signers');
  writeFileSync(signers, `backup ${readFileSync(`${join(root, 'sign-key')}.pub`, 'utf8')}`);
  const verify = (sha: string) => spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signers, '-I', 'backup', '-n', 'portaria-backup', '-s', `${file}.sha256.sig`], { input: sha, encoding: 'utf8' });
  assert.equal(verify(readFileSync(`${file}.sha256`, 'utf8')).status, 0);
  assert.notEqual(verify(`${'0'.repeat(64)}  ${file.split(/[\\/]/).pop()}\n`).status, 0);
});

// ---- restore.sh: comportamento, com um `docker` de mentira (nada de Docker real; o que é do Docker fica para a VPS e o CI) ----

const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_DIR/calls.log"
case "$*" in
  "image inspect"*) exit 0 ;;
  run*"--entrypoint age"*)
    for a in "$@"; do
      case "$prev" in -v) case "$a" in *:/entrada.age:ro) host=\${a%%:/entrada.age:ro};; esac;; esac
      prev=$a
    done
    case "$*" in
      *" -d -i - /entrada.age"*)
        key=$(cat)
        case "$key" in *CHAVE-OK*) tail -n +2 "$host" | base64 -d ;; *) exit 1 ;; esac ;;
      *" -R /age-recipients.txt"*) { echo AGE-FAKE; base64; } ;;
      *) exit 9 ;;
    esac ;;
  *"exec -T db pg_dump"*) [ -z "$FAKE_PGDUMP_FAIL" ] || exit 1; printf 'DUMP-ATUAL-EM-CLARO' ;;
  *"exec -T db psql"*) echo "\${FAKE_TABLES:-5}" ;;
  *"exec -T db sh -c"*portaria_apply_grants*) [ -z "$FAKE_GRANTS_FAIL" ] || exit 1 ;;
  *"exec -T db sh -c"*) cat > "$FAKE_DIR/restored" ;;
  *) exit 0 ;;
esac
`;

interface RestoreEnv {
  root: string;
  dump: string;
  key: string;
  signers: string;
  backups: string;
  calls: () => string[];
  run: (args: string[], extra?: Record<string, string>, input?: string) => SpawnSyncReturns<string>;
}

function restoreEnv(keyOk = true): RestoreEnv {
  const root = mkdtempSync(join(tmpdir(), 'portaria-restore-'));
  dirs.push(root);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(bin, 'ssh-keygen'), '#!/bin/sh\n[ "$FAKE_SIG_OK" = 1 ]\n', { mode: 0o755 });
  const fake = join(root, 'fake');
  mkdirSync(fake);
  const name = 'portaria-20271002-030000.dump.age';
  const dump = join(root, name);
  const body = `AGE-FAKE\n${Buffer.from('DADOS-DO-DUMP').toString('base64')}\n`;
  writeFileSync(dump, body, { mode: 0o600 });
  writeFileSync(`${dump}.sha256`, `${createHash('sha256').update(body).digest('hex')}  ${name}\n`);
  writeFileSync(`${dump}.sha256.sig`, 'sig');
  const key = join(root, 'chave.txt');
  writeFileSync(key, `${keyOk ? '# CHAVE-OK\n' : ''}AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ\n`, { mode: 0o600 });
  const signers = join(root, 'allowed_signers');
  writeFileSync(signers, 'backup ssh-ed25519 AAAA\n');
  const rec = join(root, 'age-recipients.txt');
  writeFileSync(rec, `${PUBLIC_A}\n${PUBLIC_B}\n`);
  const backups = join(root, 'backups');
  return {
    root, dump, key, signers, backups,
    calls: () => (existsSync(join(fake, 'calls.log')) ? readFileSync(join(fake, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []),
    run: (args, extra = {}, input = '') =>
      spawnSync('sh', [join(deploy, 'restore.sh'), ...args.map((x) => (/^[A-Za-z]:[\\/]/.test(x) ? posix(x) : x))], {
        encoding: 'utf8',
        input,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: fake, FAKE_SIG_OK: '1', BACKUP_DIR: posix(backups), AGE_RECIPIENTS_FILE: posix(rec), ...extra },
      }),
  };
}

/** Caminho no estilo POSIX (no Windows o sh do Git Bash não aceita `C:\\` em variáveis que o restore.sh valida). */
const posix = (p: string): string => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p);

const idx = (calls: string[], needle: string): number => calls.findIndex((c) => c.includes(needle));

test('restore.sh (comportamento): caminho feliz; age sem log nem rede; pré-restauração cifrada; dump decifrado só no pipe', { skip: !hasSh }, () => {
  const e = restoreEnv();
  const r = e.run([e.dump, '--chave', e.key, '--assinantes', e.signers, '--aceito-disco', '--sim']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Assinatura do \.sha256 confere/);
  assert.match(r.stdout, /OK: \/healthz verde/);
  assert.equal(readFileSync(join(e.root, 'fake', 'restored'), 'utf8'), 'DADOS-DO-DUMP');
  const calls = e.calls();
  // Ordem: confere com a chave -> para a API -> restaura -> migrations -> sobe.
  const order = [idx(calls, '-d -i - /entrada.age'), idx(calls, 'stop api'), idx(calls, 'exec -T db sh -c'), idx(calls, 'api-migrate'), idx(calls, 'portaria_apply_grants'), idx(calls, 'up -d --wait api caddy')];
  assert.ok(order.every((i) => i >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]!), order.join(','));
  // Privilégios canônicos: depois das migrations, antes de subir a API (pg_restore --no-acl).
  assert.ok(calls.some((c) => c.includes('exec -T db sh -c') && c.includes('--no-acl')));
  // Todo `docker run` com age: sem log do Docker, sem rede, e nenhum `compose run` com age.
  const ageRuns = calls.filter((c) => c.includes('--entrypoint age'));
  assert.ok(ageRuns.length >= 3);
  for (const c of ageRuns) assert.match(c, /^run --rm -i --log-driver none --network none --read-only --cap-drop ALL /, c);
  assert.ok(!calls.some((c) => c.includes('compose') && c.includes(' run ') && /\bage\b/.test(c)));
  // A cópia prévia é cifrada (nada do texto em claro do banco atual) e tem .sha256.
  const pre = readdirSync(e.backups).filter((f) => f.startsWith('pre-restauracao-') && f.endsWith('.dump.age'));
  assert.equal(pre.length, 1);
  const preText = readFileSync(join(e.backups, pre[0]!), 'utf8');
  assert.ok(preText.startsWith('AGE-FAKE\n') && !preText.includes('DUMP-ATUAL'));
  assert.ok(existsSync(join(e.backups, `${pre[0]!}.sha256`)));
  assert.ok(!walk(e.backups).some((f) => /\.dump$/.test(f)), 'nenhum dump em claro em disco');
});

test('restore.sh (comportamento): se os privilégios canônicos falham, a API NÃO sobe e o script avisa', { skip: !hasSh }, () => {
  const e = restoreEnv();
  const r = e.run([e.dump, '--chave', e.key, '--assinantes', e.signers, '--aceito-disco', '--sim'], { FAKE_GRANTS_FAIL: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /NÃO suba a API/);
  assert.ok(e.calls().every((c) => !c.includes('up -d --wait api caddy')), 'a API não é religada');
});

test('restore.sh (comportamento): chave errada, SHA-256 trocado, assinatura inválida, dump sem .age e pasta sem escrita abortam ANTES de parar a API', { skip: !hasSh }, () => {
  const stopped = (e: RestoreEnv) => idx(e.calls(), 'stop api') >= 0;
  const base = (e: RestoreEnv) => [e.dump, '--chave', e.key, '--assinantes', e.signers, '--aceito-disco', '--sim'];
  {
    const e = restoreEnv(false);
    const r = e.run(base(e));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /não decifra/);
    assert.ok(!stopped(e));
  }
  {
    const e = restoreEnv();
    writeFileSync(e.dump, `${readFileSync(e.dump, 'utf8')}adulterado\n`);
    const r = e.run(base(e));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /SHA-256/);
    assert.ok(!stopped(e));
  }
  {
    const e = restoreEnv();
    const r = e.run(base(e), { FAKE_SIG_OK: '0' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /assinatura .* NÃO confere/);
    assert.ok(e.calls().length === 0 && !stopped(e));
    // Sem --assinantes (e sem --sem-assinatura) também recusa.
    assert.notEqual(e.run([e.dump, '--chave', e.key, '--aceito-disco', '--sim']).status, 0);
    // O aviso explícito permite.
    assert.equal(e.run([...base(e), '--sem-assinatura'], { FAKE_SIG_OK: '0' }).status, 0);
  }
  {
    const e = restoreEnv();
    const plain = join(e.root, 'portaria.dump');
    writeFileSync(plain, 'PGDMP');
    const r = e.run([plain, '--chave', e.key, '--aceito-disco', '--sim', '--sem-assinatura']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /\.dump\.age/);
  }
  {
    // A pasta de backups não aceita escrita (aqui: o caminho passa por um arquivo): aborta antes de parar a API.
    const e = restoreEnv();
    writeFileSync(join(e.root, 'arquivo'), 'x');
    const r = e.run(base(e), { BACKUP_DIR: posix(join(e.root, 'arquivo', 'sub')) });
    assert.notEqual(r.status, 0);
    assert.ok(!stopped(e));
    // --sem-copia-previa dispensa a pasta.
    assert.equal(e.run([...base(e), '--sem-copia-previa'], { BACKUP_DIR: posix(join(e.root, 'arquivo', 'sub')) }).status, 0);
  }
});

test('restore.sh (comportamento): cópia prévia que falha religa a API e aborta; banco vazio ou --sem-copia-previa seguem', { skip: !hasSh }, () => {
  const e = restoreEnv();
  const args = [e.dump, '--chave', e.key, '--assinantes', e.signers, '--aceito-disco', '--sim'];
  const r = e.run(args, { FAKE_PGDUMP_FAIL: '1', FAKE_TABLES: '5' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Religando a API/);
  const calls = e.calls();
  assert.ok(idx(calls, 'stop api') >= 0 && calls.findLastIndex((c) => c.includes('up -d --wait api')) > idx(calls, 'stop api'), 'a API é religada');
  assert.ok(!existsSync(join(e.root, 'fake', 'restored')), 'nada foi restaurado');
  assert.ok(idx(calls, 'api-migrate') < 0);
  assert.ok(!readdirSync(e.backups).some((f) => f.startsWith('pre-restauracao-')), 'sem cópia parcial');
  // Banco comprovadamente vazio: segue (nada a copiar).
  const empty = e.run(args, { FAKE_PGDUMP_FAIL: '1', FAKE_TABLES: '0' });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stderr, /banco atual vazio/);
  rmSync(join(e.root, 'fake', 'restored'));
  // Explícito: sem cópia prévia.
  const skip = e.run([...args, '--sem-copia-previa'], { FAKE_PGDUMP_FAIL: '1', FAKE_TABLES: '5' });
  assert.equal(skip.status, 0, skip.stderr);
  assert.ok(existsSync(join(e.root, 'fake', 'restored')));
});

test('restore.sh (comportamento): chave só em memória (tmpfs) ou --aceito-disco; --stdin não pede chave e exige --sim', { skip: !hasSh }, () => {
  const e = restoreEnv();
  const noDisk = e.run([e.dump, '--chave', e.key, '--assinantes', e.signers, '--sim']);
  assert.notEqual(noDisk.status, 0);
  assert.match(noDisk.stderr, /em disco/);
  assert.equal(e.calls().length, 0);
  // Em tmpfs de verdade (Linux): aceita sem --aceito-disco.
  if (existsSync('/dev/shm')) {
    const shm = mkdtempSync('/dev/shm/portaria-chave-');
    dirs.push(shm);
    const k = join(shm, 'chave.txt');
    writeFileSync(k, readFileSync(e.key), { mode: 0o600 });
    const ok = e.run([e.dump, '--chave', k, '--assinantes', e.signers, '--sim']);
    assert.equal(ok.status, 0, ok.stderr);
  }
  // Chave que não é uma chave privada age.
  const bad = join(e.root, 'publica.txt');
  writeFileSync(bad, `${PUBLIC_A}\n`);
  assert.notEqual(e.run([e.dump, '--chave', bad, '--aceito-disco', '--sim', '--sem-assinatura']).status, 0);
  // --stdin: o dump decifrado (feito no laptop) vem pelo stdin; sem --sim recusa.
  const e2 = restoreEnv();
  assert.notEqual(e2.run(['--stdin'], {}, 'X').status, 0);
  assert.equal(e2.calls().length, 0);
  const s = e2.run(['--stdin', '--sim'], {}, 'DUMP-DO-LAPTOP');
  assert.equal(s.status, 0, s.stderr);
  assert.equal(readFileSync(join(e2.root, 'fake', 'restored'), 'utf8'), 'DUMP-DO-LAPTOP');
  assert.ok(!e2.calls().some((c) => c.includes('--entrypoint age -d') || c.includes('-d -i -')), 'sem decifrar na VPS');
});

test('gerar-segredos.sh (comportamento): cria senhas, chave de assinatura, arquivos do offsite, age-recipients vazio e backups/; segunda execução mantém tudo', { skip: !hasSh || spawnSync('ssh-keygen', ['-?']).error !== undefined }, () => {
  const root = mkdtempSync(join(tmpdir(), 'portaria-segredos-'));
  dirs.push(root);
  const script = join(root, 'gerar-segredos.sh');
  writeFileSync(script, readFileSync(join(deploy, 'gerar-segredos.sh')));
  const run = () => spawnSync('sh', [script], { encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr + first.stdout);
  for (const n of ['postgres_password', 'owner_password', 'app_password', 'backup_password', 'maint_password']) assert.equal(readFileSync(join(root, 'secrets', n), 'utf8').length, 32, n);
  assert.match(readFileSync(join(root, 'secrets', 'backup_sign_key'), 'utf8'), /BEGIN OPENSSH PRIVATE KEY/);
  assert.match(readFileSync(join(root, 'secrets', 'backup_sign_key.pub'), 'utf8'), /^ssh-ed25519 /);
  assert.equal(readFileSync(join(root, 'secrets', 'backup_ssh_key'), 'utf8'), '');
  assert.equal(readFileSync(join(root, 'secrets', 'backup_known_hosts'), 'utf8'), '');
  assert.equal(readFileSync(join(root, 'age-recipients.txt'), 'utf8'), '');
  assert.ok(statSync(join(root, 'backups')).isDirectory());
  assert.match(first.stdout + first.stderr, /backup_sign_key\.pub FORA da VPS/);
  assert.match(first.stderr, /age-recipients\.txt criado VAZIO/);
  const before = readFileSync(join(root, 'secrets', 'owner_password'), 'utf8');
  const sign = readFileSync(join(root, 'secrets', 'backup_sign_key'), 'utf8');
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(join(root, 'secrets', 'owner_password'), 'utf8'), before);
  assert.equal(readFileSync(join(root, 'secrets', 'backup_sign_key'), 'utf8'), sign);
  // O ajuste de dono e modo vem ANTES do `continue` das senhas que já existem (uma segunda execução conserta o modo).
  assert.match(read('gerar-segredos.sh'), /if \[ -e "secrets\/\$nome" \]; then adjust 640 1000:70/);
});
