import { HttpError, readJson, send, tooMany, type Ctx, type Route } from './app.ts';
import { reply, type AuthedFn } from './auth.ts';
import type { Db } from './db.ts';
import { insertPendingDevice, mapDupe, revokeDevice } from './devices.ts';
import { journaled, type Journal } from './journal.ts';
import { assertActorActive, assertAddLimit, lockCondo } from './limits.ts';
import { decodeB64, isUuid, safeEqual, sha256, toBuffer } from './util.ts';

export const PAIRING_TTL_MINUTES = 5;
export const MAX_ACTIVE_PAIRINGS = 3;
export const PAIRING_FAILURES_MAX = 5;
export const PAIRING_CLAIMS_PER_HOUR = 10;
/**
 * Carências: o pareamento confirmado que B nunca retirou some (e o aparelho é revogado) 1 h depois de vencer. O já
 * entregue pode ser buscado de novo pelo mesmo aparelho por 10 min depois da primeira entrega, e então some: quem
 * vazar o QR (que contém S) só consegue abrir o blob enquanto ele existir.
 */
const GRACE = '1 hour';
const DELIVERY_GRACE = '10 minutes';

const due = (a = ''): string =>
  `((NOT ${a}confirmed AND ${a}expires_at < now())
    OR (${a}confirmed AND ${a}delivered_at IS NULL AND ${a}expires_at < now() - interval '${GRACE}')
    OR (${a}delivered_at < now() - interval '${DELIVERY_GRACE}'))`;

/** Apaga o blob (M embrulhado) do que venceu ou passou da carência. O resto da linha some na limpeza. */
const dropExpiredBlobs = (db: { query: Db['query'] }, id?: string): Promise<unknown> =>
  id === undefined
    ? db.query(`UPDATE pairings SET blob = NULL WHERE blob IS NOT NULL AND ${due()}`)
    : db.query(`UPDATE pairings SET blob = NULL WHERE id = $1 AND blob IS NOT NULL AND ${due()}`, [id]);

function pairingId(ctx: Ctx): string {
  const id = ctx.params.id;
  if (!isUuid(id)) throw new HttpError(404, 'not_found');
  return id;
}

