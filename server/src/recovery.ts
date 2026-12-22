import { HttpError, readJson, send, tooMany, type Ctx, type Route } from './app.ts';
import { reply, type AuthedFn } from './auth.ts';
import { invalidateRotationCodes, retireRecovery } from './condo.ts';
import { createDevice, mapDupe, revokeDevice } from './devices.ts';
import { journaled, type Journal } from './journal.ts';
import { assertActorActive, lockCondo } from './limits.ts';
import { decodeB64, isUuid, safeEqual, sha256, toBuffer } from './util.ts';

export const RECOVERY_PER_HOUR = 5;

/** Limite de 1 h, agregado em /48, compartilhado entre o claim e a revogação por código. */
function limitByIp(ctx: Ctx, perHour: number): void {
  const wait = ctx.limiter.hitLong('recovery', ctx.ipLong, perHour, 3_600_000);
  if (wait > 0) throw tooMany('rate_limited', wait);
}

const recoveryRequired = (): HttpError => new HttpError(403, 'recovery_auth_required');

export function recoveryRoutes(authed: AuthedFn, journal: Journal, opts: { perHour?: number } = {}): Record<string, Route> {
  const perHour = opts.perHour ?? RECOVERY_PER_HOUR;
  const routes: Record<string, Route> = {};

  // Regra única (3.6): com `currentAuth` troca o código; sem ele só grava se não há código e o ator é `recovery_reset_device`.
  routes['/v1/condo/recovery'] = {
    name: '/v1/condo/recovery',
    acceptsBody: true,
    handlers: {
      PUT: authed(async (ctx, auth) => {
        const body = await readJson(ctx);
        const authHash = decodeB64(body.authHash, { exact: 32 });
        const blob = decodeB64(body.blob, { min: 1, max: 512 });
        const currentAuth = body.currentAuth === undefined ? undefined : decodeB64(body.currentAuth, { exact: 32 });
        if (!authHash || !blob || currentAuth === null) throw new HttpError(400, 'bad_request');
        try {
          await journaled(journal, ctx.db, async (tx, emit) => {
            await lockCondo(tx, auth.condoId);
            await assertActorActive(tx, auth.deviceId);
            const { rows } = await tx.query<{ recovery_auth_hash: Uint8Array | null; recovery_reset_device: string | null }>(
              'SELECT recovery_auth_hash, recovery_reset_device FROM condos WHERE id = $1',
              [auth.condoId],
            );
            const c = rows[0];
            if (!c) throw new HttpError(401, 'unauthorized');
            const old = c.recovery_auth_hash ? toBuffer(c.recovery_auth_hash) : null;
            if (currentAuth) {
              if (!old || !safeEqual(sha256(currentAuth), old)) throw recoveryRequired();
            } else if (old || c.recovery_reset_device !== auth.deviceId) {
              throw recoveryRequired();
            }
            // Mesmo hash: `recovery-set` seguido de `recovery-retired` do mesmo hash apagaria o código na reaplicação.
            if (old && safeEqual(old, authHash)) throw new HttpError(400, 'bad_request');
            await tx.query('UPDATE condos SET recovery_auth_hash = $2, recovery_blob = $3, recovery_reset_device = NULL WHERE id = $1', [auth.condoId, authHash, blob]);
            await invalidateRotationCodes(tx, auth.condoId); // código `rotation` pendente da CLI deixa de valer
            await tx.query(
              `INSERT INTO security_events (condo_id, type, via_recovery, actor_device) VALUES ($1, $2, false, $3)`,
              [auth.condoId, old ? 'recovery-changed' : 'recovery-created', auth.deviceId],
            );
            emit({ t: 'recovery-set', condo: auth.condoId, hash: authHash.toString('hex'), blob: blob.toString('base64') });
            if (old) emit({ t: 'recovery-retired', condo: auth.condoId, hash: old.toString('hex') });
          });
        } catch (err) {
          throw mapDupe(err); // hash já usado por outro condomínio: 400
        }
        reply(ctx, journal, auth, 204);
      }),
    },
  };

  // Uso do código (sem token): fora do limite diário de adição; só rate limit por IP. O código é consumido.
  routes['/v1/recovery/claim'] = {
    name: '/v1/recovery/claim',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        limitByIp(ctx, perHour);
        const body = await readJson(ctx);
        const auth = decodeB64(body.auth, { exact: 32 });
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        if (!auth || !tokenHash) throw new HttpError(400, 'bad_request');
        const hash = sha256(auth);
        try {
          const out = await journaled(journal, ctx.db, async (tx, emit) => {
            const first = await tx.query<{ id: string }>('SELECT id FROM condos WHERE recovery_auth_hash = $1', [hash]);
            const condoId = first.rows[0]?.id;
            if (!condoId) throw new HttpError(404, 'not_found');
            await lockCondo(tx, condoId);
            // Relê sob o lock: dois claims com o mesmo código, só o primeiro enxerga o hash.
            const cur = await tx.query<{ epoch: string; key_id: Uint8Array; recovery_blob: Uint8Array | null }>(
              'SELECT epoch, key_id, recovery_blob FROM condos WHERE id = $1 AND recovery_auth_hash = $2',
              [condoId, hash],
            );
            const c = cur.rows[0];
            if (!c || !c.recovery_blob) throw new HttpError(404, 'not_found');
            const deviceId = await createDevice(tx, { condoId, tokenHash });
            await retireRecovery(tx, condoId, deviceId);
            await tx.query(
              `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device)
               VALUES ($1, 'device-added', true, $2, $2), ($1, 'recovery-used', true, $2, $2)`,
              [condoId, deviceId],
            );
            emit({ t: 'recovery-retired', condo: condoId, hash: hash.toString('hex') });
            return { deviceId, condoId, epoch: c.epoch, keyId: toBuffer(c.key_id).toString('base64'), blob: toBuffer(c.recovery_blob).toString('base64') };
          });
          send(ctx.res, 200, out);
        } catch (err) {
          throw mapDupe(err);
        }
      },
    },
  };

  // Revogação por código (sem token e sem limite diário): `via_recovery = true`. O código não é consumido.
  routes['/v1/recovery/revoke'] = {
    name: '/v1/recovery/revoke',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        limitByIp(ctx, perHour);
        const body = await readJson(ctx);
        const auth = decodeB64(body.auth, { exact: 32 });
        const deviceId = body.deviceId;
        if (!auth || !isUuid(deviceId)) throw new HttpError(400, 'bad_request');
        const hash = sha256(auth);
        await journaled(journal, ctx.db, async (tx, emit) => {
          const first = await tx.query<{ id: string }>('SELECT id FROM condos WHERE recovery_auth_hash = $1', [hash]);
          const condoId = first.rows[0]?.id;
          if (!condoId) throw new HttpError(404, 'not_found');
          await lockCondo(tx, condoId);
          const still = await tx.query('SELECT 1 FROM condos WHERE id = $1 AND recovery_auth_hash = $2', [condoId, hash]);
          if (still.rows.length === 0) throw new HttpError(404, 'not_found');
          const d = await tx.query<{ id: string; token_hash: Uint8Array }>(
            'SELECT id, token_hash FROM devices WHERE id = $1 AND condo_id = $2 FOR UPDATE',
            [deviceId, condoId],
          );
          const target = d.rows[0];
          if (!target) throw new HttpError(404, 'not_found');
          await revokeDevice(tx, emit, { condoId, actor: null, target, reason: 'revoked', viaRecovery: true }); // já revogado: sem efeito
        });
        send(ctx.res, 204, null);
      },
    },
  };

  return routes;
}
