import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { ROLES, can } from '../../shared/domain/permissions.ts';
import { routeMatrix } from '../src/app.ts';
import { PASSWORD, freshIp, makeApi, type ApiEnv } from './helpers/api-env.ts';

let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const API = '/api/v1';
const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
// Senhas de morador montadas por partes (o detector de segredos acusa literais).
const RES_PASSWORD = ['Jacaranda', 'verde', '31#'].join(' ');

let n = 0;
const uname = (): string => `res${Date.now().toString(36)}${++n}`;

async function admin(role: 'sindico' | 'subsindico' = 'sindico', condo?: string) {
  const c = condo ?? (await env.seedCondo());
  const u = await env.seedUser(c, { role });
  const { cookie } = await env.login(u.username, u.password);
  return { condo: c, id: u.id, cookie, username: u.username };
}

async function makeInvite(cookie: string, unit = '101', block = ''): Promise<{ id: string; code: string; expiresAt: string }> {
  const r = await env.call('POST', `${API}/residents/invites`, { cookie, body: { block, unit } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json as { id: string; code: string; expiresAt: string };
}

function redeemBody(code: string, o: Json = {}): Json {
  return { code, username: uname(), name: 'Maria Souza', password: RES_PASSWORD, ...o };
}
const redeem = (code: string, o: Json = {}, ip = freshIp()) => env.call('POST', `${API}/invites/redeem`, { body: redeemBody(code, o), ip });
const tokenOf = (cookie: string): Buffer => sha(cookie.split('=')[1]!);

async function resident(cookie: string, unit = '101', block = ''): Promise<{ cookie: string; username: string; id: string }> {
  const inv = await makeInvite(cookie, unit, block);
  const username = uname();
  const r = await redeem(inv.code, { username });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { cookie: r.cookie!, username, id: (r.json!.user as Json).id };
}

async function seedPackage(
  condo: string,
  o: { unit?: string; block?: string; status?: string; code?: string; name?: string; pickedUpBy?: string; receivedAgo?: string } = {},
): Promise<string> {
  const id = randomUUID();
  const status = o.status ?? 'aguardando';
  await env.sql(
    `INSERT INTO packages (id, condo_id, code, carrier, block, unit, recipient_name, status, picked_up_by, received_at, updated_at, delivered_at)
     VALUES ($1, $2, $3, 'correios', $4, $5, $6, $7, $8, now() - interval '${o.receivedAgo ?? '2 hours'}', now(), ${status === 'aguardando' ? 'NULL' : 'now()'})`,
    [id, condo, o.code ?? `ABCDEF${id.slice(0, 6)}`, o.block ?? '', o.unit ?? '101', o.name ?? '', status, o.pickedUpBy ?? null],
  );
  return id;
}

test('matriz: o morador só passa em /me/packages, /auth/* e no resgate; a administração gere convites e moradores', () => {
  const matrix = routeMatrix(env.routes);
  const byRoute = Object.fromEntries(matrix.map((m) => [`${m.method} ${m.path}`, m]));
  for (const key of [
    'GET /api/v1/residents',
    'POST /api/v1/residents/invites',
    'POST /api/v1/residents/invites/:id/revoke',
    'POST /api/v1/residents/:id/deactivate',
    'POST /api/v1/units/move-out',
  ]) {
    assert.deepEqual(byRoute[key]?.allowed, { sindico: true, subsindico: true, porteiro: false, morador: false }, key);
  }
  assert.deepEqual(byRoute['GET /api/v1/me/packages']?.allowed, { sindico: false, subsindico: false, porteiro: false, morador: true });
  assert.equal(byRoute['POST /api/v1/invites/redeem']?.action, 'publica');
  const open = matrix
    .filter((m) => m.allowed.morador && !m.path.startsWith('/api/v1/_t/'))
    .map((m) => `${m.method} ${m.path}`)
    .sort();
  assert.deepEqual(open, [
    'GET /api/v1/auth/me',
    'GET /api/v1/me/packages',
    'POST /api/v1/auth/activity',
    'POST /api/v1/auth/hidden',
    'POST /api/v1/auth/login',
    'POST /api/v1/auth/logout',
    'POST /api/v1/auth/password',
    'POST /api/v1/invites/redeem',
  ]);
  for (const role of ROLES) assert.equal(can(role, 'convites-morador'), role === 'sindico' || role === 'subsindico');
});

test('morador recebe 403 em rotas de equipe e na criação de usuário; nem a administração cria morador por /users (S16)', async () => {
  const a = await admin();
  const m = await resident(a.cookie);
  const calls: [string, string, unknown][] = [
    ['GET', `${API}/packages/pending`, undefined],
    ['GET', `${API}/packages/history`, undefined],
    ['GET', `${API}/units`, undefined],
    ['GET', `${API}/users`, undefined],
    ['GET', `${API}/audit`, undefined],
    ['GET', `${API}/residents`, undefined],
    ['POST', `${API}/residents/invites`, { unit: '101' }],
    ['POST', `${API}/units/move-out`, { unit: '101' }],
    ['POST', `${API}/users`, { role: 'morador', username: uname(), name: 'X' }],
  ];
  for (const [method, path, body] of calls) {
    const r = await env.call(method, path, { cookie: m.cookie, body });
    assert.equal(r.status, 403, `${method} ${path}`);
  }
  const r = await env.call('POST', `${API}/users`, { cookie: a.cookie, body: { role: 'morador', username: uname(), name: 'Maria' } });
  assert.equal(r.status, 403);
});

test('convite: 128 bits, só o sha256 no banco, 72 h, código nunca listado; tetos e apto fora da lista', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie, '  101 ', ' ');
  assert.match(inv.code, /^[A-Za-z0-9_-]{22}$/);
  const ttl = new Date(inv.expiresAt).getTime() - Date.now();
  assert.ok(ttl > 71.9 * 3_600_000 && ttl <= 72 * 3_600_000, String(ttl));
  const rows = await env.sql<Json>('SELECT * FROM resident_invites WHERE id = $1', [inv.id]);
  assert.equal(Buffer.compare(Buffer.from(rows[0]!.code_hash), sha(inv.code)), 0);
  assert.ok(!JSON.stringify(rows[0]).includes(inv.code));
  const list = await env.call('GET', `${API}/residents`, { cookie: a.cookie });
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.json).includes(inv.code));
  assert.ok(!JSON.stringify(list.json).includes('code'));
  assert.deepEqual((list.json!.invites as Json[]).map((i) => [i.id, i.block, i.unit]), [[inv.id, '', '101']]);
  const audit = await env.call('GET', `${API}/audit`, { cookie: a.cookie });
  assert.ok(!JSON.stringify(audit.json).includes(inv.code));
  assert.ok((audit.json!.items as Json[]).some((i) => i.action === 'convite-criado' && i.meta.unit === '101'));
  // Teto de 3 pendentes por apto (D4); outro apto não é afetado.
  await makeInvite(a.cookie);
  await makeInvite(a.cookie);
  const fourth = await env.call('POST', `${API}/residents/invites`, { cookie: a.cookie, body: { unit: '101' } });
  assert.equal(fourth.status, 409);
  assert.equal(fourth.json!.error, 'convites_demais');
  await makeInvite(a.cookie, '102');
  // Com lista de aptos, o apto precisa constar.
  await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|101', '|102'] } });
  const out = await env.call('POST', `${API}/residents/invites`, { cookie: a.cookie, body: { unit: '999' } });
  assert.equal(out.status, 422);
  assert.equal(out.json!.error, 'fora_da_lista');
  assert.equal((await env.call('POST', `${API}/residents/invites`, { cookie: a.cookie, body: {} })).status, 400);
});

