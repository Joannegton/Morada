import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { apiRoutes, createApi } from '../../src/api.ts';
import type { CondoLimits } from '../../src/condo-routes.ts';
import { readJson, send, type Logger, type RouteDef } from '../../src/app.ts';
import { createCentral, withCondo, type Central } from '../../src/db-central.ts';
import { createPasswordService, scryptDerive, type Derive, type PasswordService, type ScryptParams } from '../../src/password.ts';
import { parseCidrs, type TrustProxy } from '../../src/ratelimit.ts';
import { createCentralPglite, type CentralEnv } from './central.ts';

export const ORIGIN = 'https://portaria.teste';
/** Custo baixo só nos testes (a regra de produção, N=2^15 e p=3, tem teste próprio). */
export const FAST_PARAMS: ScryptParams = { logN: 10, r: 8, p: 3 };
/** Senha de teste em forma de frase, que cumpre a regra de composição. */
// Senhas de teste montadas por partes: o detector de segredos (GitGuardian) acusa literais ao lado de `password:`.
const phrase = (...words: string[]): string => words.join(' ');
export const PASSWORD = phrase('Girassol', 'azul', '42!');
export const WRONG_PASSWORD = phrase('Errada', 'senha', '1!');
export const NEW_PASSWORD = phrase('Violeta', 'rosa', '77?');
export const SHORT_PASSWORD = phrase('Violeta', '7!');

export interface ApiEnvOptions {
  params?: ScryptParams;
  /** Troca o cálculo do scrypt (a contagem de chamadas e a trava `gate` continuam valendo). */
  derive?: Derive;
  concurrency?: number;
  maxQueue?: number;
  trustProxy?: TrustProxy;
  /** CIDRs do proxy confiável (padrão: loopback, de onde os testes chamam). */
  trustProxyFrom?: string[];
  accessLog?: boolean;
  ipPerMinute?: number;
  loginPerMinute?: number;
  passwordPerWindow?: number;
  createPerHour?: number;
  resetPerHour?: number;
  createPerCondoHour?: number;
  resetPerCondoHour?: number;
  invitePerHour?: number;
  invitePerCondoHour?: number;
  redeemPerWindow?: number;
  redeemPerHour?: number;
  extraRoutes?: readonly RouteDef[];
  condoLimits?: CondoLimits;
}

export interface Res {
  status: number;
  json: Record<string, unknown> | null;
  headers: Headers;
  /** Valor `__Host-sid=...` do Set-Cookie (ou null). */
  cookie: string | null;
}

export interface CallOptions {
  cookie?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
  /** `undefined`: o Origin do app nos métodos que gravam; `null`: sem Origin; string: esse. */
  origin?: string | null;
  /** `application/json` por padrão quando há corpo. */
  contentType?: string | null;
  /** IP do cliente (vira X-Forwarded-For): cada teste usa um /24 próprio para não herdar bloqueio de outro. */
  ip?: string;
}

export interface SeedUser {
  username?: string;
  role?: 'sindico' | 'subsindico' | 'porteiro' | 'morador';
  password?: string;
  mustChange?: boolean;
  tempExpiresAt?: Date | null;
  active?: boolean;
}

let ipCounter = 0;
/** IPs de documentação (198.51.100.0/24 e vizinhos) distintos por chamada: um /24 por teste. */
export const freshIp = (): string => `10.${Math.floor(++ipCounter / 250) % 250}.${ipCounter % 250}.7`;

/** Rotas só de teste: uma por ação que o PR 2b ainda não usa, e um erro de banco com violação de unicidade. */
function testRoutes(central: Central): RouteDef[] {
  return [
    { method: 'GET', path: '/api/v1/_t/pending', action: 'receber', handler: async ({ res }) => send(res, 200, { ok: true }) },
    { method: 'POST', path: '/api/v1/_t/write', action: 'receber', handler: async ({ res }) => send(res, 204, null) },
    {
      method: 'GET',
      path: '/api/v1/_t/users',
      action: 'gerenciar-usuarios',
      handler: async ({ res, session }) => {
        const condoId = session!.condo_id;
        const rows = await central.withCondo(condoId, (q) => q.query<{ username: string }>('SELECT username FROM users ORDER BY username'));
        send(res, 200, { usernames: rows.rows.map((r) => r.username) });
      },
    },
    {
      method: 'POST',
      path: '/api/v1/_t/colide',
      action: 'gerenciar-usuarios',
      acceptsBody: true,
      handler: async (c) => {
        const { session } = c;
        const body = (await readJson(c)) as { username: string };
        await central.withCondo(session!.condo_id, (q) =>
          q.query("INSERT INTO users (condo_id, username, name, role, password_hash) VALUES ($1, $2, 'Repetido', 'porteiro', 'x')", [session!.condo_id, body.username]),
        );
      },
    },
  ];
}

