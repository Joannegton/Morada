import { createHmac, randomBytes } from 'node:crypto';
import { projectUnit, type ProjectedItem } from '../../shared/domain/unit-projection.ts';
import type { PackageRecord } from '../../shared/domain/types.ts';
import type { Queryable } from './db.ts';
import { appendAudit, dropSessions } from './db-central.ts';
import { startSession } from './db-auth.ts';
import { lock } from './db-packages.ts';
import { HttpError } from './http-error.ts';
import { isDupe } from './util.ts';

/**
 * SQL dos moradores (PR 10): convites, moradores, mudança do apto e a consulta do próprio apto.
 * Tudo dentro de `withCondo` (RLS) e também filtrando por `condo_id` (o da sessão). O código do convite nunca é lido daqui:
 * o banco só tem o sha256 e nenhuma consulta o devolve. Nada aqui grava senha em claro nem a loga.
 */

export const INVITE_HOURS = 72;
/** Moradores ativos por apto (D4). */
export const MAX_RESIDENTS_PER_UNIT = 5;
/** Convites pendentes por apto (D4). */
export const MAX_PENDING_INVITES_PER_UNIT = 3;
/** Quanto do histórico do apto o morador vê. */
const CLOSED_DAYS = 60;
const MAX_ROWS = 200;

const iso = (d: Date): string => new Date(d).toISOString();
const unitKey = (condoId: string, block: string, unit: string): string => `${condoId}:morador:${block}|${unit}`;
export const invalidInvite = (): HttpError => new HttpError(410, 'convite_invalido', { message: 'Convite inválido.' });

export interface ResidentView {
  id: string;
  username: string;
  name: string;
  block: string;
  unit: string;
  createdAt: string;
}

export interface InviteView {
  id: string;
  block: string;
  unit: string;
  createdAt: string;
  expiresAt: string;
  createdBy: string | null;
}

/** Moradores ativos e convites pendentes do condomínio. Nunca o código do convite. */
export async function listResidents(q: Queryable, condoId: string): Promise<{ residents: ResidentView[]; invites: InviteView[] }> {
  const r = await q.query<{ id: string; username: string; name: string; block: string | null; unit: string; created_at: Date }>(
    `SELECT id, username, name, block, unit, created_at FROM users WHERE condo_id = $1 AND role = 'morador' AND active
      ORDER BY coalesce(block, ''), length(unit), unit, lower(name), id`,
    [condoId],
  );
  const i = await q.query<{ id: string; block: string; unit: string; created_at: Date; expires_at: Date; created_by_name: string | null }>(
    `SELECT i.id, i.block, i.unit, i.created_at, i.expires_at, u.name AS created_by_name
       FROM resident_invites i LEFT JOIN users u ON u.condo_id = i.condo_id AND u.id = i.created_by
      WHERE i.condo_id = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
      ORDER BY i.created_at DESC, i.id`,
    [condoId],
  );
  return {
    residents: r.rows.map((x) => ({ id: x.id, username: x.username, name: x.name, block: x.block ?? '', unit: x.unit, createdAt: iso(x.created_at) })),
    invites: i.rows.map((x) => ({ id: x.id, block: x.block, unit: x.unit, createdAt: iso(x.created_at), expiresAt: iso(x.expires_at), createdBy: x.created_by_name })),
  };
}

/** Cria o convite (só o hash do código vai ao banco). Teto de pendentes por apto, com o apto travado para duas criações não passarem juntas. */
export async function createInvite(q: Queryable, condoId: string, actorId: string, block: string, unit: string, codeHash: Buffer): Promise<{ id: string; expiresAt: string }> {
  await lock(q, unitKey(condoId, block, unit));
  const n = await q.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM resident_invites WHERE condo_id = $1 AND block = $2 AND unit = $3 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()',
    [condoId, block, unit],
  );
  if ((n.rows[0]?.n ?? 0) >= MAX_PENDING_INVITES_PER_UNIT) {
    throw new HttpError(409, 'convites_demais', { message: 'Esse apartamento já tem convites pendentes. Revogue um antes.' });
  }
  const r = await q.query<{ id: string; expires_at: Date }>(
    `INSERT INTO resident_invites (condo_id, code_hash, block, unit, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + ($6::int * interval '1 hour')) RETURNING id, expires_at`,
    [condoId, codeHash, block, unit, actorId, INVITE_HOURS],
  );
  const row = r.rows[0]!;
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'convite-criado', meta: { block, unit } });
  return { id: row.id, expiresAt: iso(row.expires_at) };
}