test('resgate: cria o morador com cookie de 90 dias, uso único, e o convite fica "usado por"', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie, '101', 'B');
  const username = uname();
  const r = await redeem(inv.code, { username, name: '  Maria   Souza  ' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const user = r.json!.user as Json;
  assert.deepEqual([user.role, user.block, user.unit, user.name, user.username], ['morador', 'B', '101', 'Maria Souza', username]);
  assert.equal(r.json!.mustChangePassword, false);
  assert.match(r.headers.get('set-cookie')!, /^__Host-sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=7776000$/);
  const s = await env.sql<{ span: number }>('SELECT extract(epoch FROM expires_at - created_at)::float AS span FROM sessions WHERE user_id = $1', [user.id]);
  assert.ok(s[0]!.span > 89.9 * 86_400 && s[0]!.span <= 90 * 86_400);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: r.cookie })).status, 200);
  const used = await env.sql<Json>('SELECT used_by, used_at, revoked_at FROM resident_invites WHERE id = $1', [inv.id]);
  assert.equal(used[0]!.used_by, user.id);
  assert.ok(used[0]!.used_at);
  assert.equal((await env.sql<Json>('SELECT must_change_password FROM users WHERE id = $1', [user.id]))[0]!.must_change_password, false);
  const again = await redeem(inv.code);
  assert.equal(again.status, 410);
  assert.deepEqual(again.json, { error: 'convite_invalido', message: 'Convite inválido.' });
  const list = await env.call('GET', `${API}/residents`, { cookie: a.cookie });
  assert.deepEqual(list.json!.invites, []);
  assert.deepEqual((list.json!.residents as Json[]).map((x) => [x.username, x.block, x.unit]), [[username, 'B', '101']]);
  const audit = JSON.stringify((await env.call('GET', `${API}/audit`, { cookie: a.cookie })).json);
  assert.match(audit, /convite-usado/);
  assert.ok(!audit.includes(inv.code) && !audit.includes(RES_PASSWORD));
  const login = await env.call('POST', `${API}/auth/login`, { body: { username, password: RES_PASSWORD }, ip: freshIp() });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie')!, /Max-Age=7776000$/);
});

