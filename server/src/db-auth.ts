import type { Queryable } from './db.ts';

/** Consultas da autenticação que rodam dentro de `withCondo` (camada de banco: as rotas não chamam `.query` direto). */

/** Nome do condomínio da transação (a RLS só deixa passar o da sessão). */
export async function condoName(q: Queryable, condoId: string): Promise<string | null> {
  const r = await q.query<{ name: string }>('SELECT name FROM condos WHERE id = $1', [condoId]);
  return r.rows[0]?.name ?? null;
}

/** Grava o hash novo e encerra o regime de senha provisória (auth_set_password: a API não tem UPDATE em password_hash). Falso se a conta não existe neste condomínio. */
export async function setPassword(q: Queryable, userId: string, passwordHash: string): Promise<boolean> {
  const r = await q.query<{ ok: boolean }>('SELECT auth_set_password($1, $2, NULL::int) AS ok', [userId, passwordHash]);
  return r.rows[0]?.ok === true;
}

/**
 * Cria uma sessão pela função `auth_ok` dentro da transação (troca de senha: o token novo nasce junto com o hash novo).
 * Não grava IP: não é um login.
 */
export async function startSession(q: Queryable, userId: string, tokenHash: Uint8Array, expiresAt: Date, ipPrefix: string): Promise<void> {
  await q.query('SELECT auth_ok($1, $2, $3, $4, NULL)', [userId, Buffer.from(tokenHash), expiresAt, ipPrefix]);
}
