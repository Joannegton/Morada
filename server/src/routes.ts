import { randomUUID } from 'node:crypto';
import { HttpError, readJson, send, tooMany, type Ctx, type Route } from './app.ts';
import { authenticate, reply, withJseq, type AuthDevice, type AuthedFn } from './auth.ts';
import { revokeDevice } from './devices.ts';
import { journaled, type Journal } from './journal.ts';
import { assertActorActive, assertRevokeLimit, lockCondo } from './limits.ts';
import { pairingRoutes } from './pairing.ts';
import { recoveryRoutes } from './recovery.ts';
import { rotationRoutes } from './rotation.ts';
import { syncRoutes } from './sync.ts';
import { consumeCliCode } from './codes.ts';
import { decodeB64, hashCliCode, isDupe, isUuid, safeEqual, toBuffer } from './util.ts';

export const CONDOS_PER_HOUR_PER_IP = 5;
export const SECURITY_EVENTS_PAGE = 200;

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
  /** Só para testes: limites de 1 h por IP (padrões 10, 5 e 5). */
  claimsPerHour?: number;
  recoveryPerHour?: number;
  reenrollPerHour?: number;
}

export function buildRoutes({ journal, condosPerHour = CONDOS_PER_HOUR_PER_IP, devicePerMinute, quotaRecords, claimsPerHour, recoveryPerHour, reenrollPerHour }: RouteDeps): Record<string, Route> {
  const authed: AuthedFn =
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
        const wait = ctx.limiter.hitLong('condos', ctx.ipLong, condosPerHour, 3_600_000);
        if (wait > 0) throw tooMany('rate_limited', wait);
        const body = await readJson(ctx);
        const keyId = decodeB64(body.keyId, { exact: 16 });
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        if (typeof body.enrollCode !== 'string' || body.enrollCode.length > 64 || !keyId || !tokenHash) {
          throw new HttpError(400, 'bad_request');
        }
        const enrollCode = body.enrollCode;
        // Token já em uso: 400 sem passar pela violação de unicidade (que o INSERT ainda cobre numa corrida).
        // Exceção (repetição idempotente): o cadastro deu certo mas a resposta se perdeu. O mesmo `tokenHash` com o mesmo
        // `keyId`, de um aparelho que é o criador do condomínio, e com um código `enroll` já consumido por esse mesmo condomínio (`used_by_condo`), recebe de volta a
        // mesma resposta. Nada novo é criado nem consumido, e a resposta só traz ids (o token continua só com o aparelho).
        const dupe = await ctx.db.query<{ device_id: string; condo_id: string; epoch: string; key_id: Uint8Array; creator: string | null; revoked_on: string | null }>(
          `SELECT d.id AS device_id, d.condo_id, c.epoch, c.key_id, c.recovery_reset_device AS creator, d.revoked_on::text AS revoked_on
             FROM devices d JOIN sync_condos c ON c.id = d.condo_id WHERE d.token_hash = $1`,
          [tokenHash],
        );
        const prior = dupe.rows[0];
        if (prior) {
          const consumed = await ctx.db.query("SELECT 1 FROM cli_codes WHERE code_hash = $1 AND purpose = 'enroll' AND used AND used_by_condo = $2", [hashCliCode(enrollCode), prior.condo_id]);
          if (prior.creator === prior.device_id && prior.revoked_on === null && safeEqual(toBuffer(prior.key_id), keyId) && consumed.rows.length > 0) {
            send(ctx.res, 201, { condoId: prior.condo_id, deviceId: prior.device_id, epoch: prior.epoch });
            return;
          }
          throw new HttpError(400, 'bad_request');
        }
        const condoId = randomUUID();
        const deviceId = randomUUID();
        try {
          const epoch = await ctx.db.transaction(async (tx) => {
            // Consumo atômico: dois cadastros com o mesmo código, só um passa.
            if (!(await consumeCliCode(tx, enrollCode, 'enroll', null))) throw new HttpError(404, 'not_found');
            const c = await tx.query<{ epoch: string }>(
              `INSERT INTO sync_condos (id, key_id, recovery_reset_device) VALUES ($1, $2, $3) RETURNING epoch`,
              [condoId, keyId, deviceId],
            );
            await tx.query(`INSERT INTO devices (id, condo_id, token_hash) VALUES ($1, $2, $3)`, [deviceId, condoId, tokenHash]);
            await tx.query(
              `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device) VALUES ($1, 'device-added', false, $2, $2)`,
              [condoId, deviceId],
            );
            await tx.query('UPDATE cli_codes SET used_by_condo = $2 WHERE code_hash = $1', [hashCliCode(enrollCode), condoId]);
            return c.rows[0]!.epoch;
          });
          send(ctx.res, 201, { condoId, deviceId, epoch });
        } catch (err) {
          // tokenHash já usado por outro aparelho: o código não é consumido (rollback).
          if (isDupe(err)) throw new HttpError(400, 'bad_request');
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
        // O servidor é quem sabe se há código (hash e blob); o app não deduz isso dos eventos.
        const rec = await ctx.db.query<{ has: boolean }>('SELECT (recovery_auth_hash IS NOT NULL AND recovery_blob IS NOT NULL) AS has FROM sync_condos WHERE id = $1', [auth.condoId]);
        reply(ctx, journal, auth, 200, { devices, hasRecovery: rec.rows[0]?.has === true });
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
          // O rótulo só vem de B depois de abrir o resultado: conta como sinal de vida (`synced`) para a limpeza de pareamentos.
          await tx.query('UPDATE devices SET label_blob = $2, synced = true WHERE id = $1', [auth.deviceId, label]);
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

  // Eventos de segurança (4.9), dos mais novos para os mais antigos, até SECURITY_EVENTS_PAGE por resposta; o cliente pagina
  // com `before` = menor id recebido. Só os dos últimos 365 dias (a mesma retenção da auditoria cifrada).
  routes['/v1/security-events'] = {
    name: '/v1/security-events',
    handlers: {
      GET: authed(async (ctx, auth) => {
        const before = new URL(ctx.req.url ?? '', 'http://x').searchParams.getAll('before');
        if (before.length > 1 || (before[0] !== undefined && !/^\d{1,15}$/.test(before[0]))) throw new HttpError(400, 'bad_request');
        const { rows } = await ctx.db.query<{ id: string; type: string; via_recovery: boolean; actor_device: string | null; target_device: string | null; occurred: string }>(
          `SELECT id::text AS id, type, via_recovery, actor_device, target_device, occurred_on::text AS occurred
             FROM security_events
            WHERE condo_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint) AND occurred_on > current_date - 365
            ORDER BY id DESC LIMIT ${SECURITY_EVENTS_PAGE}`,
          [auth.condoId, before[0] ?? null],
        );
        const events = rows.map((e) => ({ id: Number(e.id), type: e.type, viaRecovery: e.via_recovery, actorDevice: e.actor_device, targetDevice: e.target_device, on: e.occurred }));
        reply(ctx, journal, auth, 200, { events });
      }),
    },
  };

  Object.assign(routes, pairingRoutes(authed, journal, claimsPerHour ? { claimsPerHour } : {}));
  Object.assign(routes, recoveryRoutes(authed, journal, recoveryPerHour ? { perHour: recoveryPerHour } : {}));
  Object.assign(routes, rotationRoutes(authed, journal, reenrollPerHour ? { reenrollPerHour } : {}));
  Object.assign(routes, syncRoutes(authed, journal, quotaRecords ? { quotaRecords } : {}));

  return routes;
}
