import pg from 'pg';
import type { Db, Queryable } from './db.ts';

export interface PgOptions {
  max?: number;
  /** Teto no servidor por comando (statement_timeout). Sem valor: sem teto (migrations). */
  statementTimeoutMs?: number;
  /** Teto no cliente por consulta (query_timeout). */
  queryTimeoutMs?: number;
  /** Erro em conexão ociosa; recebe só name/code. */
  onError?: (info: string) => void;
}

function wrap(q: pg.Pool | pg.PoolClient): Queryable {
  return {
    async query<T extends object>(sql: string, params?: readonly unknown[]) {
      const r = await q.query<T & pg.QueryResultRow>(sql, params ? [...params] : undefined);
      return { rows: r.rows };
    },
    async exec(sql) {
      await q.query(sql);
    },
  };
}

export function createPgDb(connectionString: string, opts: PgOptions = {}): Db {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ...(opts.statementTimeoutMs ? { statement_timeout: opts.statementTimeoutMs } : {}),
    ...(opts.queryTimeoutMs ? { query_timeout: opts.queryTimeoutMs } : {}),
  });
  // Erro em conexão ociosa não pode derrubar o processo (ex.: banco reiniciou). Loga só name/code.
  pool.on('error', (err: Error & { code?: string }) => opts.onError?.(`erro no pool: ${err.name}${err.code ? ` ${err.code}` : ''}`));
  return {
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        // Se nem o ROLLBACK passar, a conexão está suspeita: descarta em vez de devolver ao pool.
        await client.query('ROLLBACK').catch(() => {
          broken = true;
        });
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}