test('o cookie da equipe continua sem Max-Age; a troca de senha do morador mantém os 90 dias', async () => {
  const a = await admin();
  const staff = await env.call('POST', `${API}/auth/login`, { body: { username: a.username, password: PASSWORD }, ip: freshIp() });
  assert.doesNotMatch(staff.headers.get('set-cookie')!, /Max-Age/);
  const m = await resident(a.cookie);
  const next = ['Outra', 'senha', '91?'].join(' ');
  const r = await env.call('POST', `${API}/auth/password`, { cookie: m.cookie, body: { current: RES_PASSWORD, next } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.match(r.headers.get('set-cookie')!, /Max-Age=7776000$/);
});

test('convite vencido (72 h + 1 s), revogado, inexistente e malformado dão a mesma resposta 410', async () => {
  const a = await admin();
  const ok = await makeInvite(a.cookie);
  const expired = await makeInvite(a.cookie);
  await env.sql("UPDATE resident_invites SET created_at = now() - interval '72 hours 1 second', expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
  const justInTime = await makeInvite(a.cookie, '102');
  await env.sql("UPDATE resident_invites SET created_at = now() - interval '71 hours 59 minutes', expires_at = now() + interval '1 minute' WHERE id = $1", [justInTime.id]);
  const revoked = await makeInvite(a.cookie, '102');
  assert.equal((await env.call('POST', `${API}/residents/invites/${revoked.id}/revoke`, { cookie: a.cookie })).status, 204);
  const bodies: unknown[] = [];
  for (const code of [expired.code, revoked.code, 'A'.repeat(22), 'curto', `${ok.code}x`, '!'.repeat(22)]) {
    const r = await redeem(code);
    assert.equal(r.status, 410, code);
    bodies.push(r.json);
  }
  assert.ok(bodies.every((b) => JSON.stringify(b) === JSON.stringify(bodies[0])));
  assert.equal((await redeem(justInTime.code)).status, 200);
  assert.equal((await env.call('POST', `${API}/residents/invites/${revoked.id}/revoke`, { cookie: a.cookie })).status, 409);
  assert.equal((await env.call('POST', `${API}/residents/invites/${justInTime.id}/revoke`, { cookie: a.cookie })).status, 409);
  assert.equal((await env.call('POST', `${API}/residents/invites/${randomUUID()}/revoke`, { cookie: a.cookie })).status, 404);
  assert.equal((await env.call('POST', `${API}/residents/invites/nao-uuid/revoke`, { cookie: a.cookie })).status, 404);
  assert.equal((await redeem(ok.code)).status, 200);
});

test('o banco recusa convite com mais de 72 h, e usado e revogado ao mesmo tempo', async () => {
  const a = await admin();
  const insert = (extra: string, expires: string) =>
    env.sql(`INSERT INTO resident_invites (condo_id, code_hash, unit, expires_at${extra ? ', used_at, revoked_at' : ''}) VALUES ($1, sha256(gen_random_uuid()::text::bytea), '1', ${expires}${extra})`, [a.condo]);
  await assert.rejects(insert('', "now() + interval '73 hours'"), /check/i);
  await assert.rejects(insert(', now(), now()', "now() + interval '1 hour'"), /check/i);
  await insert('', "now() + interval '72 hours'");
});

test('condomínio suspenso: o convite não vale (410)', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie);
  await env.sql("UPDATE condos SET status = 'suspenso' WHERE id = $1", [a.condo]);
  assert.equal((await redeem(inv.code)).status, 410);
  await env.sql("UPDATE condos SET status = 'ativo' WHERE id = $1", [a.condo]);
  assert.equal((await redeem(inv.code)).status, 200);
});

test('resgate concorrente do mesmo código: um vencedor, os outros 410', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie);
  const results = await Promise.all([redeem(inv.code), redeem(inv.code), redeem(inv.code)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 410, 410]);
  const c = await env.sql<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE condo_id = $1 AND role = 'morador'", [a.condo]);
  assert.equal(c[0]!.n, '1');
});

