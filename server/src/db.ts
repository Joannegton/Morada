/** Interface mínima de banco. Implementada com `pg` (produção) e PGlite (testes). */
export interface Queryable {
  query<T extends object = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
  /** Script com vários comandos, sem parâmetros (usado pelas migrations). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /** BEGIN/COMMIT; qualquer erro faz ROLLBACK e é repassado. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
