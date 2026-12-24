import { randomBytes } from 'node:crypto';
import { canManage } from '../../shared/domain/permissions.ts';
import { cleanText, normalizeBlock, normalizeUnit } from '../../shared/domain/packages.ts';
import { validatePasswordChange } from '../../shared/domain/password.ts';
import { parseUsername } from '../../shared/domain/staff.ts';
import { UserError } from '../../shared/errors.ts';
import { readJson, send, type Ctx, type RouteDef } from './app.ts';
import { API, meBody } from './auth-routes.ts';
import { condoName } from './db-auth.ts';
import { assertInList } from './db-packages.ts';
import { createInvite, deactivateResident, invalidInvite, listResidents, moveOutUnit, myPackages, redeemInvite, revokeInvite, revokeInviteByHash } from './db-residents.ts';
import { HttpError, tooMany } from './http-error.ts';
import type { PasswordService } from './password.ts';
import { newToken, RESIDENT_SESSION_MAX_MS, sessionCookie } from './session.ts';
import { isUuid, sha256 } from './util.ts';

export interface ResidentDeps {
  passwords: PasswordService;
  /** Convites criados por ator por hora (S22). */
  invitePerHour?: number;
  /** Teto do condomínio inteiro (vários atores). */
  invitePerCondoHour?: number;
  /** Tentativas de resgate por IP em 15 min (S22). */
  redeemPerWindow?: number;
  /** Teto global de tentativas de resgate por hora (vários IPs). */
  redeemPerHour?: number;
}

const NAME_MAX = 60;
/** Tentativas com erro (409 ou 422) por convite antes de revogá-lo. */
const MAX_FAILS_PER_INVITE = 5;
const MAX_TYPED_PASSWORD = 256;
/** 16 bytes em base64url. */
const CODE_RE = /^[A-Za-z0-9_-]{22}$/;
const bad = (): HttpError => new HttpError(400, 'bad_request');

function unitOf(blockRaw: unknown, unitRaw: unknown): { block: string; unit: string } {
  if (typeof unitRaw !== 'string' || unitRaw.length > 40 || (blockRaw !== undefined && blockRaw !== null && (typeof blockRaw !== 'string' || blockRaw.length > 40))) throw bad();
  const unit = normalizeUnit(unitRaw);
  if (!unit) throw new HttpError(422, 'informe_apto', { message: 'Informe o apartamento.' });
  return { block: normalizeBlock(typeof blockRaw === 'string' ? blockRaw : ''), unit };
}

function pathId(c: Ctx): string {
  const id = c.params.id;
  if (!id || !isUuid(id)) throw new HttpError(404, 'nao_encontrada');
  return id;
}

