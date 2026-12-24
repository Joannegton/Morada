import { HttpError, readJson, send, tooMany, type Ctx, type Route } from './app.ts';
import { reply, type AuthedFn } from './auth.ts';
import { invalidateRotationCodes } from './condo.ts';
import { createDevice, mapDupe, revokeDevice } from './devices.ts';
import { journaled, type Journal } from './journal.ts';
import { assertActorActive, lockCondo } from './limits.ts';
import { decodeB64, isUuid, safeEqual, sha256, toBuffer } from './util.ts';

/** Claim e revogação por código: por hora, por IP (/48), cada um com o seu contador. */
export const RECOVERY_PER_HOUR = 5;
/** `open` por IP por hora: um pouco maior, porque há também o limite por condomínio. */
export const RECOVERY_OPEN_PER_HOUR = 10;
/** `open` bem-sucedidos por condomínio por dia (cada um grava o evento `recovery-opened`). */
export const RECOVERY_OPEN_PER_DAY = 10;

/** Limite de 1 h, agregado em /48, por finalidade (cada rota gasta só o próprio saldo). */
function limitByIp(ctx: Ctx, purpose: 'recovery-open' | 'recovery-claim' | 'recovery-revoke', perHour: number): void {
  const wait = ctx.limiter.hitLong(purpose, ctx.ipLong, perHour, 3_600_000);
  if (wait > 0) throw tooMany('rate_limited', wait);
}

const recoveryRequired = (): HttpError => new HttpError(403, 'recovery_auth_required');

