import { randomUUID } from 'node:crypto';
import { HttpError, readBody, send, tooMany, type Ctx, type Route } from './app.ts';
import { authenticate, reply, withJseq, type AuthDevice } from './auth.ts';
import { revokeDevice } from './devices.ts';
import { journaled, type Journal } from './journal.ts';
import { assertActorActive, assertRevokeLimit, lockCondo } from './limits.ts';
import { syncRoutes } from './sync.ts';
import { decodeB64, hashCliCode, isUuid, toBuffer } from './util.ts';

export const CONDOS_PER_HOUR_PER_IP = 5;

async function readJson(ctx: Ctx): Promise<Record<string, unknown>> {
  const buf = await readBody(ctx.req, 64 * 1024);
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'bad_request');
  return parsed as Record<string, unknown>;
}

interface Target {
  id: string;
  token_hash: Uint8Array;
  pending: boolean;
  revoked_on: string | null;
}

export interface RouteDeps {
  journal: Journal;
  condosPerHour?: number;
  devicePerMinute?: number;
  /** Só para testes: cota de registros por condomínio (padrão 300 mil). */
  quotaRecords?: number;
}

export function buildRoutes({ journal, condosPerHour = CONDOS_PER_HOUR_PER_IP, devicePerMinute, quotaRecords }: RouteDeps): Record<string, Route> {
  const authed =
    (fn: (ctx: Ctx, auth: AuthDevice) => Promise<void>, opts: { allowPending?: boolean } = {}) =>
    async (ctx: Ctx): Promise<void> => {
      const auth = await authenticate(ctx, journal, { ...opts, ...(devicePerMinute ? { devicePerMinute } : {}) });
      try {
        await fn(ctx, auth);
      } catch (err) {
        // Erros de resposta autenticada (400, 403, 404, 409, 429...) também levam o jseq.
        throw err instanceof HttpError ? withJseq(journal, err) : err;
      }
    };

  const routes: Record<string, Route> = {};

  routes['/v1/condos'] = {
    name: '/v1/condos',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        const wait = ctx.limiter.hitLong(`condos:${ctx.ipLong}`, condosPerHour, 3_600_000);
        if (wait > 0) throw tooMany('rate_limited', wait);
        const body = await readJson(ctx);
        const keyId = decodeB64(body.keyId, { exact: 16 });
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        if (typeof body.enrollCode !== 'string' || body.enrollCode.length > 64 || !keyId || !tokenHash) {
          throw new HttpError(400, 'bad_request');
        }
        // Token já em uso: 400 sem passar pela violação de unicidade (que o INSERT ainda cobre numa corrida).
        const dupe = await ctx.db.query('SELECT 1 FROM devices WHERE token_hash = $1', [tokenHash]);
        if (dupe.rows.length > 0) throw new HttpError(400, 'bad_request');
        const codeHash = hashCliCode(body.enrollCode);
        const condoId = randomUUID();
        const deviceId = randomUUID();
        try {
          const epoch = await ctx.db.transaction(async (tx) => {
            // Consumo atômico: dois cadastros com o mesmo código, só um passa.
            const used = await tx.query(
              `UPDATE cli_codes SET used = true
                WHERE code_hash = $1 AND purpose = 'enroll' AND NOT used AND expires_at > now() RETURNING 1`,
              [codeHash],
            );
            if (used.rows.length === 0) throw new HttpError(404, 'not_found');
            const c = await tx.query<{ epoch: string }>(
              `INSERT INTO condos (id, key_id, recovery_reset_device) VALUES ($1, $2, $3) RETURNING epoch`,
              [condoId, keyId, deviceId],
            );
            await tx.query(`INSERT INTO devices (id, condo_id, token_hash) VALUES ($1, $2, $3)`, [deviceId, condoId, tokenHash]);
            await tx.query(
              `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device) VALUES ($1, 'device-added', false, $2, $2)`,
              [condoId, deviceId],
            );
            return c.rows[0]!.epoch;
          });
          send(ctx.res, 201, { condoId, deviceId, epoch });
        } catch (err) {
          // tokenHash já usado por outro aparelho: o código não é consumido (rollback).
          if ((err as { code?: string }).code === '23505') throw new HttpError(400, 'bad_request');
          throw err;
        }
      },
    },
  };

  routes['/v1/devices'] = {
    name: '/v1/devices',
    handlers: {
      GET: authed(async (ctx, auth) => {
        const { rows } = await ctx.db.query<{
          id: string;
          label_blob: Uint8Array | null;
          pending: boolean;
          created_on: string;
          last_seen_on: string;
          revoked_on: string | null;
          revoked_reason: string | null;
        }>(
          `SELECT id, label_blob, pending, created_on::text AS created_on, last_seen_on::text AS last_seen_on,
                  revoked_on::text AS revoked_on, revoked_reason
             FROM devices WHERE condo_id = $1
            ORDER BY (revoked_on IS NOT NULL), created_on DESC, id LIMIT 200`,
          [auth.condoId],
        );
        const devices = rows.map((d) => ({
          id: d.id,
          label: d.label_blob ? toBuffer(d.label_blob).toString('base64') : null,
          pending: d.pending,
          createdOn: d.created_on,
          lastSeenOn: d.last_seen_on,
          ...(d.revoked_on ? { revokedOn: d.revoked_on, revokedReason: d.revoked_reason } : {}),
          self: d.id === auth.deviceId,
        }));
        reply(ctx, journal, auth, 200, { devices });
      }),
    },
  };

  routes['/v1/devices/me'] = {
    name: '/v1/devices/me',
    acceptsBody: true,
    handlers: {
      PUT: authed(async (ctx, auth) => {
        const body = await readJson(ctx);
        const label = decodeB64(body.label, { min: 1, max: 512 });
        if (!label) throw new HttpError(400, 'bad_request');
        await ctx.db.transaction(async (tx) => {
          await lockCondo(tx, auth.condoId);
          await assertActorActive(tx, auth.deviceId);
          await tx.query('UPDATE devices SET label_blob = $2 WHERE id = $1', [auth.deviceId, label]);
        });
        reply(ctx, journal, auth, 204);
      }),
      // Sair da sincronização: motivo `left`, evento `device-left`.
      DELETE: authed(async (ctx, auth) => {
        await journaled(journal, ctx.db, async (tx, emit) => {
          await lockCondo(tx, auth.condoId);
          await assertActorActive(tx, auth.deviceId);
          const { rows } = await tx.query<Target>('SELECT id, token_hash, pending, revoked_on::text AS revoked_on FROM devices WHERE id = $1', [auth.deviceId]);
          const me = rows[0];
          if (me) await revokeDevice(tx, emit, { condoId: auth.condoId, actor: auth.deviceId, target: me, reason: 'left' });
        });
        reply(ctx, journal, auth, 204);
      }),
    },
  };

  routes['/v1/devices/:id'] = {
    name: '/v1/devices/:id',
    handlers: {
      DELETE: authed(async (ctx, auth) => {
        const id = ctx.params.id;
        if (!isUuid(id)) throw new HttpError(404, 'not_found');
        if (id === auth.deviceId) throw new HttpError(409, 'cannot_revoke_self');
        await journaled(journal, ctx.db, async (tx, emit) => {
          // Serializa por condomínio: as contagens abaixo precisam enxergar as revogações já confirmadas.
          await lockCondo(tx, auth.condoId);
          await assertActorActive(tx, auth.deviceId);
          const { rows } = await tx.query<Target>(
            'SELECT id, token_hash, pending, revoked_on::text AS revoked_on FROM devices WHERE id = $1 AND condo_id = $2',
            [id, auth.condoId],
          );
          const target = rows[0];
          if (!target) throw new HttpError(404, 'not_found');
          if (target.revoked_on) return; // já revogado: idempotente

          if (target.pending) {
            // Pendente: "Não fui eu" / remoção antes do confirm. Grava pairing-rejected e não conta no limite.
            await revokeDevice(tx, emit, { condoId: auth.condoId, actor: auth.deviceId, target, reason: 'pairing-rejected' });
            return;
          }
          await assertRevokeLimit(tx, auth.condoId);
          await revokeDevice(tx, emit, { condoId: auth.condoId, actor: auth.deviceId, target, reason: 'revoked' });
        });
        reply(ctx, journal, auth, 204);
      }),
    },
  };

  // Mínimo para o aceite "token pendente só funciona em /result". O pareamento completo (criar, claim,
  // confirm, reject e a entrega única do blob) é o ID-034; aqui só existe a porta de entrada do token pendente.
  routes['/v1/pairings/:id/result'] = {
    name: '/v1/pairings/:id/result',
    handlers: {
      GET: authed(
        async (ctx, auth) => {
          const id = ctx.params.id;
          if (!isUuid(id)) throw new HttpError(404, 'not_found');
          const { rows } = await ctx.db.query<{ confirmed: boolean }>(
            'SELECT confirmed FROM pairings WHERE id = $1 AND claimed_device = $2',
            [id, auth.deviceId],
          );
          // TODO(ID-034): confirmado => entregar {blob, condoId, epoch, keyId} uma única vez.
          if (!rows[0] || rows[0].confirmed) throw new HttpError(404, 'not_found');
          reply(ctx, journal, auth, 202, { status: 'waiting' });
        },
        { allowPending: true },
      ),
    },
  };

  Object.assign(routes, syncRoutes(authed, journal, quotaRecords ? { quotaRecords } : {}));

  return routes;
}
