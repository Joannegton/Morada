import { HttpError, readJson, send, tooMany, type Route } from './app.ts';
import { reply, type AuthedFn } from './auth.ts';
import { consumeCliCode, isCliCodeValid } from './codes.ts';
import { invalidateRotationCodes, retireRecovery, wipeCondoData } from './condo.ts';
import { createDevice, mapDupe, revokeDevice } from './devices.ts';
import { journaled, type Journal } from './journal.ts';
import { assertActorActive, lockCondo } from './limits.ts';
import { assertKeyId, readKeyId } from './sync.ts';
import { decodeB64, isUuid, safeEqual, sha256, toBuffer } from './util.ts';

export const REENROLL_PER_HOUR = 5;

interface CondoRow {
  epoch: string;
  key_id: Uint8Array;
  rev: string;
  recovery_auth_hash: Uint8Array | null;
  last_rotation_id: string | null;
}

export function rotationRoutes(authed: AuthedFn, journal: Journal, opts: { reenrollPerHour?: number } = {}): Record<string, Route> {
  const reenrollPerHour = opts.reenrollPerHour ?? REENROLL_PER_HOUR;
  const routes: Record<string, Route> = {};

  // Fase 2 da rotação (3.9). Mesma ordem de locks do push: condomínio, depois o aparelho que age.
  routes['/v1/rotation'] = {
    name: '/v1/rotation',
    acceptsBody: true,
    handlers: {
      POST: authed(async (ctx, auth) => {
        const body = await readJson(ctx);
        const rotationId = body.rotationId;
        const newKeyId = decodeB64(body.newKeyId, { exact: 16 });
        const newHash = decodeB64(body.newRecoveryAuthHash, { exact: 32 });
        const newBlob = decodeB64(body.newRecoveryBlob, { min: 1, max: 512 });
        const proof = body.recoveryAuth;
        if (!isUuid(rotationId) || !newKeyId || !newHash || !newBlob || typeof proof !== 'string' || proof.length === 0 || proof.length > 64) {
          throw new HttpError(400, 'bad_request');
        }
        try {
          const out = await journaled(journal, ctx.db, async (tx, emit) => {
            await lockCondo(tx, auth.condoId);
            await assertActorActive(tx, auth.deviceId);
            const { rows } = await tx.query<CondoRow>(
              'SELECT epoch, key_id, rev::text AS rev, recovery_auth_hash, last_rotation_id FROM sync_condos WHERE id = $1',
              [auth.condoId],
            );
            const c = rows[0];
            if (!c) throw new HttpError(401, 'unauthorized');
            // Idempotência: o aparelho ainda manda a chave antiga, então o X-Key-Id não é conferido.
            // A repetição tem de trazer o mesmo `newKeyId` que foi adotado; outro valor com o mesmo id é conflito.
            if (c.last_rotation_id === rotationId) {
              if (!safeEqual(toBuffer(c.key_id), newKeyId)) throw new HttpError(409, 'rotation_conflict');
              return { epoch: c.epoch, head: Number(c.rev) };
            }

            assertKeyId(c, readKeyId(ctx)); // rotationId novo: X-Key-Id == key_id, senão 409 key_mismatch
            if (safeEqual(toBuffer(c.key_id), newKeyId)) throw new HttpError(409, 'rotation_conflict');

            const old = c.recovery_auth_hash ? toBuffer(c.recovery_auth_hash) : null;
            if (old) {
              const given = decodeB64(proof, { exact: 32 });
              if (!given || !safeEqual(sha256(given), old)) throw new HttpError(403, 'recovery_auth_required');
              if (safeEqual(old, newHash)) throw new HttpError(400, 'bad_request');
            } else if (!(await consumeCliCode(tx, proof, 'rotation', auth.condoId))) {
              throw new HttpError(403, 'recovery_auth_required'); // sem código cadastrado: só o código `rotation` da CLI
            }

            await wipeCondoData(tx, auth.condoId);
            const upd = await tx.query<{ epoch: string }>(
              `UPDATE sync_condos SET key_id = $2, epoch = gen_random_uuid(), last_rotation_id = $3,
                      recovery_auth_hash = $4, recovery_blob = $5, recovery_reset_device = NULL
                WHERE id = $1 RETURNING epoch`,
              [auth.condoId, newKeyId, rotationId, newHash, newBlob],
            );
            await invalidateRotationCodes(tx, auth.condoId);
            emit({ t: 'key-id', condo: auth.condoId, keyId: newKeyId.toString('hex'), rotationId });
            if (old) emit({ t: 'recovery-retired', condo: auth.condoId, hash: old.toString('hex') });
            emit({ t: 'recovery-set', condo: auth.condoId, hash: newHash.toString('hex'), blob: newBlob.toString('base64') });

            const others = await tx.query<{ id: string; token_hash: Uint8Array }>(
              'SELECT id, token_hash FROM devices WHERE condo_id = $1 AND revoked_on IS NULL AND id <> $2 ORDER BY id FOR UPDATE',
              [auth.condoId, auth.deviceId],
            );
            // `key-rotated` já grava device-revoked com via_recovery=true: não conta no limite de revogações.
            for (const target of others.rows) await revokeDevice(tx, emit, { condoId: auth.condoId, actor: auth.deviceId, target, reason: 'key-rotated' });
            await tx.query(`INSERT INTO security_events (condo_id, type, via_recovery, actor_device) VALUES ($1, 'key-rotated', false, $2)`, [auth.condoId, auth.deviceId]);
            await tx.query(`INSERT INTO security_events (condo_id, type, via_recovery, actor_device) VALUES ($1, $2, false, $3)`, [
              auth.condoId,
              old ? 'recovery-changed' : 'recovery-created',
              auth.deviceId,
            ]);
            return { epoch: upd.rows[0]!.epoch, head: Number(c.rev) };
          });
          reply(ctx, journal, { ...auth, epoch: out.epoch, head: out.head }, 200, { epoch: out.epoch });
        } catch (err) {
          throw mapDupe(err); // newRecoveryAuthHash já usado por outro condomínio: 400
        }
      }),
    },
  };

  // 200 só para a rotação vigente; anterior à última (superada) ou nunca aplicada: 404 (R7).
  routes['/v1/rotation/:rotationId'] = {
    name: '/v1/rotation/:rotationId',
    handlers: {
      GET: authed(async (ctx, auth) => {
        const id = ctx.params.rotationId;
        if (!isUuid(id)) throw new HttpError(404, 'not_found');
        const { rows } = await ctx.db.query<{ epoch: string; head: string }>(
          'SELECT epoch, rev::text AS head FROM sync_condos WHERE id = $1 AND last_rotation_id = $2',
          [auth.condoId, id],
        );
        const c = rows[0];
        if (!c) throw new HttpError(404, 'not_found');
        reply(ctx, journal, { ...auth, epoch: c.epoch, head: Number(c.head) }, 200, { epoch: c.epoch });
      }),
    },
  };

  // Recadastro depois de restauração (4.2, R4): a autorização é o código `reenroll` da CLI.
  routes['/v1/condos/:id/reenroll'] = {
    name: '/v1/condos/:id/reenroll',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        const wait = ctx.limiter.hitLong('reenroll', ctx.ipLong, reenrollPerHour, 3_600_000);
        if (wait > 0) throw tooMany('rate_limited', wait);
        const body = await readJson(ctx);
        const keyId = decodeB64(body.keyId, { exact: 16 });
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        const code = body.code;
        if (typeof code !== 'string' || code.length === 0 || code.length > 64 || !keyId || !tokenHash) throw new HttpError(400, 'bad_request');
        const condoId = ctx.params.id;
        if (!isUuid(condoId)) throw new HttpError(404, 'not_found');
        try {
          const out = await journaled(journal, ctx.db, async (tx, emit) => {
            await lockCondo(tx, condoId);
            const { rows } = await tx.query<Pick<CondoRow, 'epoch' | 'key_id' | 'recovery_auth_hash'>>(
              'SELECT epoch, key_id, recovery_auth_hash FROM sync_condos WHERE id = $1',
              [condoId],
            );
            const c = rows[0];
            if (!c) throw new HttpError(404, 'not_found');
            // Só quem tem um código válido vê o estado do condomínio (404 antes de qualquer 409), e o 409 não toca em
            // `cli_codes`: o operador reaproveita o código depois de revogar os aparelhos.
            if (!(await isCliCodeValid(tx, code, 'reenroll', condoId))) throw new HttpError(404, 'not_found');
            const active = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM devices WHERE condo_id = $1 AND revoked_on IS NULL', [condoId]);
            if ((active.rows[0]?.n ?? 0) > 0) throw new HttpError(409, 'devices_active'); // conta os pendentes também
            // Consumo atômico (a validade foi conferida sob o lock do condomínio).
            if (!(await consumeCliCode(tx, code, 'reenroll', condoId))) throw new HttpError(404, 'not_found');

            const deviceId = await createDevice(tx, { condoId, tokenHash });
            let newEpoch = c.epoch;
            if (!safeEqual(toBuffer(c.key_id), keyId)) {
              await wipeCondoData(tx, condoId);
              const upd = await tx.query<{ epoch: string }>('UPDATE sync_condos SET key_id = $2, epoch = gen_random_uuid(), last_rotation_id = NULL WHERE id = $1 RETURNING epoch', [condoId, keyId]);
              newEpoch = upd.rows[0]!.epoch;
              emit({ t: 'key-id', condo: condoId, keyId: keyId.toString('hex') });
            } else {
              await tx.query('DELETE FROM pairings WHERE condo_id = $1', [condoId]);
            }
            // O código de recuperação vigente (de antes da restauração) é aposentado: o novo aparelho cadastra outro,
            // sem `currentAuth`, por ser o `recovery_reset_device`.
            if (c.recovery_auth_hash) emit({ t: 'recovery-retired', condo: condoId, hash: toBuffer(c.recovery_auth_hash).toString('hex') });
            await retireRecovery(tx, condoId, deviceId);
            await tx.query(
              `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device) VALUES ($1, 'condo-reenrolled', false, $2, $2)`,
              [condoId, deviceId],
            );
            return { deviceId, epoch: newEpoch };
          });
          send(ctx.res, 201, out);
        } catch (err) {
          throw mapDupe(err);
        }
      },
    },
  };

  return routes;
}