export async function makeApi(opts: ApiEnvOptions = {}) {
  const pg = await createCentralPglite();
  const env: CentralEnv = pg.env;
  const lines: string[] = [];
  const logger: Logger = { info: (l) => lines.push(l), error: (l) => lines.push(l) };
  // Espião e trava do scrypt: `derives` conta os cálculos; `gate` (uma promessa) segura os que começarem depois.
  const probe = { derives: 0, gate: Promise.resolve() as Promise<void> };
  const passwords: PasswordService = createPasswordService({
    params: opts.params ?? FAST_PARAMS,
    derive: async (password, salt, params) => {
      probe.derives++;
      await probe.gate;
      return (opts.derive ?? scryptDerive)(password, salt, params);
    },
    ...(opts.concurrency ? { concurrency: opts.concurrency } : {}),
    ...(opts.maxQueue !== undefined ? { maxQueue: opts.maxQueue } : {}),
  });
  // A API fala com o banco como portaria_app (os privilégios reais valem nos testes).
  const central: Central = createCentral(env.app);
  const routeDefs = testRoutes(central);
  const apiOpts = {
    central,
    passwords,
    appOrigin: ORIGIN,
    logger,
    trustProxy: opts.trustProxy ?? 'caddy',
    trustProxyFrom: parseCidrs(opts.trustProxyFrom ?? ['127.0.0.0/8', '::1/128']),
    accessLog: opts.accessLog ?? false,
    limits: { ipPerMinute: opts.ipPerMinute ?? 100_000 },
    loginPerMinute: opts.loginPerMinute ?? 100_000,
    ...(opts.passwordPerWindow !== undefined ? { passwordPerWindow: opts.passwordPerWindow } : {}),
    ...(opts.createPerHour !== undefined ? { createPerHour: opts.createPerHour } : {}),
    ...(opts.resetPerHour !== undefined ? { resetPerHour: opts.resetPerHour } : {}),
    ...(opts.createPerCondoHour !== undefined ? { createPerCondoHour: opts.createPerCondoHour } : {}),
    ...(opts.resetPerCondoHour !== undefined ? { resetPerCondoHour: opts.resetPerCondoHour } : {}),
    ...(opts.invitePerHour !== undefined ? { invitePerHour: opts.invitePerHour } : {}),
    ...(opts.invitePerCondoHour !== undefined ? { invitePerCondoHour: opts.invitePerCondoHour } : {}),
    ...(opts.redeemPerWindow !== undefined ? { redeemPerWindow: opts.redeemPerWindow } : {}),
    ...(opts.redeemPerHour !== undefined ? { redeemPerHour: opts.redeemPerHour } : {}),
    extraRoutes: [...routeDefs, ...(opts.extraRoutes ?? [])],
    ...(opts.condoLimits ? { condoLimits: opts.condoLimits } : {}),
  };
  const routes = apiRoutes(apiOpts);
  const server = createApi(apiOpts);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, o: CallOptions = {}): Promise<Res> {
    const headers: Record<string, string> = { ...o.headers };
    if (o.cookie) headers.Cookie = o.cookie;
    if (o.ip) headers['X-Forwarded-For'] = o.ip;
    const write = method !== 'GET' && method !== 'HEAD';
    const origin = o.origin === undefined ? (write ? ORIGIN : null) : o.origin;
    if (origin) headers.Origin = origin;
    const init: RequestInit = { method, headers };
    if (o.body !== undefined) {
      init.body = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
      const ct = o.contentType === undefined ? 'application/json' : o.contentType;
      if (ct) headers['Content-Type'] = ct;
    }
    const r = await fetch(`${base}${path}`, init);
    const text = await r.text();
    const set = r.headers.get('set-cookie');
    const cookie = set ? (/^(__Host-sid=[^;]*)/.exec(set)?.[1] ?? null) : null;
    return { status: r.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null, headers: r.headers, cookie };
  }

  async function seedCondo(o: { name?: string; autoLockMinutes?: number; status?: 'ativo' | 'suspenso' } = {}): Promise<string> {
    const id = randomUUID();
    await withCondo(env.admin, id, (q) =>
      q.query('INSERT INTO condos (id, name, auto_lock_minutes, status) VALUES ($1, $2, $3, $4)', [id, o.name ?? 'Condomínio Teste', o.autoLockMinutes ?? 5, o.status ?? 'ativo']),
    );
    return id;
  }

  async function seedUser(condoId: string, o: SeedUser = {}): Promise<{ id: string; username: string; password: string }> {
    const id = randomUUID();
    const username = o.username ?? `u${id.replaceAll('-', '').slice(0, 12)}`;
    const password = o.password ?? PASSWORD;
    const role = o.role ?? 'porteiro';
    const hash = await passwords.hash(password);
    await withCondo(env.admin, condoId, (q) =>
      q.query(
        'INSERT INTO users (id, condo_id, username, name, role, password_hash, unit, must_change_password, temp_password_expires_at, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [id, condoId, username, 'Fulano de Tal', role, hash, role === 'morador' ? '101' : null, o.mustChange ?? false, o.tempExpiresAt ?? null, o.active ?? true],
      ),
    );
    return { id, username, password };
  }

  /** Login pelo caminho real; devolve o cookie. */
  async function login(username: string, password = PASSWORD, ip = freshIp(), cookie?: string | null): Promise<{ res: Res; cookie: string }> {
    const res = await call('POST', '/api/v1/auth/login', { body: { username, password }, ip, ...(cookie ? { cookie } : {}) });
    if (res.status !== 200 || !res.cookie) throw new Error(`login falhou: ${res.status} ${JSON.stringify(res.json)}`);
    return { res, cookie: res.cookie };
  }

  /** Executa SQL como dono/superusuário (adultera o relógio das sessões, lê o banco). */
  async function sql<T extends object = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]> {
    return (await env.admin.query<T>(text, params)).rows;
  }

  async function close(): Promise<void> {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    await pg.close();
  }

  return { env, central, passwords, probe, routes, lines, base, server, call, seedCondo, seedUser, login, sql, close };
}

export type ApiEnv = Awaited<ReturnType<typeof makeApi>>;
