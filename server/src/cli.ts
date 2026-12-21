import { readFileSync } from 'node:fs';
import { createCondoCode } from './admin.ts';
import { HttpError } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { CLI_CODE_TTL_HOURS, createEnrollCode, ENROLL_CODE_TTL_HOURS, REENROLL_CODE_TTL_HOURS } from './codes.ts';
import { createPgDb } from './db-pg.ts';

// Uso (no container da API):
//   node src/cli.ts enroll
//   node src/cli.ts reset-recovery <condoId> <deviceId>   (pede à API em execução: só ela escreve no diário)
//   node src/cli.ts authorize-rotation <condoId>
//   node src/cli.ts reenroll <condoId>
const [command, ...args] = process.argv.slice(2);

const USAGE: Record<string, string> = {
  enroll: 'enroll',
  'reset-recovery': 'reset-recovery <condoId> <deviceId>',
  'authorize-rotation': 'authorize-rotation <condoId>',
  reenroll: 'reenroll <condoId>',
};
const wanted = command === 'reset-recovery' ? 2 : command === 'enroll' ? 0 : 1;
if (!command || !(command in USAGE) || args.length !== wanted) {
  console.error(`uso: node src/cli.ts ${command && command in USAGE ? USAGE[command] : Object.values(USAGE).join(' | ')}`);
  process.exit(2);
}

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Falha ao ler a configuração');
  process.exit(1);
}

class CliError extends Error {}

/** Comandos que gravam no diário vão pela API (listener administrativo em 127.0.0.1). */
async function viaApi(path: string, body: unknown): Promise<void> {
  let secret: string;
  try {
    secret = readFileSync(config.adminSecretPath, 'utf8').trim();
  } catch {
    throw new CliError('a API não está rodando (segredo administrativo ausente). Suba a API e tente de novo.');
  }
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${config.adminPort}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new CliError('a API não está rodando (sem resposta no listener administrativo). Suba a API e tente de novo.');
  }
  if (res.status === 401) throw new CliError('a API recusou o segredo administrativo (reiniciada? tente de novo).');
  if (res.status === 404) throw new CliError('condomínio ou aparelho não encontrado (o aparelho precisa estar ativo).');
  if (!res.ok) throw new CliError(`a API respondeu ${res.status}.`);
}

const db = createPgDb(config.databaseUrl, { max: 1, statementTimeoutMs: 5_000, queryTimeoutMs: 6_000 });
try {
  if (command === 'enroll') {
    const code = await createEnrollCode(db);
    console.log(`Código de cadastro (uso único, vale ${ENROLL_CODE_TTL_HOURS} h):\n${code}`);
  } else if (command === 'authorize-rotation') {
    const code = await createCondoCode(db, 'rotation', args[0]!);
    console.log(`Código de rotação (uso único, vale ${CLI_CODE_TTL_HOURS} h; só para condomínio sem código de recuperação):\n${code}`);
  } else if (command === 'reenroll') {
    const code = await createCondoCode(db, 'reenroll', args[0]!);
    console.log(`Código de recadastro (uso único, vale ${REENROLL_CODE_TTL_HOURS} h; só com zero aparelhos ativos):\n${code}`);
  } else {
    await viaApi('/admin/reset-recovery', { condoId: args[0], deviceId: args[1] });
    console.log('Código de recuperação aposentado. O aparelho indicado pode cadastrar um código novo.');
  }
} catch (err) {
  console.error(
    err instanceof HttpError
      ? `falha: ${err.code === 'not_found' ? 'condomínio não encontrado' : err.code === 'recovery_active' ? 'o condomínio tem código de recuperação: use a rotação com o código' : 'parâmetro inválido'}`
      : err instanceof CliError
        ? `falha: ${err.message}`
        : `falha: ${err instanceof Error ? err.name : 'desconhecida'}`,
  );
  process.exitCode = 1;
} finally {
  await db.close().catch(() => {});
}
