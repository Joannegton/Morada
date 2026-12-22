import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createAdminServer, writeAdminSecret } from './admin-server.ts';
import { createApp, consoleLogger } from './app.ts';
import { acquireWriterLock } from './writer-lock.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { createPgDb } from './db-pg.ts';
import { Journal, restorePendingPath } from './journal.ts';
import { parseCidrs } from './ratelimit.ts';
import { runMigrations } from './migrate.ts';
import { buildRoutes } from './routes.ts';
import { startPairingJob } from './pairing.ts';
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

// Falha fechada: o restore.sh grava esta marca antes do pg_restore e só um restore-journal bem-sucedido a remove.
// Com ela, o banco pode estar restaurado sem a reaplicação do diário (tokens revogados ressuscitados): não sobe.
if (existsSync(restorePendingPath(config.journalPath))) {
  log.error('restauração incompleta (marca restore-pending ao lado do diário): NÃO suba a API. Rode de novo: docker compose run --rm --no-deps api node src/cli.ts restore-journal (ou --sem-diario), ou sh restore.sh com o dump');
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

// Um único escritor do diário (seq e h vivem na memória): lock de sessão numa conexão dedicada, presa enquanto o
// processo vive. Antes do Journal.open, que repara a última linha do arquivo. Conexão perdida = lock perdido: encerra.
try {
  const writer = await acquireWriterLock(config.databaseUrl, () => {
    log.error('conexão do lock do diário caiu: encerrando');
    process.exit(1);
  });
  if (!writer.acquired) {
    log.error('outra instância da API já é a escritora do diário (advisory lock ocupado): esta não sobe');
    await writer.release();
    process.exit(1);
  }
} catch (err) {
  log.error(`falha ao tomar o lock do diário: ${describe(err)}`);
  process.exit(1);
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
const pairingJob = startPairingJob(db, journal, log.info);

server.on('error', (err: NodeJS.ErrnoException) => {
  log.error(err.code === 'EADDRINUSE' ? `porta ${config.port} já está em uso` : `erro no servidor HTTP: ${describe(err)}`);
  process.exit(1);
});
server.listen(config.port, () => log.info(`api ouvindo na porta ${config.port}`));

// Listener administrativo: só 127.0.0.1, porta separada, segredo novo a cada subida (arquivo 0600 no volume do diário).
// A CLI usa isto para o que grava no diário: só a API escreve nele (instância única).
const adminServer = createAdminServer({ db, journal, secret: await writeAdminSecret(config.adminSecretPath) });
adminServer.on('error', (err: NodeJS.ErrnoException) => {
  log.error(err.code === 'EADDRINUSE' ? `porta administrativa ${config.adminPort} já está em uso` : `erro no listener administrativo: ${describe(err)}`);
  process.exit(1);
});
adminServer.listen(config.adminPort, '127.0.0.1');

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} recebido, encerrando`);
  const gcDone = Promise.all([gc.stop(), pairingJob.stop()]); // espera o GC em curso (limitado pelos 10 s abaixo; transação interrompida dá rollback)
  // Conexões ociosas (keep-alive) são fechadas na hora; requisições em curso terminam.
  server.close(() => {
    gcDone.then(() => Promise.all([db.close(), journal.close()])).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
  server.closeIdleConnections();
  adminServer.close();
  void unlink(config.adminSecretPath).catch(() => {});
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
