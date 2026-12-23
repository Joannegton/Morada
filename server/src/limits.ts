import { HttpError, tooMany } from './app.ts';
import type { Queryable } from './db.ts';

export const REVOKE_LIMIT_PER_DAY = 2;
export const ADD_LIMIT_PER_DAY = 5;

/** Segundos até a meia-noite do banco (a mesma data que `current_date` usa nas contagens). */
async function secondsToMidnight(tx: Queryable): Promise<number> {
  const { rows } = await tx.query<{ s: number }>(
    `SELECT ceil(extract(epoch FROM (date_trunc('day', now()) + interval '1 day' - now())))::int AS s`,
  );
  return rows[0]?.s ?? 3600;
}

/** Trava o condomínio: serializa limites e contagens. Deve ser o primeiro passo da transação. */
export async function lockCondo(tx: Queryable, condoId: string): Promise<void> {
  await tx.query('SELECT 1 FROM sync_condos WHERE id = $1 FOR UPDATE', [condoId]);
}

/**
 * Confere, já sob `lockCondo`, que o aparelho que age ainda está ativo (não revogado, não pendente).
 * Fecha a corrida em que dois aparelhos se revogam ao mesmo tempo: o segundo enxerga a revogação do primeiro.
 * Trava a linha do aparelho (FOR UPDATE) até o fim da transação.
 */
export async function assertActorActive(tx: Queryable, deviceId: string): Promise<void> {
  const { rows } = await tx.query<{ pending: boolean; revoked_reason: string | null; revoked_on: string | null }>(
    'SELECT pending, revoked_reason, revoked_on::text AS revoked_on FROM devices WHERE id = $1 FOR UPDATE',
    [deviceId],
  );
  const d = rows[0];
  if (!d) throw new HttpError(401, 'unauthorized');
  if (d.revoked_reason !== null) throw new HttpError(403, 'revoked', { reason: d.revoked_reason, on: d.revoked_on });
  if (d.pending) throw new HttpError(403, 'pending');
}

/**
 * Revogações sem código de hoje (consulta exata de 4.1). Com 2 ou mais: 429 `revoke_limit`.
 * Pendentes (`pairing-rejected`), "Não fui eu", expiração, rotação e código de recuperação não entram.
 * Chamar com o condomínio já sob `lockCondo`, em statement posterior ao lock.
 */
export async function assertRevokeLimit(tx: Queryable, condoId: string): Promise<void> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM security_events
      WHERE condo_id = $1 AND type = 'device-revoked' AND NOT via_recovery AND occurred_on = current_date`,
    [condoId],
  );
  if ((rows[0]?.n ?? 0) >= REVOKE_LIMIT_PER_DAY) throw tooMany('revoke_limit', await secondsToMidnight(tx));
}

/**
 * Adições de hoje (consulta exata de 4.1): `device-added` sem código de recuperação de hoje
 * + `pairing-rejected` de hoje (claim + "Não fui eu" em ciclo não devolve o saldo) + aparelhos pendentes.
 * Com 5 ou mais: 429 `add_limit`.
 * No claim usa as três parcelas; no confirm (`includePending: false`) só as duas primeiras, que precisam ficar abaixo de 5.
 */
export async function assertAddLimit(tx: Queryable, condoId: string, opts: { includePending?: boolean } = {}): Promise<void> {
  const includePending = opts.includePending ?? true;
  const { rows } = await tx.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM security_events
               WHERE condo_id = $1 AND type IN ('device-added', 'pairing-rejected') AND NOT via_recovery AND occurred_on = current_date)
          + (CASE WHEN $2::boolean THEN (SELECT count(*) FROM devices WHERE condo_id = $1 AND pending AND revoked_on IS NULL) ELSE 0 END))::int AS n`,
    [condoId, includePending],
  );
  if ((rows[0]?.n ?? 0) >= ADD_LIMIT_PER_DAY) throw tooMany('add_limit', await secondsToMidnight(tx));
}
