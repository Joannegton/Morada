import { randomUUID } from 'node:crypto';
import { HttpError } from './app.ts';
import type { Db, Queryable } from './db.ts';
import { assertAddLimit, lockCondo } from './limits.ts';
import type { JournalEvent } from './journal.ts';
import { isDupe, toBuffer } from './util.ts';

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

  // Pareamentos criados por quem saiu somem; quem os reivindicou e ainda não recebeu o resultado é revogado junto
  // (senão ficaria pendente para sempre, contando no limite de adição).
  const orphans = await tx.query<RevokeTarget>(
    `SELECT d.id, d.token_hash FROM pairings p JOIN devices d ON d.id = p.claimed_device
      WHERE p.created_by = $1 AND p.delivered_at IS NULL AND d.revoked_on IS NULL AND d.id <> $1 FOR UPDATE OF d`,
    [p.target.id],
  );
  await tx.query('DELETE FROM pairings WHERE created_by = $1', [p.target.id]);
  for (const o of orphans.rows) await revokeDevice(tx, emit, { condoId: p.condoId, actor: p.actor, target: o, reason: 'pairing-expired' });
  return true;
}

/**
 * Cria um aparelho (ativo ou pendente) com o token dado. Token já em uso por outro aparelho: 400 `bad_request`
 * (a transação do chamador desfaz o que consumiu; a violação de unicidade de uma corrida vira o mesmo 400 em `mapDupe`).
 */
export async function createDevice(tx: Queryable, p: { condoId: string; tokenHash: Uint8Array; pending?: boolean }): Promise<string> {
  const dupe = await tx.query('SELECT 1 FROM devices WHERE token_hash = $1', [p.tokenHash]);
  if (dupe.rows.length > 0) throw new HttpError(400, 'bad_request');
  const id = randomUUID();
  await tx.query('INSERT INTO devices (id, condo_id, token_hash, pending) VALUES ($1, $2, $3, $4)', [id, p.condoId, p.tokenHash, p.pending ?? false]);
  return id;
}

/** Corrida no UNIQUE de `token_hash` (23505) também é 400. Use em volta da transação que chama `createDevice`. */
export function mapDupe(err: unknown): unknown {
  return isDupe(err) ? new HttpError(400, 'bad_request') : err;
}

/**
 * Dentro da transação do claim, com o condomínio já sob `lockCondo`: confere o limite de adição
 * (`added_today + rejected_today + pending_now`) e insere o aparelho pendente.
 */
export async function insertPendingDevice(tx: Queryable, p: { condoId: string; tokenHash: Uint8Array }): Promise<string> {
  await assertAddLimit(tx, p.condoId);
  return createDevice(tx, { ...p, pending: true });
}

/** Versão autônoma (própria transação), usada nos testes de limite. */
export async function addPendingDevice(db: Db, p: { condoId: string; tokenHash: Uint8Array }): Promise<string> {
  return db.transaction(async (tx) => {
    await lockCondo(tx, p.condoId);
    return insertPendingDevice(tx, p);
  });
}
