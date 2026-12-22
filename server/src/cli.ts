import { readFileSync } from 'node:fs';
import { createCondoCode } from './admin.ts';
import { HttpError } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { CLI_CODE_TTL_HOURS, createEnrollCode, ENROLL_CODE_TTL_HOURS, REENROLL_CODE_TTL_HOURS } from './codes.ts';
import { createPgDb } from './db-pg.ts';
import { checkJournal, markRestorePending, runRestore, type ChainReport, type RestoreReport } from './restore.ts';
import { acquireWriterLock } from './writer-lock.ts';

// Uso (no container da API):
//   node src/cli.ts enroll
//   node src/cli.ts reset-recovery <condoId> <deviceId>   (pede à API em execução: só ela escreve no diário)
//   node src/cli.ts authorize-rotation <condoId>
//   node src/cli.ts reenroll <condoId>
//   node src/cli.ts restore-journal [--check | --mark-pending] [--sem-diario]   (restauração: com a API parada; usado pelo restore.sh)
const [command, ...args] = process.argv.slice(2);

const USAGE: Record<string, string> = {
  enroll: 'enroll',
  'reset-recovery': 'reset-recovery <condoId> <deviceId>',
  'authorize-rotation': 'authorize-rotation <condoId>',
  reenroll: 'reenroll <condoId>',
  'restore-journal': 'restore-journal [--check | --mark-pending] [--sem-diario]',
};
const RESTORE_FLAGS = ['--check', '--mark-pending', '--sem-diario'];
const wanted = command === 'reset-recovery' ? 2 : command === 'enroll' || command === 'restore-journal' ? 0 : 1;
const argsOk = command === 'restore-journal' ? args.every((a) => RESTORE_FLAGS.includes(a)) : args.length === wanted;
if (!command || !(command in USAGE) || !argsOk) {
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

/** Nada vindo do diário vai cru para o terminal: sem caracteres de controle (escapes ANSI, \r, etc.). */
const clean = (v: string): string => v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

function printChain(c: ChainReport): void {
  console.log(
    `diário: ${c.lines} linha(s), último seq válido ${c.lastSeq}, arquivo gravado em ${clean(c.fileDate ?? 'sem arquivo')}, ` +
      `último token-revoked em ${clean(c.lastRevokedOn ?? 'nenhum')}`,
  );
  if (c.incompleteTailBytes > 0) console.log(`aviso: ${c.incompleteTailBytes} byte(s) de linha incompleta no fim foram ignorados`);
  if (!c.ok) console.error(`CADEIA QUEBRADA na linha ${c.brokenLine}: ${clean(c.error ?? '')}. O último seq válido é ${c.lastSeq}.`);
}

function printRestore(r: RestoreReport): void {
  for (const c of r.condos) {
    console.log(
      `condomínio ${clean(c.condoId)}: ${c.mode === 'journal' ? 'diário reaplicado' : c.fellBack ? 'MODO SEM DIÁRIO (intent sem commit)' : 'modo sem diário'}, ` +
        `${c.revoked} aparelho(s) revogado(s), código de recuperação ${c.recovery === 'kept' ? 'mantido' : c.recovery === 'set' ? 'do diário' : 'apagado'}` +
        `${c.keyIdApplied ? ', chave do diário' : ''}${c.recordsWiped ? ', registros antigos apagados (os aparelhos reenviam)' : ''}`,
    );
  }
  const none = r.condos.filter((c) => c.mode === 'none');
  if (none.length > 0) {
    console.log('Gere o código de recadastro de cada condomínio em modo sem diário: node src/cli.ts reenroll <condoId>');
  }
}

/** Códigos de saída: 0 ok, 3 cadeia quebrada, 4 diário ausente, 5 diário mais antigo que o dump (nada foi alterado). */
async function restoreJournal(): Promise<void> {
  const check = args.includes('--check');
  const noJournal = args.includes('--sem-diario');
  if (args.includes('--mark-pending')) {
    await markRestorePending(config.journalPath);
    console.log('marca restore-pending gravada: a API não sobe até um restore-journal bem-sucedido');
    return;
  }
  if (check) {
    const c = await checkJournal(config.journalPath);
    printChain(c);
    if (!c.exists) {
      console.error('falha: não há arquivo de diário. Use --sem-diario se ele realmente não existe mais.');
      process.exitCode = 4;
    } else process.exitCode = c.ok ? 0 : 3;
    return;
  }
  const lock = await acquireWriterLock(config.databaseUrl, () => {
    console.error('falha: a conexão do lock do diário caiu');
    process.exit(1);
  });
  try {
    if (!lock.acquired) throw new CliError('a API está rodando (lock do diário ocupado). Pare a API antes de restaurar.');
    const r = await runRestore(db, config.journalPath, { mode: noJournal ? 'none' : 'journal', log: (l) => console.log(l) });
    printChain(r.chain);
    if (r.status === 'journal-missing') {
      console.error('falha: não há arquivo de diário. Use --sem-diario se ele realmente não existe mais.');
      process.exitCode = 4;
    } else if (r.status === 'journal-older') {
      console.error(`falha: o diário (último seq ${r.chain.lastSeq}) é mais antigo que o dump (seq ${r.dumpSeq}): não cobre o que aconteceu até o dump. Nada foi alterado. Repita com --sem-diario.`);
      process.exitCode = 5;
    } else if (r.status === 'chain-broken') {
      console.error('Nada foi alterado. Para seguir em modo sem diário (revoga tudo), repita com --sem-diario.');
      process.exitCode = 3;
    } else {
      printRestore(r);
    }
  } finally {
    await lock.release();
  }
}

// A restauração mexe em condomínios grandes: sem os tetos de 5/6 s dos comandos curtos.
const db = createPgDb(config.databaseUrl, command === 'restore-journal' ? { max: 1 } : { max: 1, statementTimeoutMs: 5_000, queryTimeoutMs: 6_000 });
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
  } else if (command === 'restore-journal') {
    await restoreJournal();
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
