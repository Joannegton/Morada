import { validatePasswordChange } from '../../shared/domain/password.ts';
import { normalizeUsername } from '../../shared/domain/staff.ts';
import { readJson, send, type Ctx, type RouteDef } from './app.ts';
import { HttpError, tooMany } from './http-error.ts';
import { appendAudit, dropSessions, type LoginRow, type SessionRow } from './db-central.ts';
import { condoName, setPassword, startSession } from './db-auth.ts';
import type { PasswordService } from './password.ts';
import { clearedCookie, newToken, sessionCookie, sessionMaxMs } from './session.ts';

export const API = '/api/v1';

export interface AuthDeps {
  passwords: PasswordService;
  /** Tentativas de login por IP por minuto (além do bloqueio por conta). */
  loginPerMinute?: number;
  /** Trocas de senha por conta em 15 min (S22). */
  passwordPerWindow?: number;
}

const GENERIC_LOGIN_ERROR = (): HttpError => new HttpError(401, 'credenciais_invalidas');
/** Teto de uma senha digitada: bem acima das regras (64), só para não gastar CPU com lixo. */
const MAX_TYPED_PASSWORD = 256;
const MAX_USERNAME_INPUT = 64;

/** Alerta de teto por conta (`login-ataque`): no máximo uma linha por conta por hora, para o ataque não inundar a auditoria. */
const ALERT_EVERY_MS = 60 * 60_000;

const isAdmin = (role: SessionRow['role']): boolean => role === 'sindico' || role === 'subsindico';

function retryAfter(until: Date): HttpError {
  return tooMany('muitas_tentativas', (new Date(until).getTime() - Date.now()) / 1000);
}

/** `autoLockMinutes` é a inatividade do papel: a do condomínio para a equipe e 30 dias (43200) para o morador. */
export function meBody(s: SessionRow, condo: string | null): Record<string, unknown> {
  return {
    user: { id: s.user_id, username: s.username, name: s.name, role: s.role, block: s.block, unit: s.unit },
    condo: { id: s.condo_id, name: condo },
    mustChangePassword: s.must_change_password,
    autoLockMinutes: s.auto_lock_minutes,
  };
}