export function recoveryRoutes(authed: AuthedFn, journal: Journal, opts: { perHour?: number; openPerHour?: number; openPerDay?: number } = {}): Record<string, Route> {
  const perHour = opts.perHour ?? RECOVERY_PER_HOUR;
  const openPerHour = opts.openPerHour ?? (opts.perHour ? opts.perHour * 2 : RECOVERY_OPEN_PER_HOUR);
  const openPerDay = opts.openPerDay ?? RECOVERY_OPEN_PER_DAY;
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
            const { rows } = await tx.query<{ recovery_auth_hash: Uint8Array | null; recovery_blob: Uint8Array | null; recovery_reset_device: string | null }>(
              'SELECT recovery_auth_hash, recovery_blob, recovery_reset_device FROM sync_condos WHERE id = $1',
              [auth.condoId],
            );
            const c = rows[0];
            if (!c) throw new HttpError(401, 'unauthorized');
            const old = c.recovery_auth_hash ? toBuffer(c.recovery_auth_hash) : null;
            const oldBlob = c.recovery_blob ? toBuffer(c.recovery_blob) : null;
            const sameHash = old !== null && safeEqual(old, authHash);
            // Idempotente: repetir o pedido já aplicado (a resposta se perdeu) devolve 204 sem diário nem evento.
            if (sameHash && oldBlob && safeEqual(oldBlob, blob)) return;
            if (currentAuth) {
              if (!old || !safeEqual(sha256(currentAuth), old)) throw recoveryRequired();
            } else if (old) {
              throw recoveryRequired();
            } else if (c.recovery_reset_device !== auth.deviceId) {
              throw new HttpError(403, 'recovery_not_reset_device');
            }
            // Mesmo hash com outro blob: `recovery-set` seguido de `recovery-retired` do mesmo hash apagaria o código na reaplicação.
            if (sameHash) throw new HttpError(400, 'bad_request');
            await tx.query('UPDATE sync_condos SET recovery_auth_hash = $2, recovery_blob = $3, recovery_reset_device = NULL WHERE id = $1', [auth.condoId, authHash, blob]);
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

  // Abrir o código (sem token): devolve o blob atual SEM consumir nada e sem criar aparelho, para o app abrir M e montar o
  // código novo (R′) antes do claim. Mesmo limite por IP do claim. Não grava evento de segurança: quem chama não tem
  // identidade; só a abertura que tem sucesso grava `recovery-opened` (o código vale como prova), e no máximo `openPerDay` por condomínio.
  routes['/v1/recovery/open'] = {
    name: '/v1/recovery/open',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        limitByIp(ctx, 'recovery-open', openPerHour);
        const body = await readJson(ctx);
        const auth = decodeB64(body.auth, { exact: 32 });
        if (!auth) throw new HttpError(400, 'bad_request');
        const hash = sha256(auth);
        // Limite por condomínio e evento `recovery-opened` na mesma transação (sob o lock do condomínio): sem diário.
        const c = await ctx.db.transaction(async (tx) => {
          const first = await tx.query<{ id: string }>('SELECT id FROM sync_condos WHERE recovery_auth_hash = $1', [hash]);
          const condoId = first.rows[0]?.id;
          if (!condoId) throw new HttpError(404, 'not_found');
          await lockCondo(tx, condoId);
          const cur = await tx.query<{ id: string; epoch: string; key_id: Uint8Array; recovery_blob: Uint8Array }>(
            'SELECT id, epoch, key_id, recovery_blob FROM sync_condos WHERE id = $1 AND recovery_auth_hash = $2 AND recovery_blob IS NOT NULL',
            [condoId, hash],
          );
          const row = cur.rows[0];
          if (!row) throw new HttpError(404, 'not_found');
          const today = await tx.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM security_events WHERE condo_id = $1 AND type = 'recovery-opened' AND occurred_on = current_date`,
            [condoId],
          );
          if (Number(today.rows[0]!.n) >= openPerDay) throw tooMany('rate_limited', 3600);
          await tx.query(`INSERT INTO security_events (condo_id, type, via_recovery) VALUES ($1, 'recovery-opened', true)`, [condoId]);
          return row;
        });
        send(ctx.res, 200, { condoId: c.id, epoch: c.epoch, keyId: toBuffer(c.key_id).toString('base64'), blob: toBuffer(c.recovery_blob).toString('base64') });
      },
    },
  };

  // Uso do código (sem token): fora do limite diário de adição; só rate limit por IP. Atômico: consome R, grava R′ JÁ COM
  // o blob e cria o aparelho, tudo numa transação. O condomínio nunca tem hash sem blob. Idempotente para o mesmo pedido.
  routes['/v1/recovery/claim'] = {
    name: '/v1/recovery/claim',
    acceptsBody: true,
    handlers: {
      POST: async (ctx) => {
        limitByIp(ctx, 'recovery-claim', perHour);
        const body = await readJson(ctx);
        const auth = decodeB64(body.auth, { exact: 32 });
        const tokenHash = decodeB64(body.tokenHash, { exact: 32 });
        const newHash = decodeB64(body.newAuthHash, { exact: 32 });
        const newBlob = decodeB64(body.newBlob, { min: 1, max: 512 });
        if (!auth || !tokenHash || !newHash || !newBlob) throw new HttpError(400, 'bad_request');
        const hash = sha256(auth);
        if (safeEqual(hash, newHash)) throw new HttpError(400, 'bad_request');
        try {
          const out = await journaled(journal, ctx.db, async (tx, emit) => {
            const first = await tx.query<{ id: string }>('SELECT id FROM sync_condos WHERE recovery_auth_hash = $1', [hash]);
            const condoId = first.rows[0]?.id;
            if (!condoId) {
              // Repetição de um claim cuja resposta se perdeu: o hash vigente é o de R′, com o mesmo blob, e o aparelho com
              // este token existe e não foi removido. Responde o mesmo sucesso, sem diário nem evento.
              const done = await tx.query<{ id: string; epoch: string; key_id: Uint8Array; device: string }>(
                `SELECT c.id, c.epoch, c.key_id, d.id AS device FROM sync_condos c JOIN devices d ON d.condo_id = c.id
                  WHERE c.recovery_auth_hash = $1 AND c.recovery_blob = $2 AND d.token_hash = $3 AND d.revoked_on IS NULL`,
                [newHash, newBlob, tokenHash],
              );
              const r = done.rows[0];
              if (!r) throw new HttpError(404, 'not_found');
              return { deviceId: r.device, condoId: r.id, epoch: r.epoch, keyId: toBuffer(r.key_id).toString('base64') };
            }
            await lockCondo(tx, condoId);
            // Relê sob o lock: dois claims com o mesmo código, só o primeiro enxerga o hash.
            const cur = await tx.query<{ epoch: string; key_id: Uint8Array }>(
              'SELECT epoch, key_id FROM sync_condos WHERE id = $1 AND recovery_auth_hash = $2 AND recovery_blob IS NOT NULL',
              [condoId, hash],
            );
            const c = cur.rows[0];
            if (!c) throw new HttpError(404, 'not_found');
            const deviceId = await createDevice(tx, { condoId, tokenHash });
            await tx.query('UPDATE sync_condos SET recovery_auth_hash = $2, recovery_blob = $3, recovery_reset_device = NULL WHERE id = $1', [condoId, newHash, newBlob]);
            await invalidateRotationCodes(tx, condoId);
            await tx.query(
              `INSERT INTO security_events (condo_id, type, via_recovery, actor_device, target_device)
               VALUES ($1, 'device-added', true, $2, $2), ($1, 'recovery-used', true, $2, $2)`,
              [condoId, deviceId],
            );
            // O código novo nasce aqui: o aparelho deixa o par cifrado (`recovery-created`) quando tiver sessão.
            await tx.query(`INSERT INTO security_events (condo_id, type, via_recovery, actor_device) VALUES ($1, 'recovery-created', false, $2)`, [condoId, deviceId]);
            emit({ t: 'recovery-retired', condo: condoId, hash: hash.toString('hex') });
            emit({ t: 'recovery-set', condo: condoId, hash: newHash.toString('hex'), blob: newBlob.toString('base64') });
            return { deviceId, condoId, epoch: c.epoch, keyId: toBuffer(c.key_id).toString('base64') };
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
        limitByIp(ctx, 'recovery-revoke', perHour);
        const body = await readJson(ctx);
        const auth = decodeB64(body.auth, { exact: 32 });
        const deviceId = body.deviceId;
        if (!auth || !isUuid(deviceId)) throw new HttpError(400, 'bad_request');
        const hash = sha256(auth);
        await journaled(journal, ctx.db, async (tx, emit) => {
          const first = await tx.query<{ id: string }>('SELECT id FROM sync_condos WHERE recovery_auth_hash = $1', [hash]);
          const condoId = first.rows[0]?.id;
          if (!condoId) throw new HttpError(404, 'not_found');
          await lockCondo(tx, condoId);
          const still = await tx.query('SELECT 1 FROM sync_condos WHERE id = $1 AND recovery_auth_hash = $2', [condoId, hash]);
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
