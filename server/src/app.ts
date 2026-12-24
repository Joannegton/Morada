import http from 'node:http';
import net from 'node:net';
import { ACTIONS, can, ROLES, type Action, type Role } from '../../shared/domain/permissions.ts';
import type { Central, SessionRow } from './db-central.ts';
import { HttpError, tooMany } from './http-error.ts';
import { clientIp, ipKey, isTrustedPeer, RateLimiter, type TrustProxy } from './ratelimit.ts';
import { readSessionToken } from './session.ts';
import { sha256 } from './util.ts';

export interface Logger {
  info(line: string): void;
  error(line: string): void;
}

export const consoleLogger: Logger = {
  info: (line) => console.log(line),
  error: (line) => console.error(line),
};

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * O que a rota exige (S15). Além das ações de `shared/domain/permissions.ts`:
 *  - `publica`: sem sessão (só o login);
 *  - `sessao-propria`: qualquer conta com sessão válida, agindo sobre a própria sessão (me, logout, activity).
 */
export type RouteAction = Action | 'publica' | 'sessao-propria';

const NON_PERMISSION_ACTIONS: readonly RouteAction[] = ['publica', 'sessao-propria'];

export function isRouteAction(v: unknown): v is RouteAction {
  return typeof v === 'string' && (ACTIONS.some((x) => x === v) || NON_PERMISSION_ACTIONS.some((x) => x === v));
}

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  central: Central;
  /** Chave do IP do cliente (IPv4 inteiro ou /64 do IPv6) para limites em memória. Nunca é logada. */
  ip: string;
  /** Prefixo do bloqueio de login (S5): /24 IPv4, /64 IPv6. Nunca vazio. */
  ipPrefix: string;
  /** IP completo, só se o access_log estiver ligado (S11); senão nulo. */
  accessIp: string | null;
  /** Parâmetros de caminho (`:id`). */
  params: Record<string, string>;
  /** Sessão válida (nula em rota pública ou `optional` sem sessão). O papel vem do banco a cada requisição. */
  session: SessionRow | null;
  /** sha256 do token da sessão. */
  tokenHash: Buffer | null;
  /** Token que o cliente apresentou (válido ou não), para o login apagar a sessão anterior. */
  presentedTokenHash: Buffer | null;
  limiter: RateLimiter;
}
export type Handler = (ctx: Ctx) => Promise<void>;

export interface RouteDef {
  method: Method;
  /** Caminho-modelo (`/api/v1/auth/me`, `/api/v1/packages/:id`). É o nome da rota no log. */
  path: string;
  /** Obrigatória: rota sem `action` impede a API de subir. */
  action: RouteAction;
  handler: Handler;
  /** `required` (padrão, 401 sem sessão), `optional` (o handler decide) ou `none` (só `publica`). */
  auth?: 'required' | 'optional' | 'none';
  /** Só rotas que declaram corpo o aceitam; nas demais, corpo => 400. */
  acceptsBody?: boolean;
  /** Renova a inatividade (S3). Padrão: só métodos que gravam. GET nunca renova. */
  renews?: boolean;
  /** Passa mesmo com `must_change_password` (S7): me, password, logout. */
  mustChangeOk?: boolean;
  /** Passa também com condomínio suspenso e com `must_change_password` (só o logout: sair tem de ser sempre possível). */
  anyState?: boolean;
}

export interface AppOptions {
  central: Central;
  routes: readonly RouteDef[];
  /** Origem do app: o CSRF exige `Origin` igual a ela (S8). */
  appOrigin: string;
  logger?: Logger;
  healthTimeoutMs?: number;
  /** Cache do resultado do /healthz, para sondagem frequente não virar carga no banco. */
  healthCacheMs?: number;
  trustProxy?: TrustProxy;
  /** Proxies confiáveis: só com o socket nesta lista os cabeçalhos de proxy valem. */
  trustProxyFrom?: net.BlockList | null;
  /** Grava o IP completo nos logins (S11, ACCESS_LOG=on). */
  accessLog?: boolean;
  limiter?: RateLimiter;
  /** Limites em memória. Não há limite global. */
  limits?: { ipPerMinute?: number };
}

export const MAX_BODY_BYTES = 64 * 1024;

