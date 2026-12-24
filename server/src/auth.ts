import { HttpError, send, tooMany, type Ctx } from './app.ts';
import type { Journal } from './journal.ts';
import { decodeB64, safeEqual, sha256, toBuffer } from './util.ts';

export interface AuthDevice {
  deviceId: string;
  condoId: string;
  epoch: string;
  head: number;
}

interface DeviceRow {
  id: string;
  condo_id: string;
  token_hash: Uint8Array;
  pending: boolean;
  revoked_reason: string | null;
  revoked_on: string | null;
  epoch: string;
  head: string;
}

export const DEVICE_PER_MINUTE = 60;

/**
 * Token = 32 bytes aleatórios em base64url, no `Authorization: Bearer`. O banco guarda só o SHA-256.
 * A busca é pelo hash (índice único) e o hash achado é conferido em tempo constante.
 *
 * - sem token, malformado ou desconhecido: 401 `unauthorized`;
 * - aparelho revogado: 403 `revoked` com `reason` e `on`;
 * - aparelho pendente fora das rotas com `allowPending` (só `/result`): 403 `pending`.
 */
export async function authenticate(
  ctx: Ctx,
  journal: Journal,
  opts: { allowPending?: boolean; devicePerMinute?: number } = {},
): Promise<AuthDevice> {
  const header = ctx.req.headers.authorization;
  const m = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header) : null;
  const token = m ? decodeB64(m[1], { exact: 32 }) : null;
  if (!token) throw new HttpError(401, 'unauthorized');
  const hash = sha256(token);

  const { rows } = await ctx.db.query<DeviceRow>(
    `SELECT d.id, d.condo_id, d.token_hash, d.pending, d.revoked_reason, d.revoked_on::text AS revoked_on,
            c.epoch, c.rev::text AS head
       FROM devices d JOIN sync_condos c ON c.id = d.condo_id
      WHERE d.token_hash = $1`,
    [hash],
  );
  const row = rows[0];
  if (!row || !safeEqual(toBuffer(row.token_hash), hash)) throw new HttpError(401, 'unauthorized');

  const jseq = { jseq: journal.lastSeq };
  const seqHeader = { 'X-Jseq': String(journal.lastSeq) };
  if (row.revoked_reason !== null) {
    throw new HttpError(403, 'revoked', { reason: row.revoked_reason, on: row.revoked_on, ...jseq }, seqHeader);
  }
  if (row.pending && !opts.allowPending) throw new HttpError(403, 'pending', jseq, seqHeader);

  // Por aparelho (60/min), depois de saber quem é: um token falso não gasta o saldo de ninguém.
  const wait = ctx.limiter.hit(`dev:${row.id}`, opts.devicePerMinute ?? DEVICE_PER_MINUTE, 60_000);
  if (wait > 0) throw withJseq(journal, tooMany('rate_limited', wait));

  await ctx.db.query('UPDATE devices SET last_seen_on = current_date WHERE id = $1 AND last_seen_on < current_date', [row.id]);
  return { deviceId: row.id, condoId: row.condo_id, epoch: row.epoch, head: Number(row.head) };
}

/** Acrescenta `jseq` (corpo) e `X-Jseq` a um erro de resposta autenticada. */
export function withJseq(journal: Journal, err: HttpError): HttpError {
  const jseq = journal.lastSeq;
  return new HttpError(err.status, err.code, { jseq, ...err.extra }, { 'X-Jseq': String(jseq), ...err.headers });
}

/**
 * Resposta autenticada: `epoch`, `head` e `jseq` (último seq do diário) no corpo e, como o 204
 * não tem corpo, também em `X-Epoch`, `X-Head` e `X-Jseq`. Chamar depois do `commit` do diário.
 */
export function reply(ctx: Ctx, journal: Journal, auth: AuthDevice, status: number, body?: Record<string, unknown>): void {
  const jseq = journal.lastSeq;
  send(
    ctx.res,
    status,
    { ...body, epoch: auth.epoch, head: auth.head, jseq },
    { headers: { 'X-Jseq': String(jseq), 'X-Epoch': auth.epoch, 'X-Head': String(auth.head) } },
  );
}

/** Embrulha um handler com a autenticação do token (ver `buildRoutes`). */
export type AuthedFn = (
  fn: (ctx: Ctx, auth: AuthDevice) => Promise<void>,
  opts?: { allowPending?: boolean },
) => (ctx: Ctx) => Promise<void>;