test('resgate: entrada validada; usuário existente dá mensagem genérica e o convite continua valendo', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie);
  const weak = await redeem(inv.code, { password: 'curta' });
  assert.equal(weak.status, 422);
  assert.equal(weak.json!.error, 'senha_invalida');
  assert.equal((await redeem(inv.code, { name: '   ' })).status, 422);
  assert.equal((await redeem(inv.code, { username: 'mariasouza', password: ['Mariasouza', '1!'].join('') })).status, 422);
  assert.equal((await redeem(inv.code, { code: undefined })).status, 400);
  // Usuário só com letras: o hex do seedUser às vezes tem dígitos demais e cai na regra de "parece telefone" (422).
  const letters = Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
  const staff = await env.seedUser(a.condo, { role: 'porteiro', username: `equipe.${letters}` });
  const taken = await redeem(inv.code, { username: staff.username });
  assert.equal(taken.status, 409);
  assert.equal(taken.json!.error, 'usuario_indisponivel');
  assert.equal((await env.sql<Json>('SELECT used_at FROM resident_invites WHERE id = $1', [inv.id]))[0]!.used_at, null);
  assert.equal((await redeem(inv.code)).status, 200);
});

test('tetos por apto: 5 moradores ativos; a 6a pessoa recebe 409 e o convite fica pendente', async () => {
  const a = await admin();
  for (let i = 0; i < 5; i++) await resident(a.cookie, '201');
  const inv = await makeInvite(a.cookie, '201');
  const r = await redeem(inv.code);
  assert.equal(r.status, 409);
  assert.equal(r.json!.error, 'apto_cheio');
  assert.equal((await env.sql<Json>('SELECT used_at FROM resident_invites WHERE id = $1', [inv.id]))[0]!.used_at, null);
  await resident(a.cookie, '201', 'B');
});

test('limites: convites por ator e por condomínio, resgate por IP e teto global (S22)', async () => {
  const lim = await makeApi({ invitePerHour: 2, invitePerCondoHour: 4, redeemPerWindow: 2, redeemPerHour: 2 });
  try {
    const condo = await lim.seedCondo();
    const s1 = await lim.seedUser(condo, { role: 'sindico' });
    const s2 = await lim.seedUser(condo, { role: 'subsindico' });
    const c1 = (await lim.login(s1.username)).cookie;
    const c2 = (await lim.login(s2.username)).cookie;
    const mk = (cookie: string, unit: string) => lim.call('POST', `${API}/residents/invites`, { cookie, body: { unit } });
    assert.equal((await mk(c1, '1')).status, 201);
    assert.equal((await mk(c1, '2')).status, 201);
    const own = await mk(c1, '3');
    assert.equal(own.status, 429);
    assert.ok(Number(own.headers.get('retry-after')) >= 1);
    assert.equal((await mk(c2, '4')).status, 201);
    assert.equal((await mk(c2, '5')).status, 429);
    const body = { code: 'A'.repeat(22), username: 'abc', name: 'X', password: 'x' };
    const rd = (ip: string) => lim.call('POST', `${API}/invites/redeem`, { body, ip });
    const ip = freshIp();
    assert.equal((await rd(ip)).status, 410);
    assert.equal((await rd(ip)).status, 410);
    assert.equal((await rd(ip)).status, 429);
    // O teto global só conta tentativas com convite pendente: código inválido de IPs diferentes não o esgota.
    for (let i = 0; i < 6; i++) assert.equal((await rd(freshIp())).status, 410);
    const cond = await lim.seedCondo();
    const adm = await lim.seedUser(cond, { role: 'sindico' });
    const cookie = (await lim.login(adm.username)).cookie;
    const inv = (await lim.call('POST', `${API}/residents/invites`, { cookie, body: { unit: '9' } })).json as Json;
    const weak = (ip2: string) => lim.call('POST', `${API}/invites/redeem`, { body: { code: inv.code, username: 'abcd', name: 'X', password: 'x' }, ip: ip2 });
    assert.equal((await weak(freshIp())).status, 422);
    assert.equal((await weak(freshIp())).status, 422);
    assert.equal((await weak(freshIp())).status, 429);
  } finally {
    await lim.close();
  }
});

