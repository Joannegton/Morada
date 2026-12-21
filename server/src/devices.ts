import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from './db.ts';
import { assertAddLimit, lockCondo } from './limits.ts';
import type { JournalEvent } from './journal.ts';
import { toBuffer } from './util.ts';

export type RevokeReason = 'revoked' | 'key-rotated' | 'left' | 'pairing-rejected' | 'pairing-expired' | 'restore';

/** Evento de segurança no banco de cada motivo (`null`: o motivo não gera linha em security_events). */
const EVENT_BY_REASON: Record<RevokeReason, { type: string; viaRecovery: boolean } | null> = {
  revoked: { type: 'device-revoked', viaRecovery: false },
  left: { type: 'device-left', viaRecovery: false },
  'pairing-rejected': { type: 'pairing-rejected', viaRecovery: false },
  'pairing-expired': { type: 'pairing-expired', viaRecovery: false },
  // Rotação: device-revoked com via_recovery=true, para não entrar no limite de revogações (R6).
  'key-rotated': { type: 'device-revoked', viaRecovery: true },
  // A restauração grava `restore-applied` no condomínio; não há um evento por aparelho.
  restore: null,
};

export interface RevokeTarget {
  id: string;
  token_hash: Uint8Array;
}

/**
 * Revoga um aparelho (idempotente) e emite `token-revoked` para o diário, qualquer que seja o motivo (R9).
 * O chamador roda isto dentro de `journaled(...)`, que grava o `intent` antes do COMMIT.
 * Devolve false se o aparelho já estava revogado.
 */
export async function revokeDevice(
  tx: Queryable,
  emit: (event: JournalEvent) => void,
  p: { condoId: string; actor: string | null; target: RevokeTarget; reason: RevokeReason; viaRecovery?: boolean },
): Promise<boolean> {
  const { rows } = await tx.query<{ revoked_on: string }>(
    `UPDATE devices SET revoked_on = current_date, revoked_reason = $2
      WHERE id = $1 AND revoked_on IS NULL RETURNING revoked_on::text AS revoked_on`,
    [p.target.id, p.reason],
  );
  const on = rows[0]?.revoked_on;
  if (!on) return false;
  const ev = EVENT_BY_REASON[p.reason];
  if (ev) {
    await tx.query(
      `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device) VALUES ($1, $2, $3, $4, $5)`,
      [p.condoId, ev.type, p.viaRecovery ?? ev.viaRecovery, p.actor, p.target.id],
    );
  }
  emit({ t: 'token-revoked', condo: p.condoId, hash: toBuffer(p.target.token_hash).toString('hex'), reason: p.reason, on });
  return true;
}

/**
 * Cria um aparelho pendente respeitando o limite de adição (`added_today + pending_now`), sob FOR UPDATE.
 * É o miolo do claim de pareamento; as rotas de pareamento (claim com `auth`, confirm, reject, result)
 * são do ID-034 e devem chamar esta função dentro da mesma transação do UPDATE do pairing.
 */
export async function addPendingDevice(db: Db, p: { condoId: string; tokenHash: Uint8Array }): Promise<string> {
  const deviceId = randomUUID();
  await db.transaction(async (tx) => {
    await lockCondo(tx, p.condoId);
    await assertAddLimit(tx, p.condoId);
    await tx.query(`INSERT INTO devices (id, condo_id, token_hash, pending) VALUES ($1, $2, $3, true)`, [deviceId, p.condoId, p.tokenHash]);
  });
  return deviceId;
}
