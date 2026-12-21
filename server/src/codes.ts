import type { Queryable } from './db.ts';
import { generateCliCode, hashCliCode } from './util.ts';

export const ENROLL_CODE_TTL_HOURS = 24;

/** Gera um código de cadastro de uso único. Só o hash vai para o banco; o código sai uma única vez. */
export async function createEnrollCode(db: Queryable): Promise<string> {
  const code = generateCliCode();
  await db.query(
    `INSERT INTO cli_codes (code_hash, purpose, expires_at) VALUES ($1, 'enroll', now() + make_interval(hours => $2::int))`,
    [hashCliCode(code), ENROLL_CODE_TTL_HOURS],
  );
  return code;
}
