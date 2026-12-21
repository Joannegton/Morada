import { ConfigError, loadConfig } from './config.ts';
import { createEnrollCode, ENROLL_CODE_TTL_HOURS } from './codes.ts';
import { createPgDb } from './db-pg.ts';

// Uso: docker compose exec api node src/cli.ts enroll
const [command] = process.argv.slice(2);

if (command !== 'enroll') {
  console.error('uso: node src/cli.ts enroll');
  process.exit(2);
}

let databaseUrl: string;
try {
  databaseUrl = loadConfig(process.env).databaseUrl;
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Falha ao ler a configuração');
  process.exit(1);
}

const db = createPgDb(databaseUrl, { max: 1, statementTimeoutMs: 5_000, queryTimeoutMs: 6_000 });
try {
  const code = await createEnrollCode(db);
  console.log(`Código de cadastro (uso único, vale ${ENROLL_CODE_TTL_HOURS} h):\n${code}`);
} catch (err) {
  console.error(`falha ao gerar o código: ${err instanceof Error ? err.name : 'desconhecido'}`);
  process.exitCode = 1;
} finally {
  await db.close().catch(() => {});
}
