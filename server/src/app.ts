import http from 'node:http';
import type { Db } from './db.ts';
import type net from 'node:net';
import { RateLimiter, clientKey, type TrustProxy } from './ratelimit.ts';

export interface Logger {
  info(line: string): void;
  error(line: string): void;
}

export const consoleLogger: Logger = {
  info: (line) => console.log(line),
  error: (line) => console.error(line),
};

/** Erro com status HTTP próprio. O código vai na resposta; nada interno. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Campos extras do corpo de erro (ex.: `reason`, `on`) e cabeçalhos (ex.: `Retry-After`). */
  readonly extra: Record<string, unknown>;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

/** 429 com Retry-After (segundos). */
export function tooMany(code: 'rate_limited' | 'revoke_limit' | 'add_limit', retryAfterSec: number): HttpError {
  return new HttpError(429, code, {}, { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterSec))) });
}

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  db: Db;
  /** Chave do IP do cliente (IPv4 inteiro ou prefixo /64 do IPv6). Nunca é logada. */
  ip: string;
  /** Idem, mas com IPv4 em /24 e IPv6 em /48: para limites de 1 h (cadastro, claim, recuperação). */
  ipLong: string;
  /** Parâmetros de caminho (`:id`). */
  params: Record<string, string>;
  limiter: RateLimiter;
}
export type Handler = (ctx: Ctx) => Promise<void>;
export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface Route {
  /** Rota-modelo usada no log (nunca o caminho cru). */
  name: string;
  handlers: Partial<Record<Method, Handler>>;
  /** Só rotas que declaram corpo o aceitam; nas demais, corpo => 400. */
  acceptsBody?: boolean;
}

export interface AppOptions {
  db: Db;
  logger?: Logger;
  healthTimeoutMs?: number;
  /** Cache do resultado do /healthz, para sondagem frequente não virar carga no banco. */
  healthCacheMs?: number;
  /** Rotas adicionais por caminho exato (as rotas /v1 entram assim nos próximos itens). */
  extraRoutes?: Record<string, Route>;
  /** Origem do PWA permitida no CORS. Sem ela, nenhum cabeçalho CORS é enviado. */
  corsOrigin?: string | null;
  trustProxy?: TrustProxy;
  /** Proxies confiáveis: só com o socket nesta lista os cabeçalhos de proxy valem. */
  trustProxyFrom?: net.BlockList | null;
  /** Falso => /healthz responde 503 (ex.: diário de segurança indisponível). */
  isHealthy?: () => boolean;
  limiter?: RateLimiter;
  /** Limites em memória (seção 6.6). Não há limite global. */
  limits?: { ipPerMinute?: number; optionsPerMinute?: number };
}

export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export function send(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  opts: { close?: boolean; req?: http.IncomingMessage; headers?: Record<string, string> } = {},
): void {
  const noBody = status === 204;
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
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v as string | number);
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

/** Corpo JSON (objeto) de até 64 KiB; qualquer outra coisa é 400. */
export async function readJson(ctx: Ctx): Promise<Record<string, unknown>> {
  const buf = await readBody(ctx.req, 64 * 1024);
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'bad_request');
  return parsed as Record<string, unknown>;
}

