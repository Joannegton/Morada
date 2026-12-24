import { rank } from '../../shared/domain/permissions.ts';
import type { Queryable } from './db.ts';
import { appendAudit, auditHead, dropSessions, verifyAuditChain, type DbRole } from './db-central.ts';
import { TEMP_PASSWORD_HOURS } from './db-support.ts';
import { HttpError } from './http-error.ts';
import { isDupe } from './util.ts';

/**
 * SQL da equipe e da auditoria (PR 6). Tudo roda dentro de `withCondo` (RLS) e também filtra por `condo_id` (o da sessão).
 * Só as pessoas da equipe (síndico, subsíndico, porteiro): morador é convite, no PR 10.
 * Nada aqui recebe senha em claro: só o hash scrypt calculado pela rota. Senha provisória nunca entra na auditoria.
 */

export const AUDIT_PAGE = 50;

interface UserRow {
  id: string;
  username: string;
  name: string;
  role: DbRole;
  active: boolean;
  must_change_password: boolean;
  temp_password_expires_at: Date | null;
  created_at: Date;
  deactivated_at: Date | null;
}

export interface TeamUser {
  id: string;
  username: string;
  name: string;
  role: DbRole;
  active: boolean;
  mustChangePassword: boolean;
  /** Até quando a provisória vale (nulo se a pessoa já criou a própria senha). */
  tempPasswordExpiresAt: string | null;
  createdAt: string;
}

const COLS = 'id, username, name, role, active, must_change_password, temp_password_expires_at, created_at, deactivated_at';
const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

function toUser(r: UserRow): TeamUser {
  return {
    id: r.id,
    username: r.username,
    name: r.name,
    role: r.role,
    active: r.active,
    mustChangePassword: r.must_change_password,
    tempPasswordExpiresAt: iso(r.temp_password_expires_at),
    createdAt: iso(r.created_at)!,
  };
}

export async function listTeam(q: Queryable, condoId: string): Promise<TeamUser[]> {
  const r = await q.query<UserRow>(
    `SELECT ${COLS} FROM users WHERE condo_id = $1 AND role <> 'morador'
      ORDER BY active DESC, CASE role WHEN 'sindico' THEN 0 WHEN 'subsindico' THEN 1 ELSE 2 END, lower(name), id`,
    [condoId],
  );
  return r.rows.map(toUser);
}

/** Pessoa da equipe do condomínio da transação, travada para a mudança. Nula se não existe (ou é de outro condomínio, ou é morador). */
export async function lockStaff(q: Queryable, condoId: string, id: string): Promise<TeamUser | null> {
  const r = await q.query<UserRow>(`SELECT ${COLS} FROM users WHERE condo_id = $1 AND id = $2 AND role <> 'morador' FOR UPDATE`, [condoId, id]);
  return r.rows[0] ? toUser(r.rows[0]) : null;
}

/**
 * Cria a conta com a senha provisória (hash) válida por 72 h. Nome de usuário já usado (neste ou em outro condomínio) dá 409
 * `usuario_indisponivel` com a MESMA resposta nos dois casos (S17).
 */
export async function createStaff(
  q: Queryable,
  condoId: string,
  actorId: string,
  input: { username: string; name: string; role: DbRole; hash: string },
): Promise<{ user: TeamUser; expiresAt: string }> {
  // A transação inteira volta quando a rota responde 409 (nada foi gravado antes do INSERT).
  let row: UserRow;
  try {
    const r = await q.query<UserRow>(
      `INSERT INTO users (condo_id, username, name, role, password_hash, must_change_password, temp_password_expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, true, now() + ($6::int * interval '1 hour'), $7) RETURNING ${COLS}`,
      [condoId, input.username, input.name, input.role, input.hash, TEMP_PASSWORD_HOURS, actorId],
    );
    row = r.rows[0]!;
  } catch (err) {
    if (!isDupe(err)) throw err;
    throw new HttpError(409, 'usuario_indisponivel', { message: 'Esse usuário não está disponível. Escolha outro.' });
  }
  const user = toUser(row);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'usuario-criado', targetUserId: user.id, meta: { papel: user.role } });
  return { user, expiresAt: user.tempPasswordExpiresAt! };
}

/** Muda nome e/ou papel. Papel novo derruba as sessões da pessoa (S3, S14). */
export async function editStaff(
  q: Queryable,
  condoId: string,
  actorId: string,
  target: TeamUser,
  change: { name?: string; role?: DbRole },
): Promise<TeamUser> {
  const name = change.name ?? target.name;
  const role = change.role ?? target.role;
  // Promovido a um nível mais alto: a senha atual (que valia para o papel antigo, com regra menor) tem de ser trocada por uma que
  // cumpra a regra do novo (12+). Sem prazo (temp_password_expires_at nulo): só a rota de troca passa (403 troque_a_senha nas demais).
  const promoted = role !== target.role && rank(role) > rank(target.role) && rank(role) >= rank('subsindico');
  const r = await q.query<UserRow>(
    `UPDATE users SET name = $3, role = $4,
            must_change_password = must_change_password OR $5::boolean,
            temp_password_expires_at = CASE WHEN $5::boolean AND NOT must_change_password THEN NULL ELSE temp_password_expires_at END
      WHERE condo_id = $1 AND id = $2 RETURNING ${COLS}`,
    [condoId, target.id, name, role, promoted],
  );
  if (name !== target.name) {
    await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'usuario-renomeado', targetUserId: target.id });
  }
  if (role !== target.role) {
    await dropSessions(q, target.id);
    await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'papel-alterado', targetUserId: target.id, meta: { de: target.role, para: role } });
  }
  return toUser(r.rows[0]!);
}

