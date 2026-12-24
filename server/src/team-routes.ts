import { canCreateUser, canManage, ROLES, type Role } from '../../shared/domain/permissions.ts';
import { cleanText } from '../../shared/domain/packages.ts';
import { parseUsername } from '../../shared/domain/staff.ts';
import { UserError } from '../../shared/errors.ts';
import { readJson, send, type Ctx, type RouteDef } from './app.ts';
import { API } from './auth-routes.ts';
import { generateTempPassword } from './cli/temp-password.ts';
import type { DbRole } from './db-central.ts';
import { AUDIT_PAGE, createStaff, editStaff, listTeam, lockStaff, readAudit, resetStaffPassword, setStaffActive, type TeamUser } from './db-team.ts';
import { TEMP_PASSWORD_HOURS } from './db-support.ts';
import { HttpError, tooMany } from './http-error.ts';
import type { PasswordService } from './password.ts';
import { isUuid } from './util.ts';

export interface TeamDeps {
  passwords: PasswordService;
  /** Contas criadas por ator por hora (S17). */
  createPerHour?: number;
  /** Senhas redefinidas por ator por hora (S22). */
  resetPerHour?: number;
  /** Teto do condomínio inteiro (vários atores). */
  createPerCondoHour?: number;
  resetPerCondoHour?: number;
}

const NAME_MAX = 60;
const bad = (): HttpError => new HttpError(400, 'bad_request');
const queryOf = (c: Ctx): URLSearchParams => new URL(c.req.url ?? '', 'http://x').searchParams;

function pathId(c: Ctx): string {
  const id = c.params.id;
  if (!id || !isUuid(id)) throw new HttpError(404, 'nao_encontrada');
  return id;
}

function roleOf(v: unknown): DbRole {
  if (typeof v !== 'string' || !(ROLES as readonly string[]).includes(v)) throw bad();
  return v as DbRole;
}

function nameOf(v: unknown): string {
  if (typeof v !== 'string' || v.length > 400) throw bad();
  const name = cleanText(v, NAME_MAX);
  if (!name) throw new HttpError(422, 'informe_o_nome', { message: 'Informe o nome.' });
  return name;
}

/** Usuário digitado: normaliza e valida; erro de formato vira 422 com a mensagem do domínio. */
function usernameOf(v: unknown): string {
  if (typeof v !== 'string' || v.length > 64) throw bad();
  try {
    return parseUsername(v.trim());
  } catch (err) {
    if (err instanceof UserError) throw new HttpError(422, 'usuario_invalido', { message: err.message });
    throw err;
  }
}

