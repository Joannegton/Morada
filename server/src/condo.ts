import type { Queryable } from './db.ts';

/**
 * Aposenta o código de recuperação (hash e blob a NULL) e indica quem pode cadastrar o próximo sem `currentAuth`
 * (`resetDevice`; NULL = ninguém). O chamador emite `recovery-retired` no diário, se havia código.
 */
export async function retireRecovery(tx: Queryable, condoId: string, resetDevice: string | null): Promise<void> {
  await tx.query('UPDATE sync_condos SET recovery_auth_hash = NULL, recovery_blob = NULL, recovery_reset_device = $2 WHERE id = $1', [condoId, resetDevice]);
}

/** Um código de recuperação novo foi gravado: os códigos `rotation` pendentes da CLI deixam de valer. */
export async function invalidateRotationCodes(tx: Queryable, condoId: string): Promise<void> {
  await tx.query(`UPDATE cli_codes SET used = true WHERE condo_id = $1 AND purpose = 'rotation' AND NOT used`, [condoId]);
}

/**
 * Apaga os registros e os pareamentos do condomínio e zera os contadores (`bytes_used`, `records_count`, `gc_rev`).
 * Os pareamentos embrulham o M antigo; os `records` estão cifrados com ele. `rev` continua subindo.
 * Chamar sob `lockCondo`, na mesma ordem do push.
 */
export async function wipeCondoData(tx: Queryable, condoId: string): Promise<void> {
  await tx.query('DELETE FROM records WHERE condo_id = $1', [condoId]);
  await tx.query('DELETE FROM pairings WHERE condo_id = $1', [condoId]);
  await tx.query('UPDATE sync_condos SET bytes_used = 0, records_count = 0, gc_rev = 0 WHERE id = $1', [condoId]);
}
