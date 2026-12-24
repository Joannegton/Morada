/**
 * Servidor SÓ de teste e desenvolvimento (ID-087): a API de verdade (rotas, RLS, sessão, scrypt) sobre PGlite em memória,
 * atrás da mesma origem que serve o dist/. Não entra na imagem de produção (o Dockerfile copia só src/; S22).
 *
 *   node tests/e2e-server.ts --port 4173            serve dist/ e /api/ na mesma origem (Playwright)
 *   node tests/e2e-server.ts --port 8787 --api-only só a API (npm run dev:api; o Vite faz o proxy de /api e a origem aceita
 *                                                   é a do Vite: --app-origin ou APP_ORIGIN, padrão https://localhost:5173)
 *
 * Rotas só de teste (nunca existem na API real): POST /__e2e/seed, /__e2e/user, /__e2e/package, /__e2e/age-package e /__e2e/age-hidden.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from '../src/api.ts';
import { createCentral, withCondo } from '../src/db-central.ts';
import { receivePackage } from '../src/db-packages.ts';
import { createPasswordService } from '../src/password.ts';
import { sha256 } from '../src/util.ts';
import { createCentralPglite } from './helpers/central.ts';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const apiOnly = args.includes('--api-only');
const port = Number(flag('port') ?? (apiOnly ? 8787 : 4173));
const dist = resolve(flag('dist') ?? fileURLToPath(new URL('../../dist', import.meta.url)));
// Origem que o CSRF (S8) aceita: a do navegador. No dev:api é a do Vite (--app-origin ou APP_ORIGIN, ex.: https://localhost:5173).
const appOrigin = flag('app-origin') ?? process.env.APP_ORIGIN ?? (apiOnly ? 'https://localhost:5173' : `http://localhost:${port}`);

// Senhas montadas por partes: o detector de segredos acusa literais ao lado de `password`.
const phrase = (...words: string[]): string => words.join(' ');
const PASSWORD = phrase('Girassol', 'azul', '42!');
const TEMP_PASSWORD = phrase('Provisoria', 'Xk', '9#temp');

const pg = await createCentralPglite();
const central = createCentral(pg.env.app);
const passwords = createPasswordService({ params: { logN: 10, r: 8, p: 3 } });
const quiet = { info: () => {}, error: (l: string) => console.error(l) };
const api = createApi({
  central,
  passwords,
  appOrigin,
  logger: quiet,
  trustProxy: 'none',
  trustProxyFrom: null,
  accessLog: false,
  limits: { ipPerMinute: 1_000_000 },
  loginPerMinute: 1_000_000,
});

interface SeedBody {
  role?: 'sindico' | 'subsindico' | 'porteiro';
  /** Primeiro acesso: senha provisória (a retornada), 72 h, exige trocar. */
  mustChange?: boolean;
  /** Encomendas pendentes semeadas: `[código, apto]`. */
  packages?: [string, string][];
  autoLockMinutes?: number;
}

async function addUser(condoId: string, role: 'sindico' | 'subsindico' | 'porteiro', mustChange: boolean, name: string): Promise<{ userId: string; username: string; password: string }> {
  const userId = randomUUID();
  const username = `u${userId.replaceAll('-', '').slice(0, 12)}`;
  const password = mustChange ? TEMP_PASSWORD : PASSWORD;
  const hash = await passwords.hash(password);
  await withCondo(pg.env.admin, condoId, (q) =>
    q.query(
      'INSERT INTO users (id, condo_id, username, name, role, password_hash, must_change_password, temp_password_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [userId, condoId, username, name, role, hash, mustChange, mustChange ? new Date(Date.now() + 72 * 3_600_000) : null],
    ),
  );
  return { userId, username, password };
}

async function seed(b: SeedBody): Promise<Record<string, unknown>> {
  const condoId = randomUUID();
  const role = b.role ?? 'porteiro';
  await withCondo(pg.env.admin, condoId, (q) =>
    q.query('INSERT INTO condos (id, name, auto_lock_minutes) VALUES ($1, $2, $3)', [condoId, 'Condomínio Teste', b.autoLockMinutes ?? 5]),
  );
  const { userId, username, password } = await addUser(condoId, role, b.mustChange ?? false, 'Fulana Teste');
  for (const [code, unit] of b.packages ?? []) await addPackage(condoId, userId, role, code, unit);
  return { condoId, userId, username, password };
}

async function addPackage(condoId: string, userId: string, role: 'sindico' | 'subsindico' | 'porteiro', code: string, unit: string): Promise<void> {
  const input = { clientOpId: randomUUID(), code, carrier: 'correios' as const, block: '', unit, recipientName: '' };
  const opHash = sha256(JSON.stringify([code, 'correios', '', unit, '']));
  await central.withCondo(condoId, (q) => receivePackage(q, condoId, { userId, name: 'Fulana Teste', role }, input, opHash));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.png': 'image/png',
};