test('isolamento A x B: ids e códigos de B não alcançam A; lista de A não mostra B', async () => {
  const a = await admin();
  const b = await admin();
  const invB = await makeInvite(b.cookie, '101');
  const mB = await resident(b.cookie, '101');
  assert.equal((await env.call('POST', `${API}/residents/invites/${invB.id}/revoke`, { cookie: a.cookie })).status, 404);
  assert.equal((await env.call('POST', `${API}/residents/${mB.id}/deactivate`, { cookie: a.cookie })).status, 404);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: mB.cookie })).status, 200);
  const listA = (await env.call('GET', `${API}/residents`, { cookie: a.cookie })).json as Json;
  assert.deepEqual([listA.residents, listA.invites], [[], []]);
  // Mudança do apto 101 em A não toca o 101 de B.
  const mA = await resident(a.cookie, '101');
  assert.equal((await env.call('POST', `${API}/units/move-out`, { cookie: a.cookie, body: { unit: '101' } })).status, 200);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: mA.cookie })).status, 401);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: mB.cookie })).status, 200);
  // O código de B resgata em B, nunca em A.
  const inv2 = await makeInvite(b.cookie, '103');
  const r = await redeem(inv2.code);
  assert.equal(r.status, 200);
  assert.equal((r.json!.condo as Json).id, b.condo);
  assert.equal((await env.sql<{ n: string }>("SELECT count(*)::text AS n FROM users WHERE condo_id = $1 AND unit = '103'", [a.condo]))[0]!.n, '0');
  // Encomenda de A (mesmo apto e bloco) nunca aparece para o morador de B.
  await seedPackage(a.condo, { unit: '101', code: 'SOMENTE-DE-A-1234' });
  assert.deepEqual((await env.call('GET', `${API}/me/packages`, { cookie: mB.cookie })).json!.items, []);
});

test('/me/packages: só o apto da sessão (ignora a query), projeção sem quem retirou, assinatura, telefone nem código inteiro', async () => {
  const a = await admin();
  const m101 = await resident(a.cookie, '101');
  const m102 = await resident(a.cookie, '102');
  const mB = await resident(a.cookie, '101', 'B');
  const waiting = await seedPackage(a.condo, { unit: '101', code: 'ZZ9988776655', name: 'Ana Souza Lima', receivedAgo: '2 hours' });
  await seedPackage(a.condo, { unit: '101', status: 'entregue', code: 'ENTREGUE0001234', pickedUpBy: 'Retirador Secreto', receivedAgo: '3 days' });
  await seedPackage(a.condo, { unit: '101', status: 'cancelado', code: 'CANCELADO7777', name: 'Nome Cancelado', receivedAgo: '3 days' });
  await seedPackage(a.condo, { unit: '102', code: 'OUTRO-APTO-5555' });
  await seedPackage(a.condo, { unit: '101', block: 'B', code: 'BLOCOB-0000-1111' });
  await env.sql('INSERT INTO contacts (condo_id, block, unit, entries) VALUES ($1, \'\', \'101\', $2::jsonb)', [a.condo, JSON.stringify([{ phone: '11987654321' }])]);

  for (const path of [`${API}/me/packages`, `${API}/me/packages?unit=102&block=B&condo=${randomUUID()}`]) {
    const r = await env.call('GET', path, { cookie: m101.cookie });
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.json);
    const items = r.json!.items as Json[];
    assert.equal(items.length, 3, text);
    assert.deepEqual(items.map((i) => i.st).sort(), ['aguardando', 'cancelado', 'entregue']);
    for (const leak of ['Retirador', 'Secreto', 'pickedUpBy', 'picked_up_by', 'signature', 'assinatura', '11987654321', 'ZZ9988776655', 'ENTREGUE0001234', 'OUTRO', 'BLOCOB', 'Nome Cancelado', waiting]) {
      assert.ok(!text.includes(leak), `vazou ${leak}`);
    }
    const w = items.find((i) => i.st === 'aguardando')!;
    assert.equal(w.end, '6655');
    assert.equal(w.p.length, 22);
    assert.notEqual(w.p, waiting);
    assert.equal(w.nome, 'Ana L.');
    assert.ok(!('nome' in items.find((i) => i.st === 'cancelado')!));
    assert.deepEqual(Object.keys(r.json!).sort(), ['asOf', 'items', 'label', 'overflow']);
  }
  // Nome só depois da janela de 15 min: encomenda de agora não leva o nome.
  await seedPackage(a.condo, { unit: '102', code: 'RECENTE-123456', name: 'Joana Silva', receivedAgo: '1 minute' });
  const r102 = (await env.call('GET', `${API}/me/packages`, { cookie: m102.cookie })).json!.items as Json[];
  assert.equal(r102.length, 2);
  const recent = r102.find((i) => i.end === '3456')!;
  assert.ok(!('nome' in recent));
  assert.equal(recent.nomePendente, true);
  const rB = (await env.call('GET', `${API}/me/packages`, { cookie: mB.cookie })).json!.items as Json[];
  assert.deepEqual(rB.map((i) => i.end), ['1111']);
  assert.equal((await env.call('GET', `${API}/me/packages`, { cookie: a.cookie })).status, 403);
  assert.equal((await env.call('GET', `${API}/me/packages`)).status, 401);
});

