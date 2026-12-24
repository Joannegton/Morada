import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db, Queryable } from './db.ts';

/** Chave do advisory lock: duas instâncias nunca aplicam migrations ao mesmo tempo. */
const LOCK_KEY = 727027;
const FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;

export interface Migration {
  version: number;
  file: string;
}

export async function listMigrations(dir: string): Promise<Migration[]> {
  // Tudo que está na pasta precisa ser uma migration válida (inclusive "0002_x.SQL" ou "notas.txt"):
  // um arquivo ignorado em silêncio seria uma migration que nunca roda.
  const names = (await readdir(dir)).sort();
  const out: Migration[] = [];
  for (const file of names) {
    const m = FILE_RE.exec(file);
    if (!m) throw new Error(`Arquivo inválido em migrations/: ${file} (use NNNN_nome.sql, minúsculas)`);
    const version = Number(m[1]);
    if (out.some((x) => x.version === version)) throw new Error(`Versão de migration repetida: ${version}`);
    out.push({ version, file });
  }
  return out;
}

/** Checksum do conteúdo com fim de linha normalizado (checkout no Windows não pode mudar o hash). */
function checksum(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

async function lock(tx: Queryable): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
}

interface Loaded extends Migration {
  sql: string;
  sum: string;
}

interface Applied {
  version: number;
  checksum: string;
}

async function check(tx: Queryable, loaded: Loaded[]): Promise<Applied[]> {
  const { rows } = await tx.query<Applied>('SELECT version, checksum FROM schema_migrations ORDER BY version');
  for (const a of rows) {
    const file = loaded.find((m) => m.version === a.version);
    if (!file) throw new Error(`Migration ${a.version} está aplicada no banco mas não existe em migrations/`);
    if (file.sum !== a.checksum) throw new Error(`Migration ${file.file} foi editada depois de aplicada (checksum diferente). Crie uma migration nova`);
  }
  const last = rows.at(-1)?.version ?? 0;
  const old = loaded.find((m) => m.version < last && !rows.some((a) => a.version === m.version));
  if (old) throw new Error(`Migration ${old.file} é anterior à última aplicada (${last}) e nunca foi aplicada`);
  return rows;
}

/**
 * Reaplica os privilégios canônicos (`portaria_apply_grants()`, migration 0011) quando o papel portaria_app existe. O
 * migrate-cli chama ao fim de toda execução: um `up` depois de restauração manual ou de falha volta ao estado correto.
 * Devolve se aplicou (sem o papel, ou sem a função, não faz nada).
 */
export async function applyGrants(db: Db): Promise<boolean> {
  const r = await db.query<{ ok: boolean }>(
    "SELECT (to_regprocedure('public.portaria_apply_grants()') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app')) AS ok",
  );
  if (!r.rows[0]?.ok) return false;
  await db.query('SELECT public.portaria_apply_grants()');
  return true;
}

/**
 * Aplica as migrations pendentes, em ordem. Cada uma roda numa transação própria,
 * junto com o registro em schema_migrations: se falhar, nada dela fica. Idempotente.
 * Devolve as versões aplicadas nesta chamada.
 *
 * Como tudo roda em transação, uma migration não pode usar CREATE INDEX CONCURRENTLY
 * (nem VACUUM etc., que não rodam em transação). Para uma tabela grande, o caminho é
 * um passo operacional manual fora do runner, seguido de uma migration com IF NOT EXISTS.
 */
export async function runMigrations(db: Db, dir: string): Promise<number[]> {
  const files = await listMigrations(dir);
  const loaded: Loaded[] = [];
  for (const m of files) {
    const sql = await readFile(join(dir, m.file), 'utf8');
    loaded.push({ ...m, sql, sum: checksum(sql) });
  }

  // pg_advisory_xact_lock: o lock vale até o fim da transação e é liberado sozinho, mesmo em falha.
  await db.transaction(async (tx) => {
    await lock(tx);
    await tx.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, checksum text NOT NULL, applied_on date NOT NULL DEFAULT current_date)',
    );
    await check(tx, loaded);
  });

  const applied: number[] = [];
  for (const m of loaded) {
    await db.transaction(async (tx) => {
      await lock(tx);
      const rows = await check(tx, loaded); // revalida: outra instância pode ter aplicado enquanto esperávamos o lock
      if (rows.some((a) => a.version === m.version)) return;
      await tx.exec(m.sql);
      await tx.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [m.version, m.sum]);
      applied.push(m.version);
    });
  }
  return applied;
}
