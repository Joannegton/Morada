import pg from 'pg';

/** Chave do advisory lock de sessão do escritor do diário (diferente da das migrations). */
export const JOURNAL_WRITER_LOCK_KEY = '7340034001';

export interface WriterLock {
  /** Falso: outra instância da API já é a escritora do diário. */
  acquired: boolean;
  /** Solta o lock e fecha a conexão dedicada. */
  release(): Promise<void>;
}

/**
 * Garante um único escritor do diário: `pg_try_advisory_lock` numa conexão dedicada (fora do pool), que fica
 * presa enquanto o processo vive. `onLost` é chamado se essa conexão cair (o lock some com ela): a API deve encerrar.
 * Chamar antes de `Journal.open`, que repara a última linha do arquivo.
 */
export async function acquireWriterLock(connectionString: string, onLost: () => void, key: string = JOURNAL_WRITER_LOCK_KEY): Promise<WriterLock> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 });
  let closing = false;
  let fired = false;
  const lost = (): void => {
    if (closing || fired) return;
    fired = true;
    onLost();
  };
  // Sem listener, um erro de conexão derrubaria o processo sem aviso; com ele, tratamos como lock perdido.
  client.on('error', lost);
  client.on('end', lost);
  await client.connect();
  let acquired = false;
  try {
    const r = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS ok', [key]);
    acquired = r.rows[0]?.ok === true;
  } catch (err) {
    closing = true;
    await client.end().catch(() => {});
    throw err;
  }
  return {
    acquired,
    async release() {
      closing = true;
      await client.end().catch(() => {});
    },
  };
}
