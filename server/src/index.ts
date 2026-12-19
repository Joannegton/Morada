import { fileURLToPath } from 'node:url';
import { createApp, consoleLogger } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { createPgDb } from './db-pg.ts';
import { runMigrations } from './migrate.ts';

const log = consoleLogger;

/** Loga só name/code: a mensagem de um erro pode carregar dados de conexão. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return 'desconhecido';
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? `${err.name} ${code}` : err.name;
}

process.on('unhandledRejection', (reason) => {
  log.error(`unhandledRejection: ${describe(reason)}`);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  log.error(`uncaughtException: ${describe(err)}`);
  process.exit(1);
});

let config: Config;
try {
  config = loadConfig(process.env);
} catch (err) {
  log.error(err instanceof ConfigError ? err.message : 'Falha ao ler a configuração');
  process.exit(1);
}

// Migrations com o dono do schema (sem timeouts de comando); a API com o papel restrito.
const migrationDb = createPgDb(config.migrationDatabaseUrl, { max: 1, onError: log.error });
try {
  const applied = await runMigrations(migrationDb, fileURLToPath(new URL('../migrations', import.meta.url)));
  log.info(applied.length > 0 ? `migrations aplicadas: ${applied.join(', ')}` : 'migrations em dia');
} catch (err) {
  log.error(`falha nas migrations: ${err instanceof Error && err.name !== 'Error' ? describe(err) : (err as Error).message}`);
  await migrationDb.close().catch(() => {});
  process.exit(1);
}
await migrationDb.close().catch(() => {});

const db = createPgDb(config.databaseUrl, { statementTimeoutMs: 5_000, queryTimeoutMs: 6_000, onError: log.error });
const server = createApp({ db, logger: log });

server.on('error', (err: NodeJS.ErrnoException) => {
  log.error(err.code === 'EADDRINUSE' ? `porta ${config.port} já está em uso` : `erro no servidor HTTP: ${describe(err)}`);
  process.exit(1);
});
server.listen(config.port, () => log.info(`api ouvindo na porta ${config.port}`));

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} recebido, encerrando`);
  // Conexões ociosas (keep-alive) são fechadas na hora; requisições em curso terminam.
  server.close(() => {
    db.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