export function pairingRoutes(authed: AuthedFn, journal: Journal, opts: { claimsPerHour?: number } = {}): Record<string, Route> {
  const claimsPerHour = opts.claimsPerHour ?? PAIRING_CLAIMS_PER_HOUR;
  const routes: Record<string, Route> = {};

  // A cria o pareamento (3.5, passo 1): no máximo 3 ativos por condomínio, vale 5 min.
  routes['/v1/pairings'] = {
    name: '/v1/pairings',
    acceptsBody: true,
    handlers: {
      POST: authed(async (ctx, auth) => {
        const body = await readJson(ctx);
        const id = body.pairingId;
        const authHash = decodeB64(body.authHash, { exact: 32 });
        const blob = decodeB64(body.blob, { min: 1, max: 512 });
        if (!isUuid(id) || !authHash || !blob) throw new HttpError(400, 'bad_request');
        try {
          const expiresAt = await ctx.db.transaction(async (tx) => {
            await lockCondo(tx, auth.condoId);
            await assertActorActive(tx, auth.deviceId);
            const n = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM pairings WHERE condo_id = $1 AND expires_at > now()', [auth.condoId]);
            if ((n.rows[0]?.n ?? 0) >= MAX_ACTIVE_PAIRINGS) throw tooMany('rate_limited', 60);
            const r = await tx.query<{ expires_at: Date | string }>(
              `INSERT INTO pairings (id, condo_id, created_by, auth_hash, blob, expires_at)
               VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6::int)) RETURNING expires_at`,
              [id, auth.condoId, auth.deviceId, authHash, blob, PAIRING_TTL_MINUTES],
            );
            return new Date(r.rows[0]!.expires_at).toISOString();
          });
          reply(ctx, journal, auth, 201, { expiresAt });
        } catch (err) {
          throw mapDupe(err); // pairingId ou authHash repetido
        }
      }),
    },
  };

  // Status para o criador: B reivindicou? (traz `deviceId` e `tokenHash` para o código de confirmação).
  routes['/v1/pairings/:id'] = {
    name: '/v1/pairings/:id',
    handlers: {
      GET: authed(async (ctx, auth) => {
        const id = pairingId(ctx);
        const { rows } = await ctx.db.query<{ confirmed: boolean; live: boolean; claimed_device: string | null; token_hash: Uint8Array | null }>(
          `SELECT p.confirmed, p.expires_at > now() AS live, p.claimed_device, d.token_hash
             FROM pairings p LEFT JOIN devices d ON d.id = p.claimed_device
            WHERE p.id = $1 AND p.condo_id = $2 AND p.created_by = $3`,
          [id, auth.condoId, auth.deviceId],
        );
        const p = rows[0];
        if (!p) throw new HttpError(404, 'not_found');
        let body: Record<string, unknown>;
        if (p.confirmed) body = { status: 'confirmed' };
        else if (!p.live) body = { status: 'expired' };
        else if (p.claimed_device && p.token_hash) body = { status: 'claimed', deviceId: p.claimed_device, tokenHash: toBuffer(p.token_hash).toString('base64') };
        else body = { status: 'waiting' };
        reply(ctx, journal, auth, 200, body);
      }),
    },
  };

  // Claim de B (sem token): claim e aparelho pendente na mesma transação, sob o FOR UPDATE do condomínio (M8, N15).
  routes['/v1/pairings/:id/claim'] = {
    name: '/v1/pairings/:id/claim',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        const wait = ctx.limiter.hitLong('pairing', ctx.ipLong, claimsPerHour, 3_600_000);
        if (wait > 0) throw tooMany('rate_limited', wait);
        const body = await readJson(ctx);
        const authHash = decodeB64(body.auth, { exact: 32 });
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        if (!authHash || !tokenHash) throw new HttpError(400, 'bad_request');
        const id = pairingId(ctx);
        const hash = sha256(authHash);
        try {
          const deviceId = await ctx.db.transaction(async (tx) => {
            const first = await tx.query<{ condo_id: string }>('SELECT condo_id FROM pairings WHERE id = $1', [id]);
            const condoId = first.rows[0]?.condo_id;
            if (!condoId) return null;
            await lockCondo(tx, condoId);
            const cur = await tx.query<{ auth_hash: Uint8Array; claimed_device: string | null; failures: number; live: boolean; creator_ok: boolean | null }>(
              `SELECT p.auth_hash, p.claimed_device, p.failures, p.expires_at > now() AS live,
                      (SELECT d.revoked_on IS NULL AND NOT d.pending FROM devices d WHERE d.id = p.created_by) AS creator_ok
                 FROM pairings p WHERE p.id = $1 FOR UPDATE`,
              [id],
            );
            const p = cur.rows[0];
            if (!p) return null;
            // Criador revogado (ou pendente): o pareamento não vale mais.
            const valid = p.live && p.creator_ok === true && p.claimed_device === null && p.failures < PAIRING_FAILURES_MAX && safeEqual(toBuffer(p.auth_hash), hash);
            if (!valid) {
              // Sem lançar: o aumento de `failures` precisa ser gravado.
              await tx.query('UPDATE pairings SET failures = failures + 1 WHERE id = $1', [id]);
              await dropExpiredBlobs(tx, id); // só a própria linha; o apagamento global é do job de limpeza
              return null;
            }
            const newId = await insertPendingDevice(tx, { condoId, tokenHash });
            const upd = await tx.query(
              `UPDATE pairings SET claimed_device = $2
                WHERE id = $1 AND claimed_device IS NULL AND expires_at > now() AND failures < $3 AND auth_hash = $4 RETURNING 1`,
              [id, newId, PAIRING_FAILURES_MAX, hash],
            );
            if (upd.rows.length === 0) throw new HttpError(404, 'not_found');
            return newId;
          });
          if (!deviceId) throw new HttpError(404, 'not_found');
          send(ctx.res, 200, { deviceId });
        } catch (err) {
          throw mapDupe(err);
        }
      },
    },
  };

  // Confirmação de A (R8): só ativa o aparelho que A conferiu (deviceId e tokenHash), e confere o limite de novo.
  routes['/v1/pairings/:id/confirm'] = {
    name: '/v1/pairings/:id/confirm',
    acceptsBody: true,
    handlers: {
      POST: authed(async (ctx, auth) => {
        const id = pairingId(ctx);
        const body = await readJson(ctx);
        const deviceId = body.deviceId;
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        // O código de 6 dígitos é conferido por A (o servidor não tem Kc) e não é guardado: não há coluna para ele.
        if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code) || !isUuid(deviceId) || !tokenHash) throw new HttpError(400, 'bad_request');
        await ctx.db.transaction(async (tx) => {
          await lockCondo(tx, auth.condoId);
          await assertActorActive(tx, auth.deviceId);
          const upd = await tx.query(
            `UPDATE pairings SET confirmed = true
              WHERE id = $1 AND condo_id = $2 AND created_by = $3 AND claimed_device = $4 AND NOT confirmed AND expires_at > now()
                AND EXISTS (SELECT 1 FROM devices d WHERE d.id = $4 AND d.condo_id = $2 AND d.token_hash = $5 AND d.pending AND d.revoked_on IS NULL)
              RETURNING 1`,
            [id, auth.condoId, auth.deviceId, deviceId, tokenHash],
          );
          if (upd.rows.length === 0) throw new HttpError(404, 'not_found');
          // 429 desfaz o UPDATE acima (rollback): o aparelho segue pendente.
          await assertAddLimit(tx, auth.condoId, { includePending: false });
          await tx.query('UPDATE devices SET pending = false WHERE id = $1', [deviceId]);
          await tx.query(
            `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device) VALUES ($1, 'device-added', false, $2, $3)`,
            [auth.condoId, auth.deviceId, deviceId],
          );
        });
        reply(ctx, journal, auth, 204);
      }),
    },
  };

  // "Não fui eu": revoga o pendente (pairing-rejected, fora do limite de revogações) e apaga o pareamento.
  routes['/v1/pairings/:id/reject'] = {
    name: '/v1/pairings/:id/reject',
    handlers: {
      POST: authed(async (ctx, auth) => {
        const id = pairingId(ctx);
        await journaled(journal, ctx.db, async (tx, emit) => {
          await lockCondo(tx, auth.condoId);
          await assertActorActive(tx, auth.deviceId);
          const cur = await tx.query<{ claimed_device: string | null; confirmed: boolean }>(
            'SELECT claimed_device, confirmed FROM pairings WHERE id = $1 AND condo_id = $2 AND created_by = $3 FOR UPDATE',
            [id, auth.condoId, auth.deviceId],
          );
          const p = cur.rows[0];
          // Já confirmado: o aparelho é ativo e sai por DELETE /v1/devices/:id (que conta no limite).
          if (!p || p.confirmed) throw new HttpError(404, 'not_found');
          if (p.claimed_device) {
            const d = await tx.query<{ id: string; token_hash: Uint8Array }>(
              'SELECT id, token_hash FROM devices WHERE id = $1 AND condo_id = $2 AND pending AND revoked_on IS NULL FOR UPDATE',
              [p.claimed_device, auth.condoId],
            );
            const target = d.rows[0];
            if (target) await revokeDevice(tx, emit, { condoId: auth.condoId, actor: auth.deviceId, target, reason: 'pairing-rejected' });
          }
          await tx.query('DELETE FROM pairings WHERE id = $1', [id]);
        });
        reply(ctx, journal, auth, 204);
      }),
    },
  };

  // B retira o resultado (3.5, passo 7): só o aparelho reivindicado (token pendente ou já ativo), depois do confirm.
  // A primeira entrega grava `delivered_at`; o mesmo aparelho pode buscar de novo por 1 h (o blob só abre com `Kp`, derivada
  // de S, que está no QR e o servidor não tem). Sem HEAD: nada de sondar o estado sem corpo.
  routes['/v1/pairings/:id/result'] = {
    name: '/v1/pairings/:id/result',
    handlers: {
      GET: authed(
        async (ctx, auth) => {
          if (ctx.req.method === 'HEAD') throw new HttpError(405, 'method_not_allowed', {}, { Allow: 'GET' });
          const id = pairingId(ctx);
          const done = await ctx.db.query<{ blob: Uint8Array; condo_id: string; epoch: string; key_id: Uint8Array; head: string }>(
            `UPDATE pairings p SET delivered_at = coalesce(p.delivered_at, now()) FROM sync_condos c
              WHERE p.id = $1 AND p.claimed_device = $2 AND p.confirmed AND c.id = p.condo_id
                AND p.blob IS NOT NULL
                AND (p.delivered_at IS NULL OR p.delivered_at > now() - interval '${DELIVERY_GRACE}')
              RETURNING p.blob, p.condo_id, c.epoch, c.key_id, c.rev::text AS head`,
            [id, auth.deviceId],
          );
          const r = done.rows[0];
          if (r) {
            reply(ctx, journal, { ...auth, epoch: r.epoch, head: Number(r.head) }, 200, {
              blob: toBuffer(r.blob).toString('base64'),
              condoId: r.condo_id,
              epoch: r.epoch,
              keyId: toBuffer(r.key_id).toString('base64'),
            });
            return;
          }
          await dropExpiredBlobs(ctx.db, id);
          const w = await ctx.db.query('SELECT 1 FROM pairings WHERE id = $1 AND claimed_device = $2 AND NOT confirmed AND expires_at > now()', [id, auth.deviceId]);
          if (w.rows.length === 0) throw new HttpError(404, 'not_found');
          reply(ctx, journal, auth, 202, { status: 'waiting' });
        },
        { allowPending: true },
      ),
    },
  };

  return routes;
}

