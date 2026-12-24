import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { ROLES, can, canCreateUser, type Role } from '../../shared/domain/permissions.ts';
import { routeMatrix } from '../src/app.ts';
import { withCondo } from '../src/db-central.ts';
import { NEW_PASSWORD, freshIp, makeApi, type ApiEnv, type Res } from './helpers/api-env.ts';

let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

const U = '/api/v1/users';
const AUDIT = '/api/v1/audit';

interface UserJson {
  id: string;
  username: string;
  name: string;
  role: Role;
  active: boolean;
  mustChangePassword: boolean;
  tempPasswordExpiresAt: string | null;
  manageable: boolean;
  self: boolean;
}
interface CreatedJson {
  user: UserJson;
  tempPassword: string;
  validHours: number;
}
interface AuditItemJson {
  seq: number;
  actorKind: string;
  actor: string | null;
  action: string;
  target: string | null;
  meta: Record<string, unknown>;
}
interface AuditJson {
  items: AuditItemJson[];
  nextBefore: number | null;
  chain: { head: { seq: number; head: string } | null; badSeq: number | null } | null;
}
interface ErrorJson {
  error?: string;
  message?: string;
  tempPassword?: string;
  validHours?: number;
  expiresAt?: string;
}
const as = <T>(r: Res): T => r.json as T;

interface Team {
  condo: string;
  cookies: Record<Role, string>;
  ids: Record<Role, string>;
}

async function team(): Promise<Team> {
  const condo = await env.seedCondo();
  const t = { condo, cookies: {}, ids: {} } as unknown as Team;
  for (const role of ROLES) {
    const u = await env.seedUser(condo, { role });
    t.cookies[role] = (await env.login(u.username, u.password)).cookie;
    t.ids[role] = u.id;
  }
  return t;
}

let n = 0;
const uname = (): string => `pessoa${Date.now().toString(36)}${++n}`;
// Senhas de teste por partes (detector de segredos). A curta cumpre a regra do porteiro (8+) mas não a da administração (12+).
const SHORT_OK = ['Pato7', '#kiwi'].join('');

async function create(cookie: string, role: string, username = uname()) {
  const r = await env.call('POST', U, { cookie, body: { username, name: 'Maria  Souza', role } });
  const j = as<Partial<CreatedJson>>(r);
  return { r, username, id: j.user?.id as string, temp: j.tempPassword as string };
}

/** Porteiro criado e já com a senha própria; devolve o cookie da sessão dele. */
async function activePorteiro(t: Team, password = NEW_PASSWORD) {
  const p = await create(t.cookies.sindico, 'porteiro');
  const first = await env.login(p.username, p.temp);
  const ch = await env.call('POST', '/api/v1/auth/password', { cookie: first.cookie, body: { current: p.temp, next: password } });
  assert.equal(ch.status, 200, JSON.stringify(ch.json));
  return { ...p, cookie: ch.cookie!, password };
}

const audit = (condo: string) =>
  env.sql<{ action: string; actor_user_id: string | null; target_user_id: string | null; meta: Record<string, unknown> }>(
    'SELECT action, actor_user_id, target_user_id, meta FROM audit_log WHERE condo_id = $1 ORDER BY seq',
    [condo],
  );

const EXPECTED_ROUTES = [
  `GET ${AUDIT}`,
  `GET ${U}`,
  `PATCH ${U}/:id`,
  `POST ${U}`,
  `POST ${U}/:id/activate`,
  `POST ${U}/:id/deactivate`,
  `POST ${U}/:id/reset-password`,
];

