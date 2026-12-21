import { fileURLToPath } from 'node:url';
import { createApp, consoleLogger } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { createPgDb } from './db-pg.ts';
import { Journal } from './journal.ts';
import { parseCidrs } from './ratelimit.ts';
import { runMigrations } from './migrate.ts';
import { buildRoutes } from './routes.ts';
import { startGcJob } from './sync.ts';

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

// Diário de segurança: confere a cadeia ao abrir. Se estiver quebrado, a API não sobe.
let journal: Journal;
try {
  journal = await Journal.open(config.journalPath, {
    log: log.info,
    onPoison: () => {
      log.error('diário de segurança indisponível (falha de escrita): encerrando');
      process.exit(1);
    },
  });
  log.info(`diário aberto (seq ${journal.lastSeq})`);
} catch (err) {
  log.error(`falha ao abrir o diário: ${err instanceof Error && err.name === 'JournalError' ? err.message : describe(err)}`);
  process.exit(1);
}

const db = createPgDb(config.databaseUrl, { statementTimeoutMs: 5_000, queryTimeoutMs: 6_000, onError: log.error });
const server = createApp({
  db,
  logger: log,
  corsOrigin: config.corsOrigin,
  trustProxy: config.trustProxy,
  trustProxyFrom: config.trustProxy === 'none' ? null : parseCidrs(config.trustProxyFrom),
  isHealthy: () => journal.healthy,
  extraRoutes: buildRoutes({ journal }),
});

const gc = startGcJob(db, log.info);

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
  const gcDone = gc.stop(); // espera o GC em curso (limitado pelos 10 s abaixo; transação interrompida dá rollback)
  // Conexões ociosas (keep-alive) são fechadas na hora; requisições em curso terminam.
  server.close(() => {
    gcDone.then(() => Promise.all([db.close(), journal.close()])).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