async function dbIsUp(db: Db, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.query('SELECT 1'),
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

export function createApp({
  db,
  logger = consoleLogger,
  healthTimeoutMs = 2_000,
  healthCacheMs = 1_000,
  extraRoutes = {},
  corsOrigin = null,
  trustProxy = 'none',
  trustProxyFrom = null,
  isHealthy = () => true,
  limiter = new RateLimiter(),
  limits = {},
}: AppOptions): http.Server {
  const ipPerMinute = limits.ipPerMinute ?? 120;
  const optionsPerMinute = limits.optionsPerMinute ?? 600;
  let cache: { at: number; result: Promise<boolean> } | null = null;
  function health(): Promise<boolean> {
    const now = Date.now();
    if (cache && now - cache.at < healthCacheMs) return cache.result;
    const result = dbIsUp(db, healthTimeoutMs);
    cache = { at: now, result };
    return result;
  }

  const routes = new Map<string, Route>([
    [
      '/healthz',
      {
        name: '/healthz',
        handlers: {
          GET: async ({ res }) => {
            if (isHealthy() && (await health())) send(res, 200, { ok: true });
            else send(res, 503, { error: 'unavailable' });
          },
        },
      },
    ],
    ...Object.entries(extraRoutes),
  ]);
  // Rotas com parâmetro (`/v1/devices/:id`). As exatas têm prioridade (`/v1/devices/me`).
  const paramRoutes = [...routes.entries()]
    .filter(([path]) => path.includes(':'))
    .map(([path, route]) => ({ segments: path.split('/'), route }));
  function match(path: string): { route: Route; params: Record<string, string> } | null {
    const exact = routes.get(path);
    if (exact && !path.includes(':')) return { route: exact, params: {} };
    const parts = path.split('/');
    for (const { segments, route } of paramRoutes) {
      if (segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = segments.every((seg, i) => {
        if (!seg.startsWith(':')) return seg === parts[i];
        params[seg.slice(1)] = parts[i]!;
        return parts[i] !== '';
      });
      if (ok) return { route, params };
    }
    return null;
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
          const unread = !req.readableEnded && (req.headers['content-length'] !== undefined ? req.headers['content-length'] !== '0' : req.headers['transfer-encoding'] !== undefined);
          send(res, err.status, { error: err.code, ...err.extra }, { close: err.status === 413 || err.status === 411 || unread, req, headers: err.headers });
          return;
        }
        // Sem stack nem mensagem (pode carregar dados de conexão).
        logger.error(`erro interno: ${err instanceof Error ? err.name : 'desconhecido'}`);
        send(res, 500, { error: 'internal' });
      });

      async function handle(): Promise<void> {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const hasBody =
          (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
          req.headers['transfer-encoding'] !== undefined;

        // CORS: só a origem configurada, sem credentials. Sem CORS_ORIGIN, nada é enviado.
        if (corsOrigin) {
          res.setHeader('Vary', 'Origin');
          if (req.headers.origin === corsOrigin) {
            res.setHeader('Access-Control-Allow-Origin', corsOrigin);
            res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Jseq, X-Epoch, X-Head');
          }
        }
        if (req.method === 'OPTIONS') {
          // Preflight tem limite próprio, mais folgado (o navegador manda um por requisição cruzada).
          const optWait = limiter.hit(`opt:${clientKey(req, trustProxy, trustProxyFrom)}`, optionsPerMinute, 60_000);
          if (optWait > 0) throw tooMany('rate_limited', optWait);
          const allowed = Boolean(corsOrigin) && req.headers.origin === corsOrigin;
          return send(res, allowed ? 204 : 403, allowed ? null : { error: 'forbidden' }, {
            close: hasBody,
            req,
            headers: allowed
              ? {
                  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
                  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Key-Id',
                  'Access-Control-Max-Age': '600',
                }
              : {},
          });
        }

        // Limite por IP (sem limite global): vale também para 404 e método errado.
        const ip = clientKey(req, trustProxy, trustProxyFrom);
        const ipLong = clientKey(req, trustProxy, trustProxyFrom, true);
        const wait = limiter.hit(`ip:${ip}`, ipPerMinute, 60_000);
        if (wait > 0) throw tooMany('rate_limited', wait);

        const found = match(path);
        if (!found) return send(res, 404, { error: 'not_found' }, { close: hasBody, req });
        const { route, params } = found;
        routeName = route.name;

        const method = (req.method === 'HEAD' ? 'GET' : req.method) as Method;
        const handler = route.handlers[method];
        if (!handler) {
          const allowed: string[] = Object.keys(route.handlers);
          if (allowed.includes('GET')) allowed.push('HEAD');
          res.setHeader('Allow', allowed.join(', '));
          return send(res, 405, { error: 'method_not_allowed' }, { close: hasBody, req });
        }
        if (hasBody && !route.acceptsBody) return send(res, 400, { error: 'bad_request' }, { close: true, req });
        await handler({ req, res, db, ip, ipLong, params, limiter });
      }
    },
  );
  server.maxConnections = 256;
  server.maxRequestsPerSocket = 100;
  return server;
}
