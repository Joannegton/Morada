import type { Queryable } from './db.ts';
import { generateCliCode, hashCliCode } from './util.ts';

export const ENROLL_CODE_TTL_HOURS = 24;
export const CLI_CODE_TTL_HOURS = 24;
/** O recadastro reabre um condomínio inteiro: janela curta. */
export const REENROLL_CODE_TTL_HOURS = 2;

export type CliPurpose = 'enroll' | 'reenroll' | 'rotation';

const TTL_HOURS: Record<CliPurpose, number> = { enroll: ENROLL_CODE_TTL_HOURS, rotation: CLI_CODE_TTL_HOURS, reenroll: REENROLL_CODE_TTL_HOURS };

/**
 * Gera um código de uso único da CLI. Só o hash vai para o banco; o código sai uma única vez.
 * `condoId` é obrigatório em `reenroll` e `rotation` e proibido em `enroll` (o CHECK da tabela também garante).
 */
export async function createCliCode(db: Queryable, purpose: CliPurpose, condoId: string | null = null): Promise<string> {
  const code = generateCliCode();
  await db.query(
    `INSERT INTO cli_codes (code_hash, purpose, condo_id, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4::int))`,
    [hashCliCode(code), purpose, condoId, TTL_HOURS[purpose]],
  );
  return code;
}

/** Gera um código de cadastro de uso único. */
export function createEnrollCode(db: Queryable): Promise<string> {
  return createCliCode(db, 'enroll');
}

const MATCH = `code_hash = $1 AND purpose = $2 AND condo_id IS NOT DISTINCT FROM $3 AND NOT used AND expires_at > now()`;

/** Só confere (sem gravar) se o código vale. Usado antes de revelar qualquer estado do condomínio. */
export async function isCliCodeValid(tx: Queryable, code: string, purpose: CliPurpose, condoId: string | null): Promise<boolean> {
  const { rows } = await tx.query(`SELECT 1 FROM cli_codes WHERE ${MATCH}`, [hashCliCode(code), purpose, condoId]);
  return rows.length > 0;
}

/**
 * Consome (atomicamente) um código da CLI. Falso se não existir, for de outra finalidade ou outro condomínio,
 * já tiver sido usado ou tiver expirado. Chamar dentro da transação que depende do código.
 */
export async function consumeCliCode(tx: Queryable, code: string, purpose: CliPurpose, condoId: string | null): Promise<boolean> {
  const { rows } = await tx.query(`UPDATE cli_codes SET used = true WHERE ${MATCH} RETURNING 1`, [hashCliCode(code), purpose, condoId]);
  return rows.length > 0;
}
