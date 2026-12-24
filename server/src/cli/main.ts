import { spawn } from 'node:child_process';
import { ConfigError, loadSupportConfig } from '../config.ts';
import { createPgDb } from '../db-pg.ts';
import { createPasswordService } from '../password.ts';
import { runCli } from './run.ts';

// Serviço `support` (docker compose run --rm support <comando> --por "<operador>"): conecta como portaria_maint.
let url: string;
try {
  url = loadSupportConfig(process.env).supportDatabaseUrl;
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Falha ao ler a configuração');
  process.exit(1);
}
const db = createPgDb(url, { max: 1 });

// Cifra em memória com o binário `age` (stdin -> stdout, sem arquivo; a chave pública vai como argumento, sem shell).
// Erros do age não são repassados (poderiam citar a entrada).
const AGE_BIN = process.env.AGE_BIN || 'age';

// Sonda `age --version` antes de qualquer leitura: sem o binário, o comando recusa sem tocar nos dados.
function ageAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn(AGE_BIN, ['--version'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
}

function ageEncrypt(recipient: string, plain: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(AGE_BIN, ['-a', '-r', recipient], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    p.stdout.on('data', (c: Buffer) => chunks.push(c));
    p.on('error', () => reject(new Error('age_indisponivel')));
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString('utf8').trimEnd()) : reject(new Error('age_falhou'))));
    p.stdin.on('error', () => {});
    p.stdin.end(plain);
  });
}

// Ctrl+C: fecha a conexão (o Postgres desfaz a transação em curso) e sai com 130. Nada fica pela metade.
process.once('SIGINT', () => {
  console.error('Interrompido.');
  void db.close().catch(() => {}).finally(() => process.exit(130));
});

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    db,
    passwords: createPasswordService(),
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    encrypt: ageEncrypt,
    ageAvailable,
    // Usuário do host (SUPPORT_OPERATOR=$(id -un)): vai para meta.ssh da auditoria.
    ...(process.env.SUPPORT_OPERATOR ? { ssh: process.env.SUPPORT_OPERATOR } : {}),
  });
} finally {
  await db.close().catch(() => {});
}