export function authRoutes({ passwords, loginPerMinute = 20, passwordPerWindow = 10 }: AuthDeps): RouteDef[] {
  const alerted = new Map<string, number>();

  /**
   * Grava o alerta DEPOIS de responder: o caminho medido da resposta (existente x inexistente) não ganha uma gravação extra
   * que só a conta existente teria. Falha ao gravar o alerta nunca vira erro para quem tentou entrar.
   */
  function alertAttackAfterResponse(c: Ctx, row: LoginRow): void {
    const now = Date.now();
    if ((alerted.get(row.user_id) ?? 0) > now - ALERT_EVERY_MS) return;
    if (alerted.size > 10_000) alerted.clear();
    alerted.set(row.user_id, now);
    c.res.once('finish', () => {
      c.central
        .withCondo(row.condo_id, (q) => appendAudit(q, row.condo_id, { actorKind: 'sistema', action: 'login-ataque', targetUserId: row.user_id }))
        .catch(() => alerted.delete(row.user_id));
    });
  }

  async function login(c: Ctx): Promise<void> {
    const wait = c.limiter.hit(`login:${c.ip}`, loginPerMinute, 60_000);
    if (wait > 0) throw tooMany('muitas_tentativas', wait);
    const body = await readJson(c);
    const rawUser = body.username;
    const password = body.password;
    if (typeof rawUser !== 'string' || typeof password !== 'string' || rawUser.length === 0 || password.length === 0) throw new HttpError(400, 'bad_request');
    if (rawUser.length > MAX_USERNAME_INPUT || password.length > MAX_TYPED_PASSWORD) throw new HttpError(400, 'bad_request');
    const username = normalizeUsername(rawUser.trim());
    if (username.length === 0 || username.length > MAX_USERNAME_INPUT) throw new HttpError(400, 'bad_request');

    // Bloqueio por (conta, prefixo de IP) ANTES do scrypt, e usuário inexistente pelo mesmo caminho (S5).
    // Mesmas duas consultas para conta existente e inexistente (o tempo não denuncia quem existe).
    const [row, lockedUntil] = await Promise.all([c.central.auth.login(username, c.ipPrefix), c.central.auth.lockState(username, c.ipPrefix)]);
    if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) throw retryAfter(lockedUntil);

    const ok = row?.password_hash ? await passwords.verify(password, row.password_hash) : (await passwords.verifyDummy(password), false);
    if (!ok || !row) {
      const failure = await c.central.auth.fail(username, c.ipPrefix, c.accessIp);
      if (failure.accountCeiling && row) alertAttackAfterResponse(c, row);
      if (failure.lockedUntil) throw retryAfter(failure.lockedUntil);
      throw GENERIC_LOGIN_ERROR();
    }

    // Senha certa. Os demais motivos de recusa só aparecem para quem a conhece (sem oráculo de contas).
    if (row.condo_status === 'suspenso') throw new HttpError(403, 'condominio_suspenso');
    const tempExpired = row.must_change_password && row.temp_password_expires_at !== null && new Date(row.temp_password_expires_at).getTime() < Date.now();
    if (!row.active || tempExpired) throw GENERIC_LOGIN_ERROR();

    // Sempre token novo (S14). A sessão nova nasce ANTES de apagar a do cookie apresentado: se a criação falhar, o navegador
    // não fica sem a que já tinha.
    const t = newToken();
    try {
      await c.central.auth.ok(row.user_id, t.hash, new Date(Date.now() + sessionMaxMs(row.role)), c.ipPrefix, c.accessIp);
    } catch (err) {
      // Só a recusa do banco (PA001: par travado numa corrida, conta desativada ou provisória vencida entre as duas leituras)
      // vira 401; o resto é erro de verdade (500, com o código no log).
      if ((err as { code?: unknown } | null)?.code === 'PA001') throw GENERIC_LOGIN_ERROR();
      throw err;
    }
    if (c.presentedTokenHash) await c.central.auth.logout(c.presentedTokenHash);
    if (row.must_change_password && row.temp_password_expires_at !== null) {
      await c.central.withCondo(row.condo_id, (q) => appendAudit(q, row.condo_id, { actorKind: 'usuario', actorUserId: row.user_id, action: 'primeiro-acesso' }));
    }
    const session = await c.central.auth.session(t.hash);
    if (!session) throw new HttpError(500, 'internal'); // acabou de ser criada: sumir é falha, não credencial
    const name = await c.central.withCondo(row.condo_id, (q) => condoName(q, row.condo_id));
    send(c.res, 200, meBody(session, name), { headers: { 'Set-Cookie': sessionCookie(t.token, row.role) } });
  }

  async function logout(c: Ctx): Promise<void> {
    if (c.tokenHash) await c.central.auth.logout(c.tokenHash);
    else if (c.presentedTokenHash) await c.central.auth.logout(c.presentedTokenHash);
    // Clear-Site-Data apaga só o cache do navegador (o shell do app não guarda dado pessoal; S1).
    send(c.res, 204, null, { headers: { 'Set-Cookie': clearedCookie(), 'Clear-Site-Data': '"cache"' } });
  }

  async function me(c: Ctx): Promise<void> {
    const s = c.session!;
    const name = await c.central.withCondo(s.condo_id, (q) => condoName(q, s.condo_id));
    send(c.res, 200, meBody(s, name));
  }

  async function activity(c: Ctx): Promise<void> {
    // A renovação (touch) já foi feita pelo pipeline: gravação e /auth/activity são as únicas que renovam (S3).
    send(c.res, 204, null);
  }

  async function hidden(c: Ctx): Promise<void> {
    // Não renova (renews: false): só marca o início do segundo plano.
    await c.central.auth.hidden(c.tokenHash!);
    send(c.res, 204, null);
  }

  async function password(c: Ctx): Promise<void> {
    const s = c.session!;
    const wait = c.limiter.hit(`password:${s.user_id}`, passwordPerWindow, 15 * 60_000);
    if (wait > 0) throw tooMany('muitas_tentativas', wait);
    const body = await readJson(c);
    const current = body.current;
    const next = body.next;
    if (typeof current !== 'string' || typeof next !== 'string' || !current || !next) throw new HttpError(400, 'bad_request');
    if (current.length > MAX_TYPED_PASSWORD || next.length > MAX_TYPED_PASSWORD) throw new HttpError(400, 'bad_request');

    // A API não lê password_hash: o hash volta só por auth_login, que já vem nulo se o par (conta, prefixo) está travado.
    const row = await c.central.auth.login(s.username, c.ipPrefix);
    if (!row || row.user_id !== s.user_id) throw new HttpError(401, 'nao_autenticado');
    if (!row.password_hash) throw retryAfter(row.locked_until ?? new Date(Date.now() + 60_000));
    if (!(await passwords.verify(current, row.password_hash))) {
      // ip nulo de propósito: errar a senha atual numa sessão válida não é um login (o access_log só registra logins).
      const failure = await c.central.auth.fail(s.username, c.ipPrefix, null);
      if (failure.accountCeiling) alertAttackAfterResponse(c, row);
      if (failure.lockedUntil) throw retryAfter(failure.lockedUntil);
      throw new HttpError(403, 'senha_atual_incorreta');
    }
    const problem = validatePasswordChange({
      next,
      admin: isAdmin(s.role),
      username: s.username,
      current,
      ...(s.must_change_password ? { temporary: current } : {}),
    });
    if (problem) throw new HttpError(422, 'senha_invalida', { message: problem });

    const hash = await passwords.hash(next);
    const t = newToken();
    const sessionHash = t.hash;
    // Uma transação: senha nova, token novo (mesmo limite absoluto da sessão atual) e queda de todas as outras (S14).
    await c.central.withCondo(s.condo_id, async (q) => {
      if (!(await setPassword(q, s.user_id, hash))) throw new HttpError(401, 'nao_autenticado');
      await startSession(q, s.user_id, sessionHash, new Date(s.expires_at), c.ipPrefix);
      await dropSessions(q, s.user_id, sessionHash);
      await appendAudit(q, s.condo_id, { actorKind: 'usuario', actorUserId: s.user_id, action: 'senha-trocada' });
    });
    const fresh = await c.central.auth.session(sessionHash);
    if (!fresh) throw new HttpError(500, 'internal');
    const name = await c.central.withCondo(s.condo_id, (q) => condoName(q, s.condo_id));
    send(c.res, 200, meBody(fresh, name), { headers: { 'Set-Cookie': sessionCookie(t.token, s.role) } });
  }

  return [
    { method: 'POST', path: `${API}/auth/login`, action: 'publica', auth: 'none', acceptsBody: true, handler: login },
    { method: 'POST', path: `${API}/auth/logout`, action: 'sessao-propria', auth: 'optional', anyState: true, renews: false, handler: logout },
    { method: 'GET', path: `${API}/auth/me`, action: 'sessao-propria', mustChangeOk: true, handler: me },
    { method: 'POST', path: `${API}/auth/password`, action: 'trocar-minha-senha', acceptsBody: true, mustChangeOk: true, handler: password },
    { method: 'POST', path: `${API}/auth/hidden`, action: 'sessao-propria', renews: false, mustChangeOk: true, handler: hidden },
    { method: 'POST', path: `${API}/auth/activity`, action: 'sessao-propria', renews: true, handler: activity },
  ];
}
