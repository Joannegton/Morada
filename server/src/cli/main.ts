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
    // Usuário do host (SUPPORT_OPERATOR=$(id -un)): vai para meta.ssh da auditoria.
    ...(process.env.SUPPORT_OPERATOR ? { ssh: process.env.SUPPORT_OPERATOR } : {}),
  });
} finally {
  await db.close().catch(() => {});
}