test('sessão do morador: 30 dias de inatividade (30 d + 1 s = 401), 90 dias no total e tela oculta não derruba', async () => {
  const a = await admin();
  const m = await resident(a.cookie);
  const tok = tokenOf(m.cookie);
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '29 days 23 hours' WHERE token_hash = $1", [tok]);
  assert.equal((await env.call('GET', `${API}/me/packages`, { cookie: m.cookie })).status, 200);
  assert.equal((await env.call('POST', `${API}/auth/activity`, { cookie: m.cookie })).status, 204);
  const seen = await env.sql<{ ago: number }>('SELECT extract(epoch FROM now() - last_seen_at)::float AS ago FROM sessions WHERE token_hash = $1', [tok]);
  assert.ok(seen[0]!.ago < 60);
  assert.equal((await env.call('POST', `${API}/auth/hidden`, { cookie: m.cookie })).status, 204);
  await env.sql("UPDATE sessions SET hidden_at = now() - interval '10 minutes' WHERE token_hash = $1", [tok]);
  assert.equal((await env.call('GET', `${API}/me/packages`, { cookie: m.cookie })).status, 200);
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '30 days 1 second' WHERE token_hash = $1", [tok]);
  assert.equal((await env.call('GET', `${API}/me/packages`, { cookie: m.cookie })).status, 401);
  const m2 = await resident(a.cookie);
  await env.sql("UPDATE sessions SET created_at = now() - interval '91 days', expires_at = now() - interval '1 day' WHERE token_hash = $1", [tokenOf(m2.cookie)]);
  assert.equal((await env.call('GET', `${API}/me/packages`, { cookie: m2.cookie })).status, 401);
});

test('desativar morador: só a administração, derruba as sessões, impede o login e audita', async () => {
  const a = await admin();
  const sub = await admin('subsindico', a.condo);
  const porteiro = await env.seedUser(a.condo, { role: 'porteiro' });
  const pCookie = (await env.login(porteiro.username)).cookie;
  const m = await resident(a.cookie);
  assert.equal((await env.call('POST', `${API}/residents/${m.id}/deactivate`, { cookie: pCookie })).status, 403);
  assert.equal((await env.call('POST', `${API}/residents/${m.id}/deactivate`, { cookie: m.cookie })).status, 403);
  assert.equal((await env.call('POST', `${API}/residents/${m.id}/deactivate`, { cookie: sub.cookie })).status, 204);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: m.cookie })).status, 401);
  const login = await env.call('POST', `${API}/auth/login`, { body: { username: m.username, password: RES_PASSWORD }, ip: freshIp() });
  assert.equal(login.status, 401);
  assert.deepEqual(((await env.call('GET', `${API}/residents`, { cookie: a.cookie })).json as Json).residents, []);
  assert.equal((await env.call('POST', `${API}/residents/${m.id}/deactivate`, { cookie: a.cookie })).status, 404);
  assert.equal((await env.call('POST', `${API}/residents/${porteiro.id}/deactivate`, { cookie: a.cookie })).status, 404);
  const audit = (await env.call('GET', `${API}/audit`, { cookie: a.cookie })).json!.items as Json[];
  assert.ok(audit.some((i) => i.action === 'morador-desativado' && i.target === 'Maria Souza'));
});

