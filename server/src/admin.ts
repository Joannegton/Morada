import { HttpError } from './app.ts';
import { createCliCode, type CliPurpose } from './codes.ts';
import type { Db } from './db.ts';
import { journaled, type Journal } from './journal.ts';
import { lockCondo } from './limits.ts';
import { retireRecovery } from './condo.ts';
import { isUuid, toBuffer } from './util.ts';

/** Gera um código `reenroll` ou `rotation` da CLI para um condomínio que existe (`rotation`: só sem código de recuperação). */
export async function createCondoCode(db: Db, purpose: Exclude<CliPurpose, 'enroll'>, condoId: string): Promise<string> {
  if (!isUuid(condoId)) throw new HttpError(400, 'bad_request');
  // Conferência e INSERT na mesma transação, sob o lock do condomínio: um PUT de recuperação concorrente não passa no meio.
  return db.transaction(async (tx) => {
    await lockCondo(tx, condoId);
    const { rows } = await tx.query<{ has_recovery: boolean }>('SELECT recovery_auth_hash IS NOT NULL AS has_recovery FROM sync_condos WHERE id = $1', [condoId]);
    if (rows.length === 0) throw new HttpError(404, 'not_found');
    // O código `rotation` é para quem não tem código de recuperação; com código, a rotação exige o código.
    if (purpose === 'rotation' && rows[0]!.has_recovery) throw new HttpError(409, 'recovery_active');
    return createCliCode(tx, purpose, condoId);
  });
}

/**
 * `cli.ts reset-recovery <condoId> <deviceId>` (3.6): aposenta o código de recuperação vigente (se houver) e
 * indica um aparelho ativo do condomínio como o único que pode cadastrar um código novo sem `currentAuth`.
 * Diário: `recovery-retired`. Banco: evento `recovery-reset`.
 */
export async function resetRecovery(db: Db, journal: Journal, condoId: string, deviceId: string): Promise<void> {
  if (!isUuid(condoId) || !isUuid(deviceId)) throw new HttpError(400, 'bad_request');
  await journaled(journal, db, async (tx, emit) => {
    await lockCondo(tx, condoId);
    const c = await tx.query<{ recovery_auth_hash: Uint8Array | null }>('SELECT recovery_auth_hash FROM sync_condos WHERE id = $1', [condoId]);
    if (!c.rows[0]) throw new HttpError(404, 'not_found');
    const d = await tx.query(
      'SELECT 1 FROM devices WHERE id = $1 AND condo_id = $2 AND NOT pending AND revoked_on IS NULL FOR UPDATE',
      [deviceId, condoId],
    );
    if (d.rows.length === 0) throw new HttpError(404, 'not_found');
    const old = c.rows[0].recovery_auth_hash;
    if (old) emit({ t: 'recovery-retired', condo: condoId, hash: toBuffer(old).toString('hex') });
    await retireRecovery(tx, condoId, deviceId);
    await tx.query(
      `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device) VALUES ($1, 'recovery-reset', false, NULL, $2)`,
      [condoId, deviceId],
    );
  });
}
