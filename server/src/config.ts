import { readFileSync } from 'node:fs';
import { parseCidrs, type TrustProxy } from './ratelimit.ts';

export interface Config {
  /** Conexão da API (papel portaria_app, sem DDL), já com a senha montada. */
  databaseUrl: string;
  /** Conexão das migrations (dono do schema). Sem MIGRATION_DATABASE_URL a API não migra (serviço `api-migrate`). */
  migrationDatabaseUrl: string | null;
  port: number;
  /** Origem do app (mesma da API, sem CORS): o CSRF exige `Origin` igual a ela (S8). https://host[:porta]; http só para localhost (desenvolvimento). */
  appOrigin: string;
  /** S11: grava o IP dos logins no access_log. Desligado por padrão, até a confirmação jurídica (Marco Civil, art. 15). */
  accessLog: boolean;
  /** Em quem confiar para o IP do cliente: `none` (socket), `caddy` (X-Forwarded-For) ou `cloudflare` (CF-Connecting-IP). */
  trustProxy: TrustProxy;
  /** CIDRs dos proxies confiáveis (obrigatório com TRUST_PROXY): só deles se lê X-Forwarded-For/CF-Connecting-IP. */
  trustProxyFrom: string[];
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Configuração inválida:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

type ReadFile = (path: string) => string;

/** Senha de arquivo: 16 a 128 caracteres de [A-Za-z0-9._~-], e nunca o texto de exemplo. */
const PASSWORD_RE = /^[A-Za-z0-9._~-]{16,128}$/;

/** Mensagens nunca incluem o valor de uma URL de banco nem de senha. */
export function loadConfig(env: Record<string, string | undefined>, readFile: ReadFile = (p) => readFileSync(p, 'utf8')): Config {
  const problems: string[] = [];

  const databaseUrl = resolveDbUrl('DATABASE_URL', 'DATABASE_PASSWORD_FILE', env, readFile, problems, true);
  const migrationUrl = resolveDbUrl('MIGRATION_DATABASE_URL', 'MIGRATION_DATABASE_PASSWORD_FILE', env, readFile, problems, false);

  let port = 8080;
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    if (!/^\d{1,5}$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
      problems.push('PORT deve ser um inteiro entre 1 e 65535');
    } else port = Number(rawPort);
  }

  let appOrigin = '';
  const rawApp = env.APP_ORIGIN?.trim();
  if (!rawApp) problems.push('APP_ORIGIN é obrigatória (origem do app, ex.: https://portaria.exemplo.com.br)');
  else if (!isOrigin(rawApp)) problems.push('APP_ORIGIN deve ser uma origem https://host[:porta] (http só para localhost), sem caminho nem barra final');
  else appOrigin = rawApp;

  let accessLog = false;
  const rawAccess = env.ACCESS_LOG?.trim().toLowerCase();
  if (rawAccess) {
    if (rawAccess !== 'on' && rawAccess !== 'off') problems.push('ACCESS_LOG deve ser on ou off');
    else accessLog = rawAccess === 'on';
  }

  let trustProxy: TrustProxy = 'none';
  const rawTrust = env.TRUST_PROXY?.trim();
  if (rawTrust) {
    if (rawTrust !== 'caddy' && rawTrust !== 'cloudflare') problems.push('TRUST_PROXY deve ser caddy ou cloudflare (ou ficar vazio)');
    else trustProxy = rawTrust;
  }

  // S4: atrás do Caddy, sem TRUST_PROXY todo cliente teria o IP do proxy e o bloqueio por (conta, prefixo) não valeria nada.
  if (trustProxy === 'none' && appOrigin.startsWith('https://')) {
    problems.push('TRUST_PROXY é obrigatório com APP_ORIGIN https (caddy ou cloudflare), junto com TRUST_PROXY_FROM');
  }
  const trustProxyFrom = (env.TRUST_PROXY_FROM ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  if (trustProxy !== 'none' && trustProxyFrom.length === 0) {
    problems.push('TRUST_PROXY_FROM é obrigatória com TRUST_PROXY (lista de CIDRs dos proxies, separados por vírgula)');
  }
  try {
    parseCidrs(trustProxyFrom);
  } catch {
    problems.push('TRUST_PROXY_FROM deve ser uma lista de IPs/CIDRs válidos, separados por vírgula');
  }

  if (problems.length > 0 || databaseUrl === null) throw new ConfigError(problems);
  return { databaseUrl, migrationDatabaseUrl: migrationUrl, port, appOrigin, accessLog, trustProxy, trustProxyFrom };
}

/** Só a conexão das migrations (serviço `api-migrate`): MIGRATION_DATABASE_URL é obrigatória. */
export function loadMigrationConfig(
  env: Record<string, string | undefined>,
  readFile: ReadFile = (p) => readFileSync(p, 'utf8'),
): { migrationDatabaseUrl: string } {
  const problems: string[] = [];
  const url = resolveDbUrl('MIGRATION_DATABASE_URL', 'MIGRATION_DATABASE_PASSWORD_FILE', env, readFile, problems, true);
  if (problems.length > 0 || url === null) throw new ConfigError(problems);
  return { migrationDatabaseUrl: url };
}

/** Só a conexão da CLI de suporte (serviço `support`, papel portaria_maint): SUPPORT_DATABASE_URL é obrigatória. */
export function loadSupportConfig(
  env: Record<string, string | undefined>,
  readFile: ReadFile = (p) => readFileSync(p, 'utf8'),
): { supportDatabaseUrl: string } {
  const problems: string[] = [];
  const url = resolveDbUrl('SUPPORT_DATABASE_URL', 'SUPPORT_DATABASE_PASSWORD_FILE', env, readFile, problems, true);
  if (problems.length > 0 || url === null) throw new ConfigError(problems);
  return { supportDatabaseUrl: url };
}

function resolveDbUrl(
  urlVar: string,
  fileVar: string,
  env: Record<string, string | undefined>,
  readFile: ReadFile,
  problems: string[],
  required: boolean,
): string | null {
  const raw = env[urlVar]?.trim() ?? '';
  if (!raw) {
    if (required) problems.push(`${urlVar} é obrigatória (postgres://usuario@host:5432/banco, com ${fileVar} ou senha na URL)`);
    return null;
  }
  if (!/^postgres(ql)?:\/\//.test(raw)) {
    problems.push(`${urlVar} deve começar com postgres:// ou postgresql://`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${urlVar} não é uma URL válida`);
    return null;
  }
  const file = env[fileVar]?.trim();
  if (!file) return raw;

  if (url.password) {
    problems.push(`${urlVar} não deve ter senha quando ${fileVar} é usado`);
    return null;
  }
  let password: string;
  try {
    password = readFile(file).replace(/[\r\n]+$/, '');
  } catch {
    problems.push(`não foi possível ler o arquivo de ${fileVar}`);
    return null;
  }
  if (!PASSWORD_RE.test(password) || /troque/i.test(password)) {
    problems.push(`senha de ${fileVar} inválida: use 16 a 128 caracteres de A-Z a-z 0-9 . _ ~ - e não o texto de exemplo`);
    return null;
  }
  url.password = password;
  return url.toString();
}

function isOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    if (u.origin !== value) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
  } catch {
    return false;
  }
}
