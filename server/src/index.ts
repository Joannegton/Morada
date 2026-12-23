import { fileURLToPath } from 'node:url';
import { createApi } from './api.ts';
import { consoleLogger } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { createCentral } from './db-central.ts';
import { createPgDb } from './db-pg.ts';
import { runMigrations } from './migrate.ts';
import { createPasswordService } from './password.ts';
import { parseCidrs } from './ratelimit.ts';

const log = consoleLogger;

/** Loga só o código (SQLSTATE ou errno), nunca mensagem nem nome: a mensagem de um erro pode carregar dados (S9). */
function describe(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'sem_codigo';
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
// A API só migra se receber a URL do dono (desenvolvimento). Em produção as migrations rodam no serviço
// `api-migrate` (src/migrate-cli.ts) e a API nem tem a credencial do dono.
if (config.migrationDatabaseUrl) {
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
} else {
  log.info('migrations não executadas aqui (sem MIGRATION_DATABASE_URL)');
}

const db = createPgDb(config.databaseUrl, { statementTimeoutMs: 5_000, queryTimeoutMs: 6_000, onError: log.error });
const server = createApi({
  central: createCentral(db),
  passwords: createPasswordService(),
  appOrigin: config.appOrigin,
  logger: log,
  trustProxy: config.trustProxy,
  trustProxyFrom: config.trustProxy === 'none' ? null : parseCidrs(config.trustProxyFrom),
  accessLog: config.accessLog,
});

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