/** Nova provisória (72 h) por auth_set_password, `must_change_password` e queda de todas as sessões da pessoa. */
export async function resetStaffPassword(q: Queryable, condoId: string, actorId: string, target: TeamUser, hash: string): Promise<string> {
  const ok = await q.query<{ ok: boolean }>('SELECT auth_set_password($1, $2, $3::int) AS ok', [target.id, hash, TEMP_PASSWORD_HOURS]);
  if (ok.rows[0]?.ok !== true) throw new HttpError(404, 'nao_encontrada');
  const r = await q.query<UserRow>(`SELECT ${COLS} FROM users WHERE condo_id = $1 AND id = $2`, [condoId, target.id]);
  await dropSessions(q, target.id);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: 'senha-redefinida', targetUserId: target.id });
  return iso(r.rows[0]!.temp_password_expires_at)!;
}

/** Desativa ou reativa. Desativar derruba as sessões. Sem mudança de estado, nada é gravado. */
export async function setStaffActive(q: Queryable, condoId: string, actorId: string, target: TeamUser, active: boolean): Promise<TeamUser> {
  if (target.active === active) return target;
  const r = await q.query<UserRow>(
    `UPDATE users SET active = $3, deactivated_at = CASE WHEN $3 THEN NULL ELSE now() END WHERE condo_id = $1 AND id = $2 RETURNING ${COLS}`,
    [condoId, target.id, active],
  );
  if (!active) await dropSessions(q, target.id);
  await appendAudit(q, condoId, { actorKind: 'usuario', actorUserId: actorId, action: active ? 'usuario-reativado' : 'usuario-desativado', targetUserId: target.id });
  return toUser(r.rows[0]!);
}

interface AuditRowView {
  seq: string;
  at: Date;
  actor_kind: 'usuario' | 'suporte' | 'sistema';
  actor_support: string | null;
  action: string;
  meta: Record<string, unknown>;
  actor_user_id: string | null;
  actor_name: string | null;
  target_user_id: string | null;
  target_name: string | null;
}

export interface AuditItem {
  seq: number;
  at: string;
  actorKind: 'usuario' | 'suporte' | 'sistema';
  /** Nome de quem fez (usuário) ou o operador declarado do suporte. */
  actor: string | null;
  action: string;
  target: string | null;
  meta: Record<string, unknown>;
}

export interface AuditPage {
  items: AuditItem[];
  /** `seq` da última linha da página, para pedir a próxima (nulo na última). */
  nextBefore: number | null;
  /** Só na primeira página: cabeça da cadeia e se ela está íntegra (S6). */
  chain: { head: { seq: number; head: string } | null; badSeq: number | null } | null;
}

/**
 * O que do `meta` a administração pode ver, por ação. Lista do que PODE, não do que não pode: campo novo (ssh do operador, hash de
 * expurgo, id anterior do síndico etc.) não aparece até alguém decidir. Ação fora da lista: sem meta.
 */
const PUBLIC_META: Record<string, readonly string[]> = {
  'usuario-criado': ['papel'],
  'papel-alterado': ['de', 'para'],
  'ajustes-alterados': ['retentionDays', 'autoLockMinutes'],
  'lista-aptos-alterada': ['count', 'added', 'removed', 'contactsRemoved'],
  'planilha-exportada': ['days', 'rows'],
  'telefone-alterado': ['block', 'unit'],
  'telefone-apagado': ['block', 'unit'],
  'retirada-corrigida': ['packageId'],
  'aviso-consultado': ['packageId', 'count', 'kind'],
  'convite-criado': ['block', 'unit'],
  'convite-revogado': ['block', 'unit'],
  'convite-usado': ['block', 'unit'],
  'morador-desativado': ['block', 'unit'],
  'mudanca-apto': ['block', 'unit', 'moradores', 'convites'],
};

export function publicMeta(action: string, meta: Record<string, unknown>): Record<string, unknown> {
  const keys = PUBLIC_META[action] ?? [];
  return Object.fromEntries(keys.filter((k) => k in meta).map((k) => [k, meta[k]]));
}

/** Auditoria do condomínio, da mais nova para a mais antiga. `before` é o `seq` da última linha vista. */
export async function readAudit(q: Queryable, condoId: string, before: number | null, limit: number): Promise<AuditPage> {
  const r = await q.query<AuditRowView>(
    `SELECT a.seq::text AS seq, a.at, a.actor_kind, a.actor_support, a.action, a.meta, a.actor_user_id, a.target_user_id,
            ua.name AS actor_name, ut.name AS target_name
       FROM audit_log a
       LEFT JOIN users ua ON ua.condo_id = a.condo_id AND ua.id = a.actor_user_id
       LEFT JOIN users ut ON ut.condo_id = a.condo_id AND ut.id = a.target_user_id
      WHERE a.condo_id = $1 AND ($2::bigint IS NULL OR a.seq < $2::bigint)
      ORDER BY a.seq DESC LIMIT $3`,
    [condoId, before, limit + 1],
  );
  const rows = r.rows.slice(0, limit);
  const items = rows.map(
    (x): AuditItem => ({
      seq: Number(x.seq),
      at: new Date(x.at).toISOString(),
      actorKind: x.actor_kind,
      actor: x.actor_kind === 'suporte' ? x.actor_support : x.actor_name,
      action: x.action,
      target: x.target_name,
      meta: publicMeta(x.action, x.meta),
    }),
  );
  const chain = before === null ? { head: await auditHead(q, condoId), badSeq: await verifyAuditChain(q, condoId) } : null;
  return { items, nextBefore: r.rows.length > limit ? items[items.length - 1]!.seq : null, chain };
}