export function teamRoutes({ passwords, createPerHour = 20, resetPerHour = 20, createPerCondoHour = 40, resetPerCondoHour = 40 }: TeamDeps): RouteDef[] {
  const actorOf = (c: Ctx): { id: string; role: Role } => ({ id: c.session!.user_id, role: c.session!.role });
  const view = (c: Ctx, u: TeamUser) => ({ ...u, manageable: canManage(actorOf(c), { id: u.id, role: u.role }), self: u.id === c.session!.user_id });

  /** Alvo da ação: existe neste condomínio (a RLS esconde os outros) e o ator pode geri-lo (nunca a si, nunca acima). */
  function manageable(c: Ctx, target: TeamUser | null): TeamUser {
    if (!target) throw new HttpError(404, 'nao_encontrada');
    if (!canManage(actorOf(c), { id: target.id, role: target.role })) throw new HttpError(403, 'sem_permissao');
    return target;
  }

  /** Limite por ator e por condomínio na janela de 1 h. O limiter é em memória, por instância da API (hoje há uma só). */
  function limit(c: Ctx, name: string, perActor: number, perCondo: number): void {
    const s = c.session!;
    const wait = Math.max(c.limiter.hit(`${name}:${s.user_id}`, perActor, 60 * 60_000), c.limiter.hit(`${name}:condo:${s.condo_id}`, perCondo, 60 * 60_000));
    if (wait > 0) throw tooMany('muitas_tentativas', wait);
  }

  async function list(c: Ctx): Promise<void> {
    const s = c.session!;
    const users = await c.central.withCondo(s.condo_id, (q) => listTeam(q, s.condo_id));
    send(c.res, 200, { users: users.map((u) => view(c, u)) });
  }

  async function create(c: Ctx): Promise<void> {
    const s = c.session!;
    limit(c, 'criar-usuario', createPerHour, createPerCondoHour);
    const body = await readJson(c);
    const role = roleOf(body.role);
    // S16: morador nunca por aqui; subsíndico só porteiro; síndico porteiro e subsíndico.
    if (!canCreateUser(s.role, role)) throw new HttpError(403, 'sem_permissao');
    const username = usernameOf(body.username);
    const name = nameOf(body.name);
    const temp = generateTempPassword(username);
    const hash = await passwords.hash(temp);
    const r = await c.central.withCondo(s.condo_id, (q) => createStaff(q, s.condo_id, s.user_id, { username, name, role, hash }));
    // S7: a provisória só vai nesta resposta; não é guardada, logada nem auditada.
    send(c.res, 201, { user: view(c, r.user), tempPassword: temp, expiresAt: r.expiresAt, validHours: TEMP_PASSWORD_HOURS });
  }

  async function edit(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    const body = await readJson(c);
    const name = body.name === undefined ? undefined : nameOf(body.name);
    const role = body.role === undefined ? undefined : roleOf(body.role);
    if (name === undefined && role === undefined) throw bad();
    // Promover só até abaixo do próprio nível (o mesmo critério da criação).
    if (role !== undefined && !canCreateUser(s.role, role)) throw new HttpError(403, 'sem_permissao');
    const user = await c.central.withCondo(s.condo_id, async (q) => {
      const target = manageable(c, await lockStaff(q, s.condo_id, id));
      return editStaff(q, s.condo_id, s.user_id, target, { ...(name !== undefined ? { name } : {}), ...(role !== undefined ? { role } : {}) });
    });
    send(c.res, 200, { user: view(c, user) });
  }

  async function reset(c: Ctx): Promise<void> {
    const s = c.session!;
    limit(c, 'redefinir-senha', resetPerHour, resetPerCondoHour);
    const id = pathId(c);
    // Duas transações de propósito: o scrypt (100-300 ms, fila limitada) não pode rodar com a transação e o FOR UPDATE abertos.
    // A 1ª confere existência, alcance e estado (e evita gastar scrypt à toa); a 2ª repete a conferência com a linha travada antes de
    // gravar, porque o alvo pode ter mudado de papel ou sido desativado no intervalo.
    const found = await c.central.withCondo(s.condo_id, async (q) => manageable(c, await lockStaff(q, s.condo_id, id)));
    if (!found.active) throw new HttpError(409, 'conta_desativada', { message: 'Reative a conta antes de redefinir a senha.' });
    const temp = generateTempPassword(found.username);
    const hash = await passwords.hash(temp);
    const expiresAt = await c.central.withCondo(s.condo_id, async (q) => {
      const target = manageable(c, await lockStaff(q, s.condo_id, id));
      if (!target.active) throw new HttpError(409, 'conta_desativada', { message: 'Reative a conta antes de redefinir a senha.' });
      return resetStaffPassword(q, s.condo_id, s.user_id, target, hash);
    });
    send(c.res, 200, { tempPassword: temp, expiresAt, validHours: TEMP_PASSWORD_HOURS });
  }

  const toggler = (active: boolean) => async (c: Ctx): Promise<void> => {
    const s = c.session!;
    const id = pathId(c);
    const user = await c.central.withCondo(s.condo_id, async (q) => {
      const target = manageable(c, await lockStaff(q, s.condo_id, id));
      return setStaffActive(q, s.condo_id, s.user_id, target, active);
    });
    send(c.res, 200, { user: view(c, user) });
  };

  async function audit(c: Ctx): Promise<void> {
    const s = c.session!;
    const p = queryOf(c);
    const rawBefore = p.get('before');
    const before = rawBefore === null ? null : Number(rawBefore);
    if (before !== null && (!/^\d{1,15}$/.test(rawBefore!) || !Number.isSafeInteger(before))) throw bad();
    const rawLimit = p.get('limit');
    const limit = rawLimit === null ? AUDIT_PAGE : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw bad();
    const page = await c.central.withCondo(s.condo_id, (q) => readAudit(q, s.condo_id, before, limit));
    send(c.res, 200, page);
  }

  const U = `${API}/users`;
  return [
    { method: 'GET', path: U, action: 'gerenciar-usuarios', handler: list },
    { method: 'POST', path: U, action: 'gerenciar-usuarios', acceptsBody: true, handler: create },
    { method: 'PATCH', path: `${U}/:id`, action: 'gerenciar-usuarios', acceptsBody: true, handler: edit },
    { method: 'POST', path: `${U}/:id/reset-password`, action: 'redefinir-senha', handler: reset },
    { method: 'POST', path: `${U}/:id/deactivate`, action: 'gerenciar-usuarios', handler: toggler(false) },
    { method: 'POST', path: `${U}/:id/activate`, action: 'gerenciar-usuarios', handler: toggler(true) },
    { method: 'GET', path: `${API}/audit`, action: 'auditoria', handler: audit },
  ];
}