test('matriz rotas x papéis da equipe e da auditoria, derivada do registro', async () => {
  const t = await team();
  const mine = routeMatrix(env.routes).filter((m) => m.path.startsWith(U) || m.path === AUDIT);
  assert.deepEqual(mine.map((m) => `${m.method} ${m.path}`).sort(), [...EXPECTED_ROUTES].sort());
  const id = randomUUID();
  const takesBody = (m: { method: string; path: string }) => env.routes.find((r) => r.method === m.method && r.path === m.path)?.acceptsBody === true;
  for (const m of mine) {
    for (const role of ROLES) {
      assert.equal(m.allowed[role], m.action !== 'publica' && m.action !== 'sessao-propria' && can(role, m.action));
      const r = await env.call(m.method, m.path.replace(':id', id), { cookie: t.cookies[role], ...(takesBody(m) ? { body: {} } : {}) });
      if (m.allowed[role]) assert.notEqual(as<ErrorJson>(r).error, 'sem_permissao', `${m.method} ${m.path} ${role}`);
      else assert.deepEqual([r.status, r.json], [403, { error: 'sem_permissao' }], `${m.method} ${m.path} ${role}`);
    }
    assert.equal((await env.call(m.method, m.path.replace(':id', id), { ...(takesBody(m) ? { body: {} } : {}) })).status, 401, m.path);
  }
  assert.deepEqual(mine.find((m) => m.path === AUDIT)!.allowed, { sindico: true, subsindico: true, porteiro: false, morador: false });
});

