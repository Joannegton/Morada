import { readFileSync } from 'node:fs';

export interface Config {
  /** Conexão da API (papel portaria_app, sem DDL), já com a senha montada. */
  databaseUrl: string;
  /** Conexão das migrations (dono do schema). Sem MIGRATION_DATABASE_URL, é a mesma da API. */
  migrationDatabaseUrl: string;
  port: number;
  /** Origem do PWA permitida no CORS. Só lida e validada por enquanto (ID-032 aplica). */
  corsOrigin: string | null;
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

  let corsOrigin: string | null = null;
  const rawCors = env.CORS_ORIGIN?.trim();
  if (rawCors) {
    if (!isOrigin(rawCors)) problems.push('CORS_ORIGIN deve ser uma origem https://host[:porta], sem caminho nem barra final');
    else corsOrigin = rawCors;
  }

  if (problems.length > 0 || databaseUrl === null) throw new ConfigError(problems);
  return { databaseUrl, migrationDatabaseUrl: migrationUrl ?? databaseUrl, port, corsOrigin };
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
    return u.protocol === 'https:' && u.origin === value;
  } catch {
    return false;
  }
}