const describe = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return `${err instanceof Error ? err.name : 'desconhecido'}${typeof code === 'string' ? ` ${code}` : ''}`;
};

/**
 * Limpeza (3.5, passo 9): pareamentos vencidos somem e o aparelho que os reivindicou, se nunca recebeu o resultado,
 * é revogado (`pairing-expired`, com `token-revoked` no diário). Por condomínio, sob `lockCondo`; a falha de um
 * condomínio é logada (só nome e código) e não impede os outros. Devolve quantos pareamentos foram apagados.
 */
export async function sweepPairings(db: Db, journal: Journal, log: (line: string) => void = () => {}): Promise<number> {
  await dropExpiredBlobs(db);
  // Aparelho entregue que nunca sincronizou, passada a carência: o resultado se perdeu ou B desistiu. Revoga também.
  const pending = await db.query<{ condo_id: string }>(`SELECT DISTINCT condo_id FROM pairings WHERE ${due()}`);
  let total = 0;
  for (const { condo_id } of pending.rows) {
    try {
      total += await journaled(journal, db, async (tx, emit) => {
        await lockCondo(tx, condo_id);
        const devs = await tx.query<{ id: string; token_hash: Uint8Array }>(
          `SELECT d.id, d.token_hash FROM devices d JOIN pairings p ON p.claimed_device = d.id
            WHERE p.condo_id = $1 AND ${due('p.')} AND (p.delivered_at IS NULL OR NOT d.synced) AND d.revoked_on IS NULL
            FOR UPDATE OF d`,
          [condo_id],
        );
        for (const target of devs.rows) await revokeDevice(tx, emit, { condoId: condo_id, actor: null, target, reason: 'pairing-expired' });
        const del = await tx.query(`DELETE FROM pairings WHERE condo_id = $1 AND ${due()} RETURNING 1`, [condo_id]);
        return del.rows.length;
      });
    } catch (err) {
      log(`limpeza de pareamentos falhou: ${describe(err)}`);
    }
  }
  return total;
}

export interface PairingJob {
  stop(): Promise<void>;
  runOnce(): Promise<void>;
}

/** Job de limpeza dos pareamentos vencidos. Sem sobreposição; o timer não segura o processo; erro só com nome e código. */
export function startPairingJob(db: Db, journal: Journal, log: (line: string) => void, everyMs = 5 * 60 * 1000): PairingJob {
  let running: Promise<void> | null = null;
  const runOnce = (): Promise<void> => {
    if (running) return running;
    running = sweepPairings(db, journal, log)
      .then(
        (n) => {
          if (n > 0) log(`pareamentos vencidos removidos: ${n}`);
        },
        (err: unknown) => log(`limpeza de pareamentos falhou: ${describe(err)}`),
      )
      .finally(() => {
        running = null;
      });
    return running;
  };
  const first = setTimeout(() => void runOnce(), 30_000);
  const timer = setInterval(() => void runOnce(), everyMs);
  first.unref();
  timer.unref();
  return {
    runOnce,
    async stop() {
      clearTimeout(first);
      clearInterval(timer);
      await running;
    },
  };
}