export function send(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  opts: { close?: boolean; req?: http.IncomingMessage; headers?: Record<string, string | string[]> } = {},
): void {
  const noBody = status === 204 || status === 304;
  const json = noBody ? '' : JSON.stringify(body);
  const headers: http.OutgoingHttpHeaders = {
    ...(noBody ? {} : { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json) }),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  };
  if (opts.close) headers.Connection = 'close';
  Object.assign(headers, opts.headers);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v as string | number | string[]);
  res.statusCode = status;
  // Corpo que não foi (todo) lido: derruba a conexão depois de responder.
  if (opts.close) res.on('finish', () => (opts.req ?? res.req).destroy());
  res.end(json);
}

/**
 * Lê o corpo com teto. 411 sem Content-Length/chunked, 413 acima do teto
 * (o app responde e derruba a conexão).
 */
export function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  const declared = req.headers['content-length'];
  if (declared === undefined && req.headers['transfer-encoding'] === undefined) {
    return Promise.reject(new HttpError(411, 'length_required'));
  }
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared)) return Promise.reject(new HttpError(400, 'bad_request'));
    if (Number(declared) > maxBytes) return Promise.reject(new HttpError(413, 'too_large'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        chunks.length = 0;
        req.pause();
        reject(new HttpError(413, 'too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => !done && resolve(Buffer.concat(chunks)));
    req.on('error', (err) => !done && reject(err));
  });
}

/** Corpo JSON (objeto) de até 64 KiB (ou `maxBytes`); qualquer outra coisa é 400. */
export async function readJson(ctx: Pick<Ctx, 'req'>, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const buf = await readBody(ctx.req, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'bad_request');
  return parsed as Record<string, unknown>;
}

const WRITE_METHODS = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF (S8), em todo método que grava, inclusive o login: `Origin` igual ao do app. Sem `Origin`, só
 * `Sec-Fetch-Site: same-origin`. Sem nenhum dos dois, recusa.
 */
export function assertSameOrigin(req: http.IncomingMessage, appOrigin: string): void {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin !== appOrigin) throw new HttpError(403, 'origem_invalida');
    return;
  }
  if (req.headers['sec-fetch-site'] !== 'same-origin') throw new HttpError(403, 'origem_invalida');
}

