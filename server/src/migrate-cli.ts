import { fileURLToPath } from 'node:url';
import { ConfigError, loadMigrationConfig } from './config.ts';
import { createPgDb } from './db-pg.ts';
import { applyGrants, runMigrations } from './migrate.ts';

// Execução única (serviço api-migrate): aplica as migrations com o dono do schema e sai.
let url: string;
try {
  url = loadMigrationConfig(process.env).migrationDatabaseUrl;
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Falha ao ler a configuração');
  process.exit(1);
}
const db = createPgDb(url, { max: 1 });
try {
  const applied = await runMigrations(db, fileURLToPath(new URL('../migrations', import.meta.url)));
  console.log(applied.length > 0 ? `migrations aplicadas: ${applied.join(', ')}` : 'migrations em dia');
  console.log((await applyGrants(db)) ? 'privilégios canônicos aplicados' : 'privilégios: papel portaria_app ausente, nada a aplicar');
} catch (err) {
  console.error(`falha nas migrations: ${err instanceof Error ? err.message : 'desconhecido'}`);
  process.exitCode = 1;
} finally {
  await db.close().catch(() => {});
}