/** Revoga um convite pendente. 404 se não existe neste condomínio; 409 se já foi usado, revogado ou venceu. */
export async function revokeInvite(q: Queryable, condoId: string, actorId: string, id: string): Promise<void> {
  const r = await q.query<{ block: string; unit: string; pending: boolean }>(
    `SELECT block, unit, (used_at IS NULL AND revoked_at IS NULL AND expires_at > now()) AS pending
       FROM resident_invites WHERE condo_id = $1 AND id = $2 FOR UPDATE`,
    [condoId, id],
  );
  const row = r.rows[0];
  if (!row) throw new HttpError(404, 'nao_encontrada');
  if (!row.pending) throw new HttpError(409, 'convite_encerrado', { message: 'Esse convite já foi usado, revogado ou venceu.' });
  await q.query('UPDATE resident_invites SET revoked_at = now() WHERE condo_id = $1 AND id = $2', [condoId, id]);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'convite-revogado', meta: { block: row.block, unit: row.unit } });
}

/** Desativa um morador do condomínio (derruba as sessões). 404 se não é morador ativo deste condomínio. */
export async function deactivateResident(q: Queryable, condoId: string, actorId: string, id: string): Promise<void> {
  const r = await q.query<{ block: string | null; unit: string }>(
    "UPDATE users SET active = false, deactivated_at = now() WHERE condo_id = $1 AND id = $2 AND role = 'morador' AND active RETURNING block, unit",
    [condoId, id],
  );
  const row = r.rows[0];
  if (!row) throw new HttpError(404, 'nao_encontrada');
  await dropSessions(q, id);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'morador-desativado', targetUserId: id, meta: { block: row.block ?? '', unit: row.unit } });
}

/**
 * Mudança do apto: desativa os moradores (e derruba as sessões) e revoga os convites pendentes, numa transação. Grava uma linha de
 * auditoria (sempre, se `always`; senão só se algo mudou). Devolve quantos moradores e convites foram afetados.
 */
export async function moveOutUnit(q: Queryable, condoId: string, actorId: string, block: string, unit: string, always: boolean): Promise<{ residents: number; invites: number }> {
  await lock(q, unitKey(condoId, block, unit));
  const users = await q.query<{ id: string }>(
    `UPDATE users SET active = false, deactivated_at = now()
      WHERE condo_id = $1 AND role = 'morador' AND active AND coalesce(block, '') = $2 AND unit = $3 RETURNING id`,
    [condoId, block, unit],
  );
  for (const u of users.rows) await dropSessions(q, u.id);
  const inv = await q.query(
    'UPDATE resident_invites SET revoked_at = now() WHERE condo_id = $1 AND block = $2 AND unit = $3 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id',
    [condoId, block, unit],
  );
  const result = { residents: users.rows.length, invites: inv.rows.length };
  if (always || result.residents + result.invites > 0) {
    await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'mudanca-apto', meta: { block, unit, moradores: result.residents, convites: result.invites } });
  }
  return result;
}

/** Revoga o convite pelo hash do código (tentativas demais com erro). Só se ainda pendente; audita como ação do sistema. */
export async function revokeInviteByHash(q: Queryable, condoId: string, codeHash: Buffer): Promise<void> {
  const r = await q.query<{ block: string; unit: string }>(
    'UPDATE resident_invites SET revoked_at = now() WHERE condo_id = $1 AND code_hash = $2 AND used_at IS NULL AND revoked_at IS NULL RETURNING block, unit',
    [condoId, codeHash],
  );
  const row = r.rows[0];
  if (row) await appendAudit(q, condoId, { actorKind: 'sistema', action: 'convite-revogado', meta: { block: row.block, unit: row.unit } });
}

export interface RedeemInput {
  codeHash: Buffer;
  username: string;
  name: string;
  /** Hash scrypt da senha (calculado fora da transação). */
  passwordHash: string;
  tokenHash: Buffer;
  expiresAt: Date;
  ipPrefix: string;
}

/**
 * Resgata o convite: reconfere-o travado (FOR UPDATE), respeita o teto de moradores do apto, cria a conta do morador (sem troca
 * obrigatória: a senha já é dele), marca o convite como usado e abre a sessão. Tudo ou nada. Usuário já existente dá 409 com a
 * mesma mensagem da criação de conta da equipe (sem dizer de quem é).
 */