/** Media type exato `application/json` (charset opcional). 415 nos demais. */
export function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  return /^application\/json(?:\s*;\s*charset=("?)utf-8\1)?$/i.test(value.trim());
}

/** Papel e matriz: o que a rota permite a cada papel. */
export function actionAllowed(role: Role, action: RouteAction): boolean {
  return action === 'publica' || action === 'sessao-propria' ? true : can(role, action);
}

export interface MatrixRow {
  method: Method;
  path: string;
  action: RouteAction;
  allowed: Record<Role, boolean>;
}

/** Matriz rotas x papéis, derivada do registro (S15): não existe lista mantida à mão. */
export function routeMatrix(routes: readonly RouteDef[]): MatrixRow[] {
  return routes.map((r) => ({
    method: r.method,
    path: r.path,
    action: r.action,
    allowed: Object.fromEntries(ROLES.map((role) => [role, actionAllowed(role, r.action)])) as Record<Role, boolean>,
  }));
}

/** Registro inválido => a API não sobe (S15). */
export function assertRegistry(routes: readonly RouteDef[]): void {
  const seen = new Set<string>();
  for (const r of routes) {
    const id = `${r.method} ${r.path}`;
    const action: unknown = r.action;
    if (!isRouteAction(action)) {
      throw new Error(`rota ${id} sem action válida: a API não sobe (S15)`);
    }
    if (seen.has(id)) throw new Error(`rota duplicada: ${id}`);
    seen.add(id);
    // `optional` deixa o handler decidir sem `can`: só serve a rotas da própria sessão.
    if (r.auth === 'optional' && action !== 'sessao-propria') throw new Error(`rota ${id}: auth optional só com action sessao-propria`);
    if ((action === 'publica') !== (r.auth === 'none')) throw new Error(`rota ${id}: auth none e action publica andam juntas`);
    if (r.method === 'GET' && r.renews) throw new Error(`rota ${id}: GET não renova a sessão (S3)`);
  }
}

async function pingWithTimeout(central: Central, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      central.ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Há corpo na requisição (Content-Length diferente de 0 ou Transfer-Encoding). */
function hasRequestBody(req: http.IncomingMessage): boolean {
  return (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') || req.headers['transfer-encoding'] !== undefined;
}

/**
 * IP para o access_log (S11). Sem proxy, `ip:porta` do socket. Atrás do Caddy (só `caddy`: com `cloudflare` o X-Client-Port não existe), o IP do cliente e a porta de origem que o
 * Caddy repassa em `X-Client-Port` (lida só com o socket em TRUST_PROXY_FROM; ausente ou inválida, grava só o IP).
 */
function accessIpOf(req: http.IncomingMessage, clientAddr: string, trust: TrustProxy, from: net.BlockList | null): string {
  const addr = req.socket.remoteAddress;
  let full = clientAddr;
  if (trust === 'none') {
    if (addr) full = `${addr}:${req.socket.remotePort ?? 0}`;
  } else if (trust === 'caddy' && isTrustedPeer(req, trust, from) && net.isIP(clientAddr) !== 0 && clientAddr !== addr) {
    const raw = req.headers['x-client-port'];
    const port = typeof raw === 'string' && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
    if (port >= 1 && port <= 65535) full = `${clientAddr}:${port}`;
  }
  return full.slice(0, 64);
}

/** Log de erro: só o código (SQLSTATE ou código do HttpError). Nunca message, detail, stack nem nome (S9). */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : 'sem_codigo';
}

export function createApp({
  central,
  routes,
  appOrigin,
  logger = consoleLogger,
  healthTimeoutMs = 2_000,
  healthCacheMs = 1_000,
  trustProxy = 'none',
  trustProxyFrom = null,
  accessLog = false,
  limiter = new RateLimiter(),
  limits = {},
}: AppOptions): http.Server {
  assertRegistry(routes);
  const ipPerMinute = limits.ipPerMinute ?? 120;

  let cache: { at: number; result: Promise<boolean> } | null = null;
  function health(): Promise<boolean> {
    const now = Date.now();
    if (cache && now - cache.at < healthCacheMs) return cache.result;
    const result = pingWithTimeout(central, healthTimeoutMs);
    cache = { at: now, result };
    return result;
  }

  // /healthz mínimo: só ok ou falha, sem versão nem detalhe. Fora do registro de permissões (sem sessão, sem dado).
  const HEALTH_PATH = '/healthz';
  async function serveHealth(res: http.ServerResponse): Promise<void> {
    if (await health()) send(res, 200, { ok: true });
    else send(res, 503, { error: 'unavailable' });
  }

  const byPath = new Map<string, Map<Method, RouteDef>>();
  for (const r of routes) {
    let methods = byPath.get(r.path);
    if (!methods) byPath.set(r.path, (methods = new Map()));
    methods.set(r.method, r);
  }
  const paramRoutes = [...byPath.entries()].filter(([p]) => p.includes(':')).map(([p, methods]) => ({ segments: p.split('/'), methods }));
  function match(path: string): { methods: Map<Method, RouteDef>; params: Record<string, string> } | null {
    const exact = byPath.get(path);
    if (exact && !path.includes(':')) return { methods: exact, params: {} };
    const parts = path.split('/');
    for (const { segments, methods } of paramRoutes) {
      if (segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = segments.every((seg, i) => {
        if (!seg.startsWith(':')) return seg === parts[i];
        params[seg.slice(1)] = parts[i]!;
        return parts[i] !== '';
      });
      if (ok) return { methods, params };
    }
    return null;
  }

  /** Sessão válida pelo token do cookie, ou nula. Inatividade e limite de 12 h são julgados aqui (S3, S14). */
  async function authenticate(tokenHash: Buffer | null): Promise<SessionRow | null> {
    if (!tokenHash) return null;
    const row = await central.auth.session(tokenHash);
    if (!row || !row.active) return null;
    const now = Date.now();
    if (new Date(row.expires_at).getTime() <= now) return null;
    if (now - new Date(row.last_seen_at).getTime() > row.auto_lock_minutes * 60_000) return null;
    // S21: ficou mais de 60 s com a tela oculta (inclusive app morto pelo sistema): a sessão é apagada, não só recusada.
    if (row.hidden_expired) {
      await central.auth.logout(tokenHash);
      return null;
    }
    return row;
  }

  // Limites contra conexões lentas ou abusivas (o app fica atrás do Caddy, mas não confia nele).
  const server = http.createServer(
    { headersTimeout: 10_000, requestTimeout: 30_000, keepAliveTimeout: 5_000, maxHeaderSize: 8192 },
    (req, res) => {
      const started = performance.now();
      // Log: só método, rota-modelo, status e duração. Nunca IP, token, corpo ou caminho cru.
      let routeName = '-';
      res.on('finish', () => {
        logger.info(`${req.method} ${routeName} ${res.statusCode} ${Math.round(performance.now() - started)}ms`);
      });

      handle().catch((err: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (err instanceof HttpError) {
          // Fecha a conexão se o corpo não foi lido até o fim (erro antes da leitura, 413, 411): sobra de corpo
          // no socket keep-alive viraria a próxima requisição.
          const unread = !req.readableEnded && hasRequestBody(req);
          send(res, err.status, { error: err.code, ...err.extra }, { close: err.status === 413 || err.status === 411 || unread, req, headers: err.headers });
          return;
        }
        // S9: só o código (SQLSTATE); a mensagem de um erro de banco carrega o valor que violou a restrição.
        logger.error(`erro interno: ${errorCode(err)}`);
        send(res, 500, { error: 'internal' });
      });

      async function handle(): Promise<void> {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const hasBody = hasRequestBody(req);
        // S21: a resposta da API depende do cookie.
        if (path.startsWith('/api/')) res.setHeader('Vary', 'Cookie');

        // Limite por IP (sem limite global): vale também para 404 e método errado.
        const clientAddr = clientIp(req, trustProxy, trustProxyFrom);
        const ip = ipKey(clientAddr);
        const wait = limiter.hit(`ip:${ip}`, ipPerMinute, 60_000);
        if (wait > 0) throw tooMany('rate_limited', wait);

        if (path === HEALTH_PATH) {
          routeName = HEALTH_PATH;
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.setHeader('Allow', 'GET, HEAD');
            return send(res, 405, { error: 'method_not_allowed' }, { close: hasBody, req });
          }
          if (hasBody) return send(res, 400, { error: 'bad_request' }, { close: true, req });
          return serveHealth(res);
        }

        const found = match(path);
        if (!found) return send(res, 404, { error: 'not_found' }, { close: hasBody, req });
        const method = (req.method === 'HEAD' ? 'GET' : req.method) as Method;
        const def = found.methods.get(method);
        const first = found.methods.values().next().value as RouteDef;
        routeName = first.path;
        if (!def) {
          const allowed: string[] = [...found.methods.keys()];
          if (allowed.includes('GET')) allowed.push('HEAD');
          res.setHeader('Allow', allowed.join(', '));
          return send(res, 405, { error: 'method_not_allowed' }, { close: hasBody, req });
        }
        if (hasBody && !def.acceptsBody) return send(res, 400, { error: 'bad_request' }, { close: true, req });

        const write = WRITE_METHODS.has(method);
        if (write) {
          assertSameOrigin(req, appOrigin);
          const ct = req.headers['content-type'];
          if ((hasBody || ct !== undefined) && !isJsonContentType(ct)) {
            return send(res, 415, { error: 'tipo_nao_suportado' }, { close: hasBody, req });
          }
        }

        const token = readSessionToken(req);
        const presentedTokenHash = token ? sha256(token) : null;
        const authMode = def.auth ?? 'required';
        let session: SessionRow | null = null;
        if (authMode !== 'none') {
          session = await authenticate(presentedTokenHash);
          if (!session && authMode === 'required') throw new HttpError(401, 'nao_autenticado');
        }
        // Com sessão, as barreiras valem sempre (também em rota `optional`); só `anyState` (logout) dispensa suspenso e troca obrigatória.
        if (session) {
          if (!def.anyState) {
            if (session.condo_status === 'suspenso') throw new HttpError(403, 'condominio_suspenso');
            if (session.must_change_password && !def.mustChangeOk) throw new HttpError(403, 'troque_a_senha');
          }
          if (!actionAllowed(session.role, def.action)) throw new HttpError(403, 'sem_permissao');
          if (def.renews ?? write) {
            if (!(await central.auth.touch(presentedTokenHash!))) throw new HttpError(401, 'nao_autenticado');
          }
        }

        await def.handler({
          req,
          res,
          central,
          ip,
          ipPrefix: ipKey(clientAddr, true),
          accessIp: accessLog ? accessIpOf(req, clientAddr, trustProxy, trustProxyFrom) : null,
          params: found.params,
          session,
          tokenHash: session ? presentedTokenHash : null,
          presentedTokenHash,
          limiter,
        });
      }
    },
  );
  server.maxConnections = 256;
  server.maxRequestsPerSocket = 100;
  return server;
}