export function residentRoutes({ passwords, invitePerHour = 20, invitePerCondoHour = 60, redeemPerWindow = 10, redeemPerHour = 300 }: ResidentDeps): RouteDef[] {
  async function list(c: Ctx): Promise<void> {
    const s = c.session!;
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => listResidents(q, s.condo_id)));
  }

  async function invite(c: Ctx): Promise<void> {
    const s = c.session!;
    const wait = Math.max(c.limiter.hit(`convite:${s.user_id}`, invitePerHour, 60 * 60_000), c.limiter.hit(`convite:condo:${s.condo_id}`, invitePerCondoHour, 60 * 60_000));
    if (wait > 0) throw tooMany('muitas_tentativas', wait);
    const body = await readJson(c);
    const { block, unit } = unitOf(body.block, body.unit);
    // 128 bits; só o sha256 vai ao banco. O código aparece nesta resposta e em nenhum outro lugar.
    const code = randomBytes(16).toString('base64url');
    const r = await c.central.withCondo(s.condo_id, async (q) => {
      await assertInList(q, s.condo_id, block, unit);
      return createInvite(q, s.condo_id, s.user_id, block, unit, sha256(code));
    });
    send(c.res, 201, { id: r.id, code, expiresAt: r.expiresAt, block, unit });
  }

  async function revoke(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    await c.central.withCondo(s.condo_id, (q) => revokeInvite(q, s.condo_id, s.user_id, id));
    send(c.res, 204, null);
  }

  async function deactivate(c: Ctx): Promise<void> {
    const s = c.session!;
    const id = pathId(c);
    // Morador nunca é o próprio ator (a rota é da administração), mas a regra de gerência é a mesma de sempre.
    if (!canManage({ id: s.user_id, role: s.role }, { id, role: 'morador' })) throw new HttpError(403, 'sem_permissao');
    await c.central.withCondo(s.condo_id, (q) => deactivateResident(q, s.condo_id, s.user_id, id));
    send(c.res, 204, null);
  }

  async function moveOut(c: Ctx): Promise<void> {
    const s = c.session!;
    const body = await readJson(c);
    const { block, unit } = unitOf(body.block, body.unit);
    const r = await c.central.withCondo(s.condo_id, async (q) => {
      // Com lista de aptos, só vale apto dela (um erro de digitação não registra mudança de ninguém).
      await assertInList(q, s.condo_id, block, unit);
      return moveOutUnit(q, s.condo_id, s.user_id, block, unit, true);
    });
    send(c.res, 200, r);
  }

  /** Erros por convite (em memória): depois de `MAX_FAILS_PER_INVITE` tentativas com 409 ou 422, o convite é revogado. */
  const fails = new Map<string, number>();

  async function redeem(c: Ctx): Promise<void> {
    // Limite por IP: conta toda tentativa, inclusive a de código inválido.
    const ipWait = c.limiter.hit(`resgate:${c.ip}`, redeemPerWindow, 15 * 60_000);
    if (ipWait > 0) throw tooMany('muitas_tentativas', ipWait);
    const body = await readJson(c);
    const { code, username: rawUser, password, name: rawName } = body;
    if (typeof code !== 'string' || typeof rawUser !== 'string' || typeof password !== 'string' || typeof rawName !== 'string') throw bad();
    if (code.length > 64 || rawUser.length > 64 || rawName.length > 400 || password.length === 0 || password.length > MAX_TYPED_PASSWORD) throw bad();
    // Inválido, vencido, usado e revogado dão a mesma resposta (410): nada diz o que houve com o código.
    if (!CODE_RE.test(code)) throw invalidInvite();
    const codeHash = sha256(code);
    const condoId = await c.central.auth.inviteCondo(codeHash);
    if (!condoId) throw invalidInvite();
    // Teto global: só tentativas com convite pendente (quem chuta códigos não o esgota; o limite por IP cobre esse caso).
    const globalWait = c.limiter.hit('resgate:global', redeemPerHour, 60 * 60_000);
    if (globalWait > 0) throw tooMany('muitas_tentativas', globalWait);

    try {
      await finishRedeem(c, condoId, codeHash, { rawUser, password, rawName });
    } catch (err) {
      // Condomínio suspenso (ou convite que mudou) entre as etapas: a mesma resposta do convite inválido.
      if ((err as { code?: unknown } | null)?.code === 'PA001') throw invalidInvite();
      if (err instanceof HttpError && (err.status === 409 || err.status === 422)) {
        const key = codeHash.toString('hex');
        const n = (fails.get(key) ?? 0) + 1;
        if (fails.size > 10_000) fails.clear();
        fails.set(key, n);
        if (n >= MAX_FAILS_PER_INVITE) {
          fails.delete(key);
          await c.central.withCondo(condoId, (q) => revokeInviteByHash(q, condoId, codeHash)).catch(() => {});
        }
      }
      throw err;
    }
  }

  async function finishRedeem(c: Ctx, condoId: string, codeHash: Buffer, input: { rawUser: string; password: string; rawName: string }): Promise<void> {
    const { rawUser, password, rawName } = input;
    const name = cleanText(rawName, NAME_MAX);
    if (!name) throw new HttpError(422, 'informe_o_nome', { message: 'Informe o nome.' });
    let username: string;
    try {
      username = parseUsername(rawUser.trim());
    } catch (err) {
      if (err instanceof UserError) throw new HttpError(422, 'usuario_invalido', { message: err.message });
      throw err;
    }
    const problem = validatePasswordChange({ next: password, admin: false, username });
    if (problem) throw new HttpError(422, 'senha_invalida', { message: problem });

    // scrypt fora da transação (100-300 ms numa fila limitada).
    const passwordHash = await passwords.hash(password);
    const t = newToken();
    const expiresAt = new Date(Date.now() + RESIDENT_SESSION_MAX_MS);
    await c.central.withCondo(condoId, (q) => redeemInvite(q, condoId, { codeHash, username, name, passwordHash, tokenHash: t.hash, expiresAt, ipPrefix: c.ipPrefix }));
    const session = await c.central.auth.session(t.hash);
    if (!session) throw new HttpError(500, 'internal');
    const condo = await c.central.withCondo(condoId, (q) => condoName(q, condoId));
    send(c.res, 200, meBody(session, condo), { headers: { 'Set-Cookie': sessionCookie(t.token, 'morador') } });
  }

  async function mine(c: Ctx): Promise<void> {
    // Condomínio, bloco e apto vêm da sessão. Nada do pedido (nem a query) é lido.
    const s = c.session!;
    if (!s.unit) throw new HttpError(403, 'sem_permissao');
    const block = s.block ?? '';
    const unit = s.unit;
    send(c.res, 200, await c.central.withCondo(s.condo_id, (q) => myPackages(q, s.condo_id, block, unit)));
  }

  const R = `${API}/residents`;
  return [
    { method: 'GET', path: R, action: 'convites-morador', handler: list },
    { method: 'POST', path: `${R}/invites`, action: 'convites-morador', acceptsBody: true, handler: invite },
    { method: 'POST', path: `${R}/invites/:id/revoke`, action: 'convites-morador', handler: revoke },
    { method: 'POST', path: `${R}/:id/deactivate`, action: 'convites-morador', handler: deactivate },
    { method: 'POST', path: `${API}/units/move-out`, action: 'convites-morador', acceptsBody: true, handler: moveOut },
    { method: 'POST', path: `${API}/invites/redeem`, action: 'publica', auth: 'none', acceptsBody: true, handler: redeem },
    { method: 'GET', path: `${API}/me/packages`, action: 'minhas-encomendas', handler: mine },
  ];
}