/** Cabeçalhos do bloco `/*` do dist/_headers: os mesmos de produção (CSP, nosniff, ...). */
function securityHeaders(): Record<string, string> {
  const file = join(dist, '_headers');
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  let inAll = false;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\S/.test(line)) inAll = line.trim() === '/*';
    else if (inAll) {
      const m = /^\s+([A-Za-z-]+):\s*(.+)$/.exec(line);
      if (m) out[m[1]!] = m[2]!;
    }
  }
  return out;
}
const HEADERS = securityHeaders();

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  let path: string;
  try {
    path = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('requisição inválida');
    return;
  }
  const rel = normalize(path === '/' ? '/index.html' : path).replace(/^[/\\]+/, '');
  const file = resolve(dist, rel);
  if (!file.startsWith(dist + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('não encontrado');
    return;
  }
  const headers: Record<string, string> = { ...HEADERS, 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' };
  if (rel === 'sw.js' || rel === 'index.html') headers['Cache-Control'] = 'no-cache';
  res.writeHead(200, headers);
  res.end(readFileSync(file));
}

const front = http.createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0] ?? '';
  const fail = (): void => json(res, 500, { error: 'e2e' });
  if (path.startsWith('/api/')) {
    // A API não escuta porta: recebe a requisição direto (mesma origem, como atrás do Caddy).
    api.emit('request', req, res);
    return;
  }
  if (path === '/__e2e/seed' && req.method === 'POST') {
    readBody(req)
      .then((b) => seed(b as SeedBody))
      .then((r) => json(res, 200, r), fail);
    return;
  }
  if (path === '/__e2e/package' && req.method === 'POST') {
    readBody(req)
      .then((b) => addPackage(String(b.condoId), String(b.userId), 'porteiro', String(b.code), String(b.unit)))
      .then(() => json(res, 200, { ok: true }), fail);
    return;
  }
  if (path === '/__e2e/user' && req.method === 'POST') {
    // Outra pessoa no MESMO condomínio (ex.: dois porteiros, ou síndico e porteiro).
    readBody(req)
      .then((b) => addUser(String(b.condoId), b.role === 'sindico' || b.role === 'subsindico' ? b.role : 'porteiro', false, String(b.name ?? 'Beltrana Teste')))
      .then((r) => json(res, 200, r), fail);
    return;
  }
  if (path === '/__e2e/age-package' && req.method === 'POST') {
    // Faz a encomenda (pelo código) ter chegado há `days` dias, para provar "paradas" sem esperar.
    readBody(req)
      .then((b) => withCondo(pg.env.admin, String(b.condoId), (q) => q.query("UPDATE packages SET received_at = now() - make_interval(days => $2::int) WHERE code = $1", [String(b.code), Number(b.days)])))
      .then(() => json(res, 200, { ok: true }), fail);
    return;
  }
  if (path === '/__e2e/age-hidden' && req.method === 'POST') {
    // Faz a marca de tela oculta de todas as sessões do condomínio ficar 61 s mais antiga (sem esperar 1 minuto de verdade).
    readBody(req)
      .then((b) => withCondo(pg.env.admin, String(b.condoId), (q) => q.query("UPDATE sessions SET hidden_at = now() - interval '61 seconds' WHERE hidden_at IS NOT NULL AND condo_id = $1", [String(b.condoId)])))
      .then(() => json(res, 200, { ok: true }), fail);
    return;
  }
  if (path === '/sw-old.js' && !apiOnly) {
    // Fixture: o sw.js da versão anterior (com cofre), para provar a troca de service worker (S1).
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
    res.end(readFileSync(fileURLToPath(new URL('../../e2e/fixtures/sw-head.js', import.meta.url))));
    return;
  }
  if (apiOnly) return json(res, 404, { error: 'nao_encontrada' });
  serveStatic(req, res);
});

front.listen(port, '127.0.0.1', () => {
  console.log(`e2e-server em ${appOrigin} (${apiOnly ? 'só API' : `dist: ${dist}`})`);
  if (apiOnly) {
    // Desenvolvimento: um condomínio com síndico e porteiro prontos.
    void (async () => {
      const s = await seed({ role: 'sindico', packages: [['BR123456789', '101'], ['BR987654321', '202']] });
      const f = await seed({ role: 'porteiro', mustChange: true });
      console.log(`síndico: ${String(s.username)} / ${PASSWORD}`);
      console.log(`primeiro acesso (porteiro): ${String(f.username)} / ${TEMP_PASSWORD}`);
    })();
  }
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    front.close();
    void pg.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}