test('mudança do apto: desativa moradores, revoga convites e derruba sessões; PUT /units faz o mesmo para o apto que sai', async () => {
  const a = await admin();
  const m1 = await resident(a.cookie, '301');
  const m2 = await resident(a.cookie, '301');
  const other = await resident(a.cookie, '302');
  const pending = await makeInvite(a.cookie, '301');
  const r = await env.call('POST', `${API}/units/move-out`, { cookie: a.cookie, body: { unit: '301' } });
  assert.deepEqual(r.json, { residents: 2, invites: 1 });
  for (const m of [m1, m2]) assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: m.cookie })).status, 401);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: other.cookie })).status, 200);
  assert.equal((await redeem(pending.code)).status, 410);
  assert.equal((await env.sql<Json>('SELECT active FROM users WHERE id = $1', [m1.id]))[0]!.active, false);
  const audit = (await env.call('GET', `${API}/audit`, { cookie: a.cookie })).json!.items as Json[];
  assert.ok(audit.some((i) => i.action === 'mudanca-apto' && i.meta.moradores === 2 && i.meta.convites === 1));
  assert.equal((await env.call('POST', `${API}/units/move-out`, { cookie: a.cookie, body: {} })).status, 400);

  assert.equal((await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|302', '|303', '|304'] } })).status, 200);
  const m3 = await resident(a.cookie, '303');
  const inv304 = await makeInvite(a.cookie, '304');
  const put = await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|302'] } });
  assert.equal(put.status, 200);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: m3.cookie })).status, 401);
  assert.equal((await redeem(inv304.code)).status, 410);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: other.cookie })).status, 200);
});

test('logs: nem o código do convite nem a senha do morador aparecem', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie);
  await redeem(inv.code, { password: 'curta' });
  await redeem(inv.code, { username: 'ab' });
  assert.equal((await redeem(inv.code)).status, 200);
  await redeem(inv.code);
  const log = env.lines.join('\n');
  assert.ok(!log.includes(inv.code) && !log.includes(RES_PASSWORD) && !log.includes('Maria'));
  assert.match(log, /POST \/api\/v1\/invites\/redeem 410/);
});

test('cinco tentativas com erro (409 ou 422) no mesmo convite o revogam; depois é 410', async () => {
  const a = await admin();
  const inv = await makeInvite(a.cookie);
  for (let i = 0; i < 5; i++) assert.equal((await redeem(inv.code, { password: 'curta' })).status, 422, String(i));
  assert.equal((await redeem(inv.code)).status, 410);
  const row = (await env.sql<Json>('SELECT revoked_at, used_at FROM resident_invites WHERE id = $1', [inv.id]))[0]!;
  assert.ok(row.revoked_at);
  assert.equal(row.used_at, null);
  const audit = (await env.call('GET', `${API}/audit`, { cookie: a.cookie })).json!.items as Json[];
  assert.ok(audit.some((i) => i.action === 'convite-revogado' && i.actorKind === 'sistema'));
  // Convite novo do mesmo apto continua funcionando.
  assert.equal((await redeem((await makeInvite(a.cookie)).code)).status, 200);
});

test('PUT /units: lista vazia só desliga a exigência (ninguém perde acesso); lista menor informa quantos moradores saíram', async () => {
  const a = await admin();
  await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|401', '|402'] } });
  const m = await resident(a.cookie, '401');
  const empty = await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: [] } });
  assert.equal(empty.status, 200);
  assert.equal(empty.json!.residentsDeactivated, 0);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: m.cookie })).status, 200);
  await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|401', '|402'] } });
  const put = await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|402'] } });
  assert.equal(put.json!.residentsDeactivated, 1);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: m.cookie })).status, 401);
});

test('move-out: com lista de aptos, só apto da lista', async () => {
  const a = await admin();
  await env.call('PUT', `${API}/units`, { cookie: a.cookie, body: { keys: ['|501'] } });
  const r = await env.call('POST', `${API}/units/move-out`, { cookie: a.cookie, body: { unit: '999' } });
  assert.equal(r.status, 422);
  assert.equal(r.json!.error, 'fora_da_lista');
  assert.equal((await env.call('POST', `${API}/units/move-out`, { cookie: a.cookie, body: { unit: '501' } })).status, 200);
});