export async function redeemInvite(q: Queryable, condoId: string, i: RedeemInput): Promise<string> {
  const pending = `condo_id = $1 AND code_hash = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()`;
  const peek = await q.query<{ block: string; unit: string }>(`SELECT block, unit FROM resident_invites WHERE ${pending}`, [condoId, i.codeHash]);
  const unitOf = peek.rows[0];
  if (!unitOf) throw invalidInvite();
  // Trava o apto (mesma chave da criação de convite) e só então trava o convite: dois resgates do mesmo código ou de códigos do mesmo
  // apto se enfileiram, e o segundo vê o estado novo.
  await lock(q, unitKey(condoId, unitOf.block, unitOf.unit));
  const locked = await q.query<{ id: string; block: string; unit: string }>(`SELECT id, block, unit FROM resident_invites WHERE ${pending} FOR UPDATE`, [condoId, i.codeHash]);
  const inv = locked.rows[0];
  if (!inv) throw invalidInvite();
  const count = await q.query<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE condo_id = $1 AND role = 'morador' AND active AND coalesce(block, '') = $2 AND unit = $3", [condoId, inv.block, inv.unit]);
  if ((count.rows[0]?.n ?? 0) >= MAX_RESIDENTS_PER_UNIT) {
    throw new HttpError(409, 'apto_cheio', { message: 'Esse apartamento já tem moradores demais. Fale com a administração.' });
  }
  let userId: string;
  try {
    const r = await q.query<{ id: string }>(
      `INSERT INTO users (condo_id, username, name, role, block, unit, password_hash, must_change_password)
       VALUES ($1, $2, $3, 'morador', $4, $5, $6, false) RETURNING id`,
      [condoId, i.username, i.name, inv.block === '' ? null : inv.block, inv.unit, i.passwordHash],
    );
    userId = r.rows[0]!.id;
  } catch (err) {
    if (!isDupe(err)) throw err;
    throw new HttpError(409, 'usuario_indisponivel', { message: 'Esse usuário não está disponível. Escolha outro.' });
  }
  await q.query('UPDATE resident_invites SET used_at = now(), used_by = $3 WHERE condo_id = $1 AND id = $2', [condoId, inv.id, userId]);
  await startSession(q, userId, i.tokenHash, i.expiresAt, i.ipPrefix);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: userId, action: 'convite-usado', targetUserId: userId, meta: { block: inv.block, unit: inv.unit } });
  return userId;
}

// ---------- o que o morador vê ----------

/** Chave sorteada a cada partida da API: o id da encomenda que o morador vê não é o id real e muda a cada reinício. */
const PID_KEY = randomBytes(32);
const pid = (id: string): string => createHmac('sha256', PID_KEY).update(id).digest('base64url').slice(0, 22);

export interface MyPackages {
  label: string;
  asOf: number;
  items: ProjectedItem[];
  overflow: boolean;
}

/**
 * Encomendas do apto da sessão (condomínio, bloco e apto vêm da sessão, nunca do pedido): pendentes e baixadas nos últimos 60 dias,
 * pela projeção do domínio. Nunca sai quem retirou, a assinatura, o motivo, os eventos, o telefone nem o código inteiro.
 */
export async function myPackages(q: Queryable, condoId: string, block: string, unit: string, now = new Date()): Promise<MyPackages> {
  const r = await q.query<{ id: string; code: string; carrier: PackageRecord['carrier']; block: string; unit: string; recipient_name: string; status: PackageRecord['status']; received_at: Date; delivered_at: Date | null }>(
    `SELECT p.id, p.code, p.carrier, p.block, p.unit, p.recipient_name, p.status, p.received_at, p.delivered_at
       FROM packages p
      WHERE p.condo_id = $1 AND p.block = $2 AND p.unit = $3
        AND (p.status = 'aguardando' OR coalesce(p.delivered_at, p.updated_at) >= now() - make_interval(days => ${CLOSED_DAYS}))
      ORDER BY p.received_at DESC, p.id LIMIT ${MAX_ROWS}`,
    [condoId, block, unit],
  );
  const c = await q.query<{ retention_days: number }>('SELECT retention_days FROM condos WHERE id = $1', [condoId]);
  const records: PackageRecord[] = r.rows.map((x) => ({
    id: x.id,
    code: x.code,
    carrier: x.carrier,
    block: x.block,
    unit: x.unit,
    recipientName: x.recipient_name,
    status: x.status,
    receivedAt: iso(x.received_at),
    receivedBy: '',
    ...(x.delivered_at ? { deliveredAt: iso(x.delivered_at) } : {}),
    events: [],
  }));
  const p = projectUnit(records, { block, unit }, now, c.rows[0]?.retention_days ?? 180, { names: true, pid });
  return { label: p.label, asOf: p.asOf, items: p.items, overflow: p.overflow };
}