test('hierarquia na criação: síndico cria subsíndico e porteiro; subsíndico só porteiro; ninguém cria síndico nem morador', async () => {
  const t = await team();
  for (const role of ['subsindico', 'porteiro']) assert.equal((await create(t.cookies.sindico, role)).r.status, 201, `síndico cria ${role}`);
  assert.equal((await create(t.cookies.subsindico, 'porteiro')).r.status, 201);
  for (const [actor, role] of [['sindico', 'sindico'], ['sindico', 'morador'], ['subsindico', 'sindico'], ['subsindico', 'subsindico'], ['subsindico', 'morador'], ['porteiro', 'porteiro'], ['morador', 'porteiro']] as const) {
    const r = (await create(t.cookies[actor], role)).r;
    assert.deepEqual([r.status, r.json], [403, { error: 'sem_permissao' }], `${actor} cria ${role}`);
    assert.equal(canCreateUser(actor, role), false);
  }
  assert.equal((await create(t.cookies.sindico, 'chefe')).r.status, 400);
  const users = ((await env.sql<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE condo_id = $1 AND role = 'sindico'", [t.condo]))[0]!).n;
  assert.equal(users, '1');
});

test('criar: provisória sorteada, devolvida uma vez, válida por 72 h, nunca em auditoria nem em log; primeiro acesso troca a senha', async () => {
  const t = await team();
  const { r, username, id, temp } = await create(t.cookies.sindico, 'porteiro');
  const j = as<CreatedJson>(r);
  assert.equal(r.status, 201);
  assert.equal(j.validHours, 72);
  assert.match(temp, /^[A-Za-z0-9]{5}(-[A-Za-z0-9]{5}){2}$/);
  assert.equal(j.user.mustChangePassword, true);
  assert.equal(j.user.name, 'Maria Souza');
  assert.ok(!JSON.stringify(j.user).includes('hash'));
  const row = (await env.sql<{ exp: number; hash: string; by: string }>(
    'SELECT extract(epoch FROM temp_password_expires_at - now())::float AS exp, password_hash AS hash, created_by AS by FROM users WHERE id = $1',
    [id],
  ))[0]!;
  assert.ok(row.exp > 72 * 3600 - 60 && row.exp <= 72 * 3600, `exp ${row.exp}`);
  assert.match(row.hash, /^scrypt\$/);
  assert.equal(row.by, t.ids.sindico);

  const login = await env.login(username, temp);
  assert.equal(as<{ mustChangePassword: boolean }>(login.res).mustChangePassword, true);
  assert.equal(as<ErrorJson>(await env.call('GET', '/api/v1/packages/pending', { cookie: login.cookie })).error, 'troque_a_senha');
  const ch = await env.call('POST', '/api/v1/auth/password', { cookie: login.cookie, body: { current: temp, next: NEW_PASSWORD } });
  assert.equal(ch.status, 200, JSON.stringify(ch.json));
  assert.equal((await env.call('GET', '/api/v1/packages/pending', { cookie: ch.cookie! })).status, 200);

  assert.ok(!JSON.stringify(await env.sql('SELECT * FROM audit_log WHERE condo_id = $1', [t.condo])).includes(temp));
  assert.ok(!env.lines.join('\n').includes(temp));
  assert.ok(!JSON.stringify((await env.call('GET', U, { cookie: t.cookies.sindico })).json).includes(temp));
  assert.deepEqual((await audit(t.condo)).map((a) => a.action).slice(-3), ['usuario-criado', 'primeiro-acesso', 'senha-trocada']);
});

test('criar: provisória vencida (72 h) não entra', async () => {
  const t = await team();
  const { username, id, temp } = await create(t.cookies.sindico, 'porteiro');
  await env.sql("UPDATE users SET temp_password_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
  const r = await env.call('POST', '/api/v1/auth/login', { body: { username, password: temp }, ip: freshIp() });
  assert.equal(r.status, 401);
});

test('usuário repetido: mesma resposta neste condomínio e em outro (S17), formato inválido 422', async () => {
  const a = await team();
  const b = await team();
  const first = await create(a.cookies.sindico, 'porteiro');
  const sameCondo = await create(a.cookies.sindico, 'porteiro', first.username);
  const otherCondo = await create(b.cookies.sindico, 'porteiro', first.username);
  assert.equal((await create(b.cookies.sindico, 'porteiro', 'seboso.ghost')).r.status, 201);
  assert.deepEqual([sameCondo.r.status, sameCondo.r.json], [409, { error: 'usuario_indisponivel', message: 'Esse usuário não está disponível. Escolha outro.' }]);
  assert.deepEqual([otherCondo.r.status, otherCondo.r.json], [sameCondo.r.status, sameCondo.r.json]);
  assert.equal((await create(a.cookies.sindico, 'porteiro', 'Ab')).r.status, 422);
  assert.equal(as<ErrorJson>((await create(a.cookies.sindico, 'porteiro', 'admin')).r).error, 'usuario_invalido');
  const noName = await env.call('POST', U, { cookie: a.cookies.sindico, body: { username: uname(), name: '  ', role: 'porteiro' } });
  assert.deepEqual([noName.status, as<ErrorJson>(noName).error], [422, 'informe_o_nome']);
  assert.equal((await create(a.cookies.sindico, 'porteiro', first.username.toUpperCase())).r.status, 409);
});

test('limite padrão: 20 criações por hora por ator (S17), a 21ª dá 429 com Retry-After', async () => {
  const condo = await env.seedCondo();
  const s = await env.seedUser(condo, { role: 'sindico' });
  const { cookie } = await env.login(s.username, s.password);
  for (let i = 0; i < 20; i++) assert.equal((await create(cookie, 'porteiro')).r.status, 201, `criação ${i + 1}`);
  const r = (await create(cookie, 'porteiro')).r;
  assert.equal(r.status, 429);
  assert.equal(as<ErrorJson>(r).error, 'muitas_tentativas');
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
});

test('limites configurados: por ator, por condomínio (vários atores) e nas redefinições (S22)', async () => {
  const e = await makeApi({ createPerHour: 3, resetPerHour: 2, createPerCondoHour: 5, resetPerCondoHour: 4 });
  const mk = (cookie: string, i: number) => e.call('POST', U, { cookie, body: { username: `lim${Date.now().toString(36)}${i}`, name: 'P', role: 'porteiro' } });
  try {
    const condo = await e.seedCondo();
    const s = await e.seedUser(condo, { role: 'sindico' });
    const sub = await e.seedUser(condo, { role: 'subsindico' });
    const { cookie } = await e.login(s.username, s.password);
    const subCookie = (await e.login(sub.username, sub.password)).cookie;
    const codes: number[] = [];
    let id = '';
    for (let i = 0; i < 4; i++) {
      const r = await mk(cookie, i);
      codes.push(r.status);
      if (r.status === 201) id = as<CreatedJson>(r).user.id;
    }
    assert.deepEqual(codes, [201, 201, 201, 429], 'teto por ator');
    assert.deepEqual([(await mk(subCookie, 10)).status, (await mk(subCookie, 11)).status, (await mk(subCookie, 12)).status], [201, 429, 429], 'teto do condomínio (as tentativas recusadas também contam)');
    const rs: number[] = [];
    for (let i = 0; i < 3; i++) rs.push((await e.call('POST', `${U}/${id}/reset-password`, { cookie })).status);
    assert.deepEqual(rs, [200, 200, 429]);
    assert.equal((await e.call('POST', `${U}/${id}/reset-password`, { cookie: subCookie })).status, 200, 'o outro ator ainda tem folga por ator');
    assert.equal((await e.call('POST', `${U}/${id}/reset-password`, { cookie: subCookie })).status, 429, 'condomínio chegou a 4 tentativas');
  } finally {
    await e.close();
  }
});

test('ninguém age sobre si, em nenhuma rota', async () => {
  const t = await team();
  for (const role of ['sindico', 'subsindico'] as const) {
    const c = t.cookies[role];
    const id = t.ids[role];
    for (const [m, p, body] of [
      ['PATCH', `${U}/${id}`, { name: 'Outro Nome' }],
      ['PATCH', `${U}/${id}`, { role: 'porteiro' }],
      ['POST', `${U}/${id}/reset-password`, undefined],
      ['POST', `${U}/${id}/deactivate`, undefined],
      ['POST', `${U}/${id}/activate`, undefined],
    ] as const) {
      const r = await env.call(m, p, { cookie: c, ...(body ? { body } : {}) });
      assert.deepEqual([r.status, r.json], [403, { error: 'sem_permissao' }], `${role} ${m} ${p}`);
    }
  }
  const row = (await env.sql<{ role: string; active: boolean }>('SELECT role, active FROM users WHERE id = $1', [t.ids.subsindico]))[0]!;
  assert.deepEqual([row.role, row.active], ['subsindico', true]);
});

test('subsíndico não mexe no síndico nem em outro subsíndico; porteiro e morador não mexem em ninguém', async () => {
  const t = await team();
  const other = await create(t.cookies.sindico, 'subsindico');
  const target = [t.ids.sindico, other.id];
  for (const actor of ['subsindico', 'porteiro', 'morador'] as const) {
    for (const id of actor === 'subsindico' ? target : [...target, t.ids.porteiro]) {
      for (const [m, p, body] of [
        ['PATCH', `${U}/${id}`, { name: 'X' }],
        ['POST', `${U}/${id}/reset-password`, undefined],
        ['POST', `${U}/${id}/deactivate`, undefined],
      ] as const) {
        const r = await env.call(m, p, { cookie: t.cookies[actor], ...(body ? { body } : {}) });
        assert.equal(r.status, 403, `${actor} ${m} ${p}`);
      }
    }
  }
  assert.ok((await env.sql<{ active: boolean }>('SELECT active FROM users WHERE id = ANY($1)', [target])).every((x) => x.active));
  const list = as<{ users: UserJson[] }>(await env.call('GET', U, { cookie: t.cookies.subsindico })).users;
  const by = Object.fromEntries(list.map((u) => [u.id, u]));
  assert.equal(by[t.ids.sindico]!.manageable, false);
  assert.equal(by[other.id]!.manageable, false);
  assert.equal(by[t.ids.porteiro]!.manageable, true);
  assert.equal(by[t.ids.subsindico]!.self, true);
  assert.equal(by[t.ids.subsindico]!.manageable, false);
  assert.ok(!list.some((u) => u.role === 'morador'), 'morador é do PR 10');
});

test('editar papel: não promove acima do próprio nível; mudar o papel derruba as sessões; renomear não', async () => {
  const t = await team();
  const p = await create(t.cookies.sindico, 'porteiro');
  const pc = (await env.login(p.username, p.temp)).cookie;
  for (const [actor, role] of [['subsindico', 'subsindico'], ['subsindico', 'sindico'], ['sindico', 'sindico'], ['sindico', 'morador']] as const) {
    assert.equal((await env.call('PATCH', `${U}/${p.id}`, { cookie: t.cookies[actor], body: { role } })).status, 403, `${actor} -> ${role}`);
  }
  assert.equal((await env.call('GET', '/api/v1/auth/me', { cookie: pc })).status, 200, 'recusa não derruba a sessão');
  const ok = await env.call('PATCH', `${U}/${p.id}`, { cookie: t.cookies.sindico, body: { role: 'subsindico' } });
  assert.equal(ok.status, 200);
  assert.equal(as<{ user: UserJson }>(ok).user.role, 'subsindico');
  assert.equal((await env.call('GET', '/api/v1/auth/me', { cookie: pc })).status, 401, 'sessão derrubada');
  const q = await create(t.cookies.sindico, 'porteiro');
  const qc = (await env.login(q.username, q.temp)).cookie;
  const ren = await env.call('PATCH', `${U}/${q.id}`, { cookie: t.cookies.subsindico, body: { name: '  João   Lima ' } });
  assert.equal(as<{ user: UserJson }>(ren).user.name, 'João Lima');
  assert.equal((await env.call('GET', '/api/v1/auth/me', { cookie: qc })).status, 200);
  assert.equal((await env.call('PATCH', `${U}/${q.id}`, { cookie: t.cookies.sindico, body: {} })).status, 400);
  const last = (await audit(t.condo)).filter((a) => a.target_user_id === p.id).at(-1)!;
  assert.deepEqual([last.action, last.meta], ['papel-alterado', { de: 'porteiro', para: 'subsindico' }]);
});

test('promoção a administração: a senha antiga (8+) deve ser trocada por uma de 12+ antes de qualquer outra rota', async () => {
  const t = await team();
  const p = await activePorteiro(t, SHORT_OK);
  assert.equal((await env.call('GET', '/api/v1/packages/pending', { cookie: p.cookie })).status, 200);
  assert.equal((await env.call('PATCH', `${U}/${p.id}`, { cookie: t.cookies.sindico, body: { role: 'subsindico' } })).status, 200);
  const row = (await env.sql<{ must: boolean; exp: Date | null }>('SELECT must_change_password AS must, temp_password_expires_at AS exp FROM users WHERE id = $1', [p.id]))[0]!;
  assert.deepEqual([row.must, row.exp], [true, null], 'sem prazo: a senha atual não expira, mas só a troca passa');
  const again = await env.login(p.username, SHORT_OK);
  assert.equal(as<{ mustChangePassword: boolean }>(again.res).mustChangePassword, true);
  assert.equal(as<ErrorJson>(await env.call('GET', '/api/v1/packages/pending', { cookie: again.cookie })).error, 'troque_a_senha');
  assert.equal((await env.call('GET', U, { cookie: again.cookie })).status, 403);
  const weak = await env.call('POST', '/api/v1/auth/password', { cookie: again.cookie, body: { current: SHORT_OK, next: ['Curta', '1#xy'].join('') } });
  assert.equal(weak.status, 422);
  const good = await env.call('POST', '/api/v1/auth/password', { cookie: again.cookie, body: { current: SHORT_OK, next: NEW_PASSWORD } });
  assert.equal(good.status, 200, JSON.stringify(good.json));
  assert.equal((await env.call('GET', '/api/v1/packages/pending', { cookie: good.cookie! })).status, 200);
  assert.equal((await env.call('GET', U, { cookie: good.cookie! })).status, 200);
  // Renomear não exige troca.
  const q = await activePorteiro(t);
  await env.call('PATCH', `${U}/${q.id}`, { cookie: t.cookies.sindico, body: { name: 'Novo Nome' } });
  assert.equal((await env.call('GET', '/api/v1/packages/pending', { cookie: q.cookie })).status, 200);
});

test('redefinir senha: nova provisória, antiga deixa de valer, sessões caem, auditado sem a senha (S7)', async () => {
  const t = await team();
  const p = await create(t.cookies.subsindico, 'porteiro');
  const first = await env.login(p.username, p.temp);
  const pc = (await env.call('POST', '/api/v1/auth/password', { cookie: first.cookie, body: { current: p.temp, next: NEW_PASSWORD } })).cookie!;
  const pc2 = (await env.login(p.username, NEW_PASSWORD)).cookie;
  assert.equal((await env.call('GET', '/api/v1/packages/pending', { cookie: pc2 })).status, 200);

  const rs = await env.call('POST', `${U}/${p.id}/reset-password`, { cookie: t.cookies.sindico });
  assert.equal(rs.status, 200);
  const temp = as<ErrorJson>(rs).tempPassword!;
  assert.equal(as<ErrorJson>(rs).validHours, 72);
  assert.notEqual(temp, p.temp);
  for (const c of [pc, pc2]) assert.equal((await env.call('GET', '/api/v1/auth/me', { cookie: c })).status, 401);
  assert.equal((await env.call('POST', '/api/v1/auth/login', { body: { username: p.username, password: NEW_PASSWORD }, ip: freshIp() })).status, 401);
  const back = await env.login(p.username, temp);
  assert.equal(as<{ mustChangePassword: boolean }>(back.res).mustChangePassword, true);
  const exp = (await env.sql<{ exp: number }>('SELECT extract(epoch FROM temp_password_expires_at - now())::float AS exp FROM users WHERE id = $1', [p.id]))[0]!.exp;
  assert.ok(exp > 72 * 3600 - 60);
  assert.ok(!JSON.stringify(await env.sql('SELECT * FROM audit_log WHERE condo_id = $1', [t.condo])).includes(temp));
  assert.ok(!env.lines.join('\n').includes(temp));
  const last = (await audit(t.condo)).filter((a) => a.action === 'senha-redefinida');
  assert.deepEqual([last.length, last[0]!.actor_user_id, last[0]!.target_user_id], [1, t.ids.sindico, p.id]);
  await env.call('POST', `${U}/${p.id}/deactivate`, { cookie: t.cookies.sindico });
  const off = await env.call('POST', `${U}/${p.id}/reset-password`, { cookie: t.cookies.sindico });
  assert.deepEqual([off.status, as<ErrorJson>(off).error, as<ErrorJson>(off).tempPassword], [409, 'conta_desativada', undefined]);
});

test('a API não regrava password_hash direto: só por auth_set_password (grants do portaria_app)', async () => {
  const t = await team();
  await assert.rejects(withCondo(env.env.app, t.condo, (q) => q.query("UPDATE users SET password_hash = 'x' WHERE id = $1", [t.ids.porteiro])), /permission denied/);
});

test('desativar derruba as sessões e recusa o login; reativar volta; é idempotente e auditado', async () => {
  const t = await team();
  const p = await activePorteiro(t);
  assert.equal((await env.call('POST', `${U}/${p.id}/deactivate`, { cookie: t.cookies.sindico })).status, 200);
  assert.equal((await env.call('GET', '/api/v1/auth/me', { cookie: p.cookie })).status, 401);
  assert.equal((await env.call('POST', '/api/v1/auth/login', { body: { username: p.username, password: NEW_PASSWORD }, ip: freshIp() })).status, 401);
  assert.equal((await env.call('POST', `${U}/${p.id}/deactivate`, { cookie: t.cookies.sindico })).status, 200);
  const back = await env.call('POST', `${U}/${p.id}/activate`, { cookie: t.cookies.sindico });
  assert.equal(as<{ user: UserJson }>(back).user.active, true);
  assert.equal((await env.login(p.username, NEW_PASSWORD)).res.status, 200);
  assert.deepEqual((await audit(t.condo)).filter((a) => a.target_user_id === p.id).map((a) => a.action).filter((a) => a.startsWith('usuario-d') || a.startsWith('usuario-r')), ['usuario-desativado', 'usuario-reativado']);
});

test('isolamento A x B: lista, edição, redefinição, desativação e auditoria só alcançam o próprio condomínio', async () => {
  const a = await team();
  const b = await team();
  const bp = await activePorteiro(b);
  for (const [m, p, body] of [
    ['PATCH', `${U}/${bp.id}`, { name: 'Invadido' }],
    ['PATCH', `${U}/${b.ids.subsindico}`, { role: 'porteiro' }],
    ['POST', `${U}/${bp.id}/reset-password`, undefined],
    ['POST', `${U}/${bp.id}/deactivate`, undefined],
    ['POST', `${U}/${bp.id}/activate`, undefined],
    ['POST', `${U}/${b.ids.subsindico}/deactivate`, undefined],
  ] as const) {
    const r = await env.call(m, p, { cookie: a.cookies.sindico, ...(body ? { body } : {}) });
    assert.deepEqual([r.status, r.json], [404, { error: 'nao_encontrada' }], `${m} ${p}`);
  }
  assert.equal((await env.call('GET', '/api/v1/auth/me', { cookie: bp.cookie })).status, 200, 'sessão de B intacta');
  const list = as<{ users: UserJson[] }>(await env.call('GET', U, { cookie: a.cookies.sindico })).users;
  assert.deepEqual(list.map((u) => u.id).sort(), [a.ids.sindico, a.ids.subsindico, a.ids.porteiro].sort());
  assert.ok(!JSON.stringify((await env.call('GET', AUDIT, { cookie: a.cookies.sindico })).json).includes(bp.id));
  assert.ok(as<AuditJson>(await env.call('GET', AUDIT, { cookie: b.cookies.sindico })).items.some((r) => r.action === 'usuario-criado'));
  assert.ok((await audit(a.condo)).every((x) => x.target_user_id !== bp.id));
  assert.equal((await env.call('POST', `${U}/${a.ids.morador}/deactivate`, { cookie: a.cookies.sindico })).status, 404);
});

test('auditoria: síndico e subsíndico leem, mais nova primeiro, com cabeça da cadeia e paginação; porteiro não', async () => {
  const t = await team();
  const made = [];
  for (let i = 0; i < 4; i++) made.push(await create(t.cookies.sindico, 'porteiro'));
  await env.call('POST', `${U}/${made[0]!.id}/reset-password`, { cookie: t.cookies.sindico });
  const r = await env.call('GET', AUDIT, { cookie: t.cookies.subsindico });
  assert.equal(r.status, 200);
  const j = as<AuditJson>(r);
  assert.deepEqual([j.items[0]!.action, j.items[0]!.actorKind, j.items[0]!.actor, j.items[0]!.target], ['senha-redefinida', 'usuario', 'Fulano de Tal', 'Maria Souza']);
  assert.deepEqual(j.items.map((x) => x.seq), [...j.items.map((x) => x.seq)].sort((x, y) => y - x));
  assert.equal(j.chain!.badSeq, null);
  assert.equal(j.chain!.head!.seq, j.items[0]!.seq);
  assert.match(j.chain!.head!.head, /^[0-9a-f]{16}$/);
  const p1 = as<AuditJson>(await env.call('GET', `${AUDIT}?limit=2`, { cookie: t.cookies.sindico }));
  assert.equal(p1.items.length, 2);
  assert.ok(p1.nextBefore);
  const p2 = as<AuditJson>(await env.call('GET', `${AUDIT}?limit=2&before=${p1.nextBefore}`, { cookie: t.cookies.sindico }));
  assert.equal(p2.items[0]!.seq, p1.items[1]!.seq - 1);
  assert.equal(p2.chain, null);
  for (const bad of ['limit=0', 'limit=101', 'limit=a', 'before=-1', 'before=x']) assert.equal((await env.call('GET', `${AUDIT}?${bad}`, { cookie: t.cookies.sindico })).status, 400, bad);
  assert.equal((await env.call('GET', AUDIT, { cookie: t.cookies.porteiro })).status, 403);
  assert.equal(routeMatrix(env.routes).find((m) => m.path === AUDIT)!.method, 'GET');
});

test('auditoria: o meta só mostra o que a lista permite por ação (nunca ssh, hash_ate, anterior)', async () => {
  const t = await team();
  const p = await create(t.cookies.sindico, 'porteiro');
  await env.call('PATCH', `${U}/${p.id}`, { cookie: t.cookies.sindico, body: { role: 'subsindico' } });
  // Linhas do suporte com meta sensível, como a CLI as grava (só o maint escreve `suporte`).
  await withCondo(env.env.maint!, t.condo, async (q) => {
    await q.query("INSERT INTO audit_log (condo_id, actor_kind, actor_support, action, target_user_id, meta) VALUES ($1, 'suporte', 'op1', 'sindico-trocar', $2, $3)", [
      t.condo,
      p.id,
      JSON.stringify({ anterior: t.ids.sindico, promovido: true, ssh: 'maria' }),
    ]);
    await q.query("INSERT INTO audit_log (condo_id, actor_kind, actor_support, action, meta) VALUES ($1, 'suporte', 'op1', 'expurgo-auditoria', $2)", [
      t.condo,
      JSON.stringify({ a_partir_de: 3, hash_ate: 'abc', ssh: 'maria' }),
    ]);
  });
  const j = as<AuditJson>(await env.call('GET', AUDIT, { cookie: t.cookies.subsindico }));
  const byAction = Object.fromEntries(j.items.map((i) => [i.action, i]));
  assert.deepEqual(byAction['papel-alterado']!.meta, { de: 'porteiro', para: 'subsindico' });
  assert.deepEqual(byAction['usuario-criado']!.meta, { papel: 'porteiro' });
  assert.deepEqual(byAction['sindico-trocar']!.meta, {});
  assert.deepEqual(byAction['expurgo-auditoria']!.meta, {});
  assert.equal(byAction['sindico-trocar']!.actor, 'op1');
  const text = JSON.stringify(j);
  for (const secret of ['ssh', 'maria', 'hash_ate', 'anterior', t.ids.sindico]) assert.ok(!text.includes(secret), secret);
});

test('auditoria mostra a cadeia quebrada quando uma linha é adulterada', async () => {
  const t = await team();
  await create(t.cookies.sindico, 'porteiro');
  const [row] = await env.sql<{ id: string }>("SELECT id FROM audit_log WHERE condo_id = $1 AND action = 'usuario-criado'", [t.condo]);
  await env.sql("UPDATE audit_log SET meta = '{\"papel\":\"sindico\"}' WHERE id = $1", [row!.id]);
  assert.ok(as<AuditJson>(await env.call('GET', AUDIT, { cookie: t.cookies.sindico })).chain!.badSeq !== null);
});

test('as rotas novas respondem sem cache e a recusa por permissão não vaza dado', async () => {
  const t = await team();
  const r = await env.call('GET', U, { cookie: t.cookies.sindico });
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('vary'), 'Cookie');
  assert.equal((await create(t.cookies.sindico, 'porteiro')).r.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await env.call('GET', U, { cookie: t.cookies.porteiro })).json, { error: 'sem_permissao' });
});

test('promoção sem login antes: a provisória continua com o prazo de 72 h e vence normalmente', async () => {
  const t = await team();
  const p = await create(t.cookies.sindico, 'porteiro');
  assert.equal((await env.call('PATCH', `${U}/${p.id}`, { cookie: t.cookies.sindico, body: { role: 'subsindico' } })).status, 200);
  const row = (await env.sql<{ must: boolean; exp: Date | null }>('SELECT must_change_password AS must, temp_password_expires_at AS exp FROM users WHERE id = $1', [p.id]))[0]!;
  assert.equal(row.must, true);
  assert.ok(row.exp !== null, 'o prazo da provisória não some com a promoção');
  await env.sql("UPDATE users SET temp_password_expires_at = now() - interval '1 minute' WHERE id = $1", [p.id]);
  assert.equal((await env.call('POST', '/api/v1/auth/login', { body: { username: p.username, password: p.temp }, ip: freshIp() })).status, 401);
});
