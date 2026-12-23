import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sha256 } from '../src/util.ts';
import { freshIp, makeApi, ORIGIN, PASSWORD, type ApiEnv } from './helpers/api-env.ts';

const API = '/api/v1';
const NEW_PASSWORD = 'Violeta rosa 77?';
const ADMIN_NEW_PASSWORD = 'Violeta rosa 77?!';

let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

const auditActions = (condoId: string): Promise<string[]> =>
  env.central.withCondo(condoId, async (q) => (await q.query<{ action: string }>('SELECT action FROM audit_log ORDER BY seq')).rows.map((r) => r.action));

const sessionRow = async (cookie: string) =>
  (await env.sql<{ last_seen_at: Date; expires_at: Date; created_at: Date }>('SELECT last_seen_at, expires_at, created_at FROM sessions WHERE token_hash = $1', [sha256(cookie.split('=')[1]!)]))[0]!;

// ---------------------------------------------------------------------------------------------------------------- login

test('login ok: cookie __Host-sid com os atributos, só o sha256 no banco, corpo sem segredo', async () => {
  const condo = await env.seedCondo({ name: 'Edifício Aurora' });
  const u = await env.seedUser(condo, { role: 'porteiro' });
  const r = await env.call('POST', `${API}/auth/login`, { body: { username: u.username.toUpperCase(), password: u.password }, ip: freshIp() });
  assert.equal(r.status, 200);
  const set = r.headers.get('set-cookie')!;
  assert.match(set, /^__Host-sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  assert.ok(!/Domain=/i.test(set));
  assert.deepEqual(r.json, {
    user: { id: u.id, username: u.username, name: 'Fulano de Tal', role: 'porteiro', block: null, unit: null },
    condo: { id: condo, name: 'Edifício Aurora' },
    mustChangePassword: false,
    autoLockMinutes: 5,
  });
  const token = r.cookie!.split('=')[1]!;
  const rows = await env.sql<{ token_hash: Buffer }>('SELECT token_hash FROM sessions WHERE user_id = $1', [u.id]);
  assert.equal(rows.length, 1);
  assert.deepEqual(Buffer.from(rows[0]!.token_hash), sha256(token));
  assert.ok(!JSON.stringify(r.json).includes('hash'));
  const me = await env.call('GET', `${API}/auth/me`, { cookie: r.cookie });
  assert.equal(me.status, 200);
  assert.equal((me.json!.user as { username: string }).username, u.username);
});

test('API: Cache-Control no-store e Vary: Cookie (S21); sem sessão, 401', async () => {
  const anon = await env.call('GET', `${API}/auth/me`);
  assert.equal(anon.status, 401);
  assert.deepEqual(anon.json, { error: 'nao_autenticado' });
  assert.equal(anon.headers.get('cache-control'), 'no-store');
  assert.equal(anon.headers.get('vary'), 'Cookie');
  const u = await env.seedUser(await env.seedCondo());
  const { cookie } = await env.login(u.username);
  const me = await env.call('GET', `${API}/auth/me`, { cookie });
  assert.equal(me.headers.get('cache-control'), 'no-store');
  assert.equal(me.headers.get('vary'), 'Cookie');
  // Cookie com lixo ou de outro nome não autentica.
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: '__Host-sid=abc' })).status, 401);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: cookie.replace('__Host-sid', 'sid') })).status, 401);
});

test('login errado e usuário inexistente: mesmo status, mesmo corpo, mesmos cabeçalhos', async () => {
  const u = await env.seedUser(await env.seedCondo());
  const wrong = await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: 'Errada senha 1!' }, ip: freshIp() });
  const ghost = await env.call('POST', `${API}/auth/login`, { body: { username: 'ninguem.assim', password: 'Errada senha 1!' }, ip: freshIp() });
  assert.equal(wrong.status, 401);
  assert.equal(ghost.status, 401);
  assert.deepEqual(wrong.json, ghost.json);
  assert.deepEqual(wrong.json, { error: 'credenciais_invalidas' });
  for (const h of ['content-type', 'cache-control', 'vary', 'retry-after', 'set-cookie']) assert.equal(wrong.headers.get(h), ghost.headers.get(h), h);
});

test('bloqueio por (conta, prefixo): 5 erros travam, o scrypt não roda, outro prefixo entra, o acerto zera só o próprio par', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo);
  const ipA = freshIp();
  const ipB = freshIp();
  const bad = (ip: string) => env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: 'Errada senha 1!' }, ip });
  for (let i = 0; i < 4; i++) assert.equal((await bad(ipA)).status, 401);
  const fifth = await bad(ipA);
  assert.equal(fifth.status, 429);
  assert.equal(fifth.json!.error, 'muitas_tentativas');
  assert.ok(Number(fifth.headers.get('retry-after')) >= 1);
  // Travado: nem a senha certa entra, e o scrypt não é chamado (S5).
  const before = env.probe.derives;
  const locked = await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: u.password }, ip: ipA });
  assert.equal(locked.status, 429);
  assert.equal(env.probe.derives, before, 'bloqueado não gasta CPU');
  // Outro prefixo de IP não é atingido: um atacante não tranca o síndico em outra rede.
  await bad(ipB);
  await bad(ipB);
  assert.equal((await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: u.password }, ip: ipB })).status, 200);
  // O acerto em B zerou só o par (conta, B): o par (conta, A) continua travado.
  const rows = await env.sql<{ ip_prefix: string }>('SELECT ip_prefix FROM login_failures WHERE username = $1', [u.username]);
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.ip_prefix, /^10\.\d+\.\d+\.0\/24$/);
  assert.equal((await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: u.password }, ip: ipA })).status, 429);
});

test('usuário inexistente usa o mesmo caminho: trava com o mesmo status e Retry-After, sem rodar scrypt travado', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo);
  const ipReal = freshIp();
  const ipGhost = freshIp();
  const attempt = (name: string, ip: string) => env.call('POST', `${API}/auth/login`, { body: { username: name, password: 'Errada senha 1!' }, ip });
  const real: Awaited<ReturnType<typeof attempt>>[] = [];
  const ghost: Awaited<ReturnType<typeof attempt>>[] = [];
  for (let i = 0; i < 6; i++) {
    real.push(await attempt(u.username, ipReal));
    ghost.push(await attempt('fantasma.sumido', ipGhost));
  }
  assert.deepEqual(real.map((r) => r.status), [401, 401, 401, 401, 429, 429]);
  assert.deepEqual(ghost.map((r) => r.status), real.map((r) => r.status));
  assert.deepEqual(ghost.map((r) => r.json), real.map((r) => r.json));
  assert.equal(ghost[4]!.headers.get('retry-after'), real[4]!.headers.get('retry-after'));
  const before = env.probe.derives;
  await attempt('fantasma.sumido', ipGhost);
  assert.equal(env.probe.derives, before);
});

test('teto por conta (100 erros/h somando prefixos): grava login-ataque uma vez e não tranca ninguém', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo);
  await env.sql("INSERT INTO login_failures (username, ip_prefix, failures) VALUES ($1, 'v6/64:x:1', 60), ($1, 'v6/64:x:2', 39)", [u.username]);
  const ip = freshIp();
  const bad = () => env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: 'Errada senha 1!' }, ip });
  assert.equal((await bad()).status, 401);
  // O alerta é gravado depois da resposta (fora do caminho medido): espera aparecer.
  for (let i = 0; i < 50 && (await auditActions(condo)).length === 0; i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual(await auditActions(condo), ['login-ataque']);
  assert.equal((await bad()).status, 401);
  await new Promise((ok) => setTimeout(ok, 100));
  assert.deepEqual(await auditActions(condo), ['login-ataque'], 'um alerta por conta por hora');
  // Não tranca: a senha certa, deste prefixo, ainda entra.
  assert.equal((await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: u.password }, ip })).status, 200);
});

test('login de conta desativada ou provisória vencida: recusa genérica; suspenso: 403 só com a senha certa', async () => {
  const condo = await env.seedCondo();
  const off = await env.seedUser(condo, { active: false });
  const expired = await env.seedUser(condo, { mustChange: true, tempExpiresAt: new Date(Date.now() - 3_600_000) });
  for (const u of [off, expired]) {
    const r = await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: u.password }, ip: freshIp() });
    assert.equal(r.status, 401, u.username);
    assert.deepEqual(r.json, { error: 'credenciais_invalidas' });
  }
  const suspended = await env.seedCondo({ status: 'suspenso' });
  const s = await env.seedUser(suspended);
  const ok = await env.call('POST', `${API}/auth/login`, { body: { username: s.username, password: s.password }, ip: freshIp() });
  assert.equal(ok.status, 403);
  assert.deepEqual(ok.json, { error: 'condominio_suspenso' });
  const wrong = await env.call('POST', `${API}/auth/login`, { body: { username: s.username, password: 'Errada senha 1!' }, ip: freshIp() });
  assert.equal(wrong.status, 401, 'sem oráculo: senha errada não revela o condomínio suspenso');
  assert.equal((await env.sql('SELECT 1 FROM sessions WHERE user_id = $1', [s.id])).length, 0);
});

test('entrada inválida do login: 400 sem gastar scrypt', async () => {
  const before = env.probe.derives;
  for (const body of [{}, { username: 'a' }, { username: 'a.b.c', password: 1 }, { username: 'x'.repeat(65), password: 'x' }, { username: 'abc', password: 'x'.repeat(300) }, []]) {
    const r = await env.call('POST', `${API}/auth/login`, { body, ip: freshIp() });
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await env.call('POST', `${API}/auth/login`, { body: '{nao-json', ip: freshIp() })).status, 400);
  assert.equal(env.probe.derives, before);
});

// -------------------------------------------------------------------------------------------------------------- sessão

test('inatividade vale no servidor mesmo com polling de GET (S3); só a atividade renova', async () => {
  const condo = await env.seedCondo({ autoLockMinutes: 2 });
  const u = await env.seedUser(condo);
  const { cookie } = await env.login(u.username);
  const hash = sha256(cookie.split('=')[1]!);
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '90 seconds' WHERE token_hash = $1", [hash]);
  const t0 = (await sessionRow(cookie)).last_seen_at.getTime();
  // Polling contínuo de GET: não renova.
  for (let i = 0; i < 3; i++) assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 200);
  assert.equal((await sessionRow(cookie)).last_seen_at.getTime(), t0, 'GET não renova a inatividade');
  assert.equal((await env.call('GET', `${API}/_t/pending`, { cookie })).status, 200);
  assert.equal((await sessionRow(cookie)).last_seen_at.getTime(), t0);
  // Passou do limite do condomínio (2 min), apesar do polling: 401.
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '3 minutes' WHERE token_hash = $1", [hash]);
  const expired = await env.call('GET', `${API}/auth/me`, { cookie });
  assert.equal(expired.status, 401);
  assert.deepEqual(expired.json, { error: 'nao_autenticado' });
  // Atividade renova (POST /auth/activity) e uma gravação também.
  const { cookie: c2 } = await env.login(u.username);
  const h2 = sha256(c2.split('=')[1]!);
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '90 seconds' WHERE token_hash = $1", [h2]);
  const stale = (await sessionRow(c2)).last_seen_at.getTime();
  assert.equal((await env.call('POST', `${API}/auth/activity`, { cookie: c2 })).status, 204);
  const renewed = (await sessionRow(c2)).last_seen_at.getTime();
  assert.ok(renewed > stale + 60_000, 'activity renovou');
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '90 seconds' WHERE token_hash = $1", [h2]);
  assert.equal((await env.call('POST', `${API}/_t/write`, { cookie: c2 })).status, 204);
  assert.ok((await sessionRow(c2)).last_seen_at.getTime() > stale + 60_000, 'gravação renovou');
  // Vencida, nem a atividade a ressuscita.
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '3 minutes' WHERE token_hash = $1", [h2]);
  assert.equal((await env.call('POST', `${API}/auth/activity`, { cookie: c2 })).status, 401);
});

test('limite absoluto de 12 h: gravado na sessão e aplicado no servidor', async () => {
  const u = await env.seedUser(await env.seedCondo({ autoLockMinutes: 30 }));
  const { cookie } = await env.login(u.username);
  const row = await sessionRow(cookie);
  assert.ok(row.expires_at.getTime() - row.created_at.getTime() <= 12 * 3_600_000);
  assert.ok(row.expires_at.getTime() - row.created_at.getTime() > 11 * 3_600_000);
  await env.sql("UPDATE sessions SET created_at = now() - interval '13 hours', expires_at = now() - interval '1 hour' WHERE token_hash = $1", [sha256(cookie.split('=')[1]!)]);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 401);
  assert.equal((await env.call('POST', `${API}/auth/activity`, { cookie })).status, 401);
});

test('no máximo 5 sessões por usuário: a 6ª derruba a 1ª', async () => {
  const u = await env.seedUser(await env.seedCondo());
  const cookies: string[] = [];
  for (let i = 0; i < 6; i++) cookies.push((await env.login(u.username)).cookie);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: cookies[0] })).status, 401);
  for (const c of cookies.slice(1)) assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: c })).status, 200);
});

test('login apaga a sessão do cookie apresentado e gera token novo (S14)', async () => {
  const u = await env.seedUser(await env.seedCondo());
  const first = (await env.login(u.username)).cookie;
  const second = (await env.login(u.username, u.password, freshIp(), first)).cookie;
  assert.notEqual(second, first);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: first })).status, 401);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: second })).status, 200);
  assert.equal((await env.sql('SELECT 1 FROM sessions WHERE user_id = $1', [u.id])).length, 1);
});

test('logout: apaga a sessão, limpa o cookie e responde Clear-Site-Data "cache"', async () => {
  const u = await env.seedUser(await env.seedCondo());
  const { cookie } = await env.login(u.username);
  const r = await env.call('POST', `${API}/auth/logout`, { cookie });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('clear-site-data'), '"cache"');
  assert.match(r.headers.get('set-cookie')!, /^__Host-sid=; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=0$/);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 401);
  // Sem sessão (ou vencida), o logout ainda limpa o cookie do navegador.
  const again = await env.call('POST', `${API}/auth/logout`, { cookie });
  assert.equal(again.status, 204);
  assert.equal(again.headers.get('clear-site-data'), '"cache"');
});

test('condomínio suspenso derruba o acesso das sessões existentes (403) e conta desativada cai (401)', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo);
  const other = await env.seedUser(condo);
  const { cookie } = await env.login(u.username);
  const { cookie: cookie2 } = await env.login(other.username);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 200);
  await env.sql("UPDATE condos SET status = 'suspenso' WHERE id = $1", [condo]);
  const r = await env.call('GET', `${API}/auth/me`, { cookie });
  assert.equal(r.status, 403);
  assert.deepEqual(r.json, { error: 'condominio_suspenso' });
  assert.equal((await env.call('GET', `${API}/_t/pending`, { cookie })).status, 403);
  // Mesmo suspenso, dá para sair.
  assert.equal((await env.call('POST', `${API}/auth/logout`, { cookie })).status, 204);
  await env.sql("UPDATE condos SET status = 'ativo' WHERE id = $1", [condo]);
  await env.sql('UPDATE users SET active = false WHERE id = $1', [other.id]);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: cookie2 })).status, 401);
});

// ----------------------------------------------------------------------------------------------------------------- senha

test('troca de senha: token novo, as outras sessões caem, a senha antiga deixa de valer, auditoria', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo, { role: 'porteiro' });
  const a = (await env.login(u.username)).cookie;
  const b = (await env.login(u.username)).cookie;
  const r = await env.call('POST', `${API}/auth/password`, { cookie: a, body: { current: PASSWORD, next: NEW_PASSWORD }, ip: freshIp() });
  assert.equal(r.status, 200);
  assert.ok(r.cookie && r.cookie !== a && r.cookie !== b, 'cookie novo');
  assert.equal(r.json!.mustChangePassword, false);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: a })).status, 401, 'o token velho morre');
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: b })).status, 401, 'as outras sessões caem');
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: r.cookie })).status, 200);
  assert.equal((await env.sql('SELECT 1 FROM sessions WHERE user_id = $1', [u.id])).length, 1);
  assert.equal((await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: PASSWORD }, ip: freshIp() })).status, 401);
  assert.equal((await env.call('POST', `${API}/auth/login`, { body: { username: u.username, password: NEW_PASSWORD }, ip: freshIp() })).status, 200);
  assert.deepEqual(await auditActions(condo), ['senha-trocada']);
  // O limite absoluto da sessão vem da anterior: trocar a senha não estende as 12 h.
  const old = (await sessionRow(r.cookie)).expires_at.getTime();
  assert.ok(old <= Date.now() + 12 * 3_600_000);
});

test('troca de senha: senha atual errada (403), regras da senha nova (422) e limite de tentativas', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo, { role: 'porteiro', username: 'joana.porta' });
  const { cookie } = await env.login(u.username);
  const change = (body: unknown, ip = freshIp()) => env.call('POST', `${API}/auth/password`, { cookie, body, ip });
  const wrong = await change({ current: 'Errada senha 1!', next: NEW_PASSWORD });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json!.error, 'senha_atual_incorreta');
  const cases: [string, string][] = [
    [PASSWORD, 'igual à atual'],
    ['curta1!', 'curta'],
    ['semnumeroaqui!A', 'sem número'],
    ['Joana.porta 55!', 'contém o usuário'],
    ['Aaaaaaaa1!', 'fácil'],
  ];
  for (const [next, why] of cases) {
    const r = await change({ current: PASSWORD, next });
    assert.equal(r.status, 422, why);
    assert.equal(r.json!.error, 'senha_invalida', why);
    assert.equal(typeof r.json!.message, 'string');
  }
  assert.equal((await change({ current: PASSWORD })).status, 400);
  // Síndico e subsíndico: 12+ caracteres.
  const admin = await env.seedUser(condo, { role: 'sindico' });
  const adminCookie = (await env.login(admin.username)).cookie;
  const short = await env.call('POST', `${API}/auth/password`, { cookie: adminCookie, body: { current: PASSWORD, next: 'Violeta 7!' }, ip: freshIp() });
  assert.equal(short.status, 422);
  const okAdmin = await env.call('POST', `${API}/auth/password`, { cookie: adminCookie, body: { current: PASSWORD, next: ADMIN_NEW_PASSWORD }, ip: freshIp() });
  assert.equal(okAdmin.status, 200);
});

test('troca de senha tem limite por conta (S22)', async () => {
  const e = await makeApi({ passwordPerWindow: 3 });
  try {
    const u = await e.seedUser(await e.seedCondo());
    const { cookie } = await e.login(u.username);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await e.call('POST', `${API}/auth/password`, { cookie, body: { current: 'Errada senha 1!', next: NEW_PASSWORD }, ip: freshIp() })).status);
    assert.deepEqual(codes, [403, 403, 403, 429, 429]);
  } finally {
    await e.close();
  }
});

test('must_change_password (S7): só me, password e logout passam; senha nova ≠ provisória; primeiro acesso auditado', async () => {
  const condo = await env.seedCondo();
  const temp = 'Provisoria#Lago7';
  const u = await env.seedUser(condo, { role: 'porteiro', password: temp, mustChange: true, tempExpiresAt: new Date(Date.now() + 72 * 3_600_000) });
  const { res, cookie } = await env.login(u.username, temp);
  assert.equal(res.json!.mustChangePassword, true);
  assert.deepEqual(await auditActions(condo), ['primeiro-acesso']);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie })).status, 200);
  for (const [m, p] of [['GET', '/_t/pending'], ['POST', '/_t/write'], ['POST', '/auth/activity']] as const) {
    const r = await env.call(m, `${API}${p}`, { cookie });
    assert.equal(r.status, 403, `${m} ${p}`);
    assert.deepEqual(r.json, { error: 'troque_a_senha' });
  }
  const same = await env.call('POST', `${API}/auth/password`, { cookie, body: { current: temp, next: temp }, ip: freshIp() });
  assert.equal(same.status, 422);
  const ok = await env.call('POST', `${API}/auth/password`, { cookie, body: { current: temp, next: NEW_PASSWORD }, ip: freshIp() });
  assert.equal(ok.status, 200);
  assert.equal(ok.json!.mustChangePassword, false);
  assert.equal((await env.call('GET', `${API}/_t/pending`, { cookie: ok.cookie })).status, 200);
  assert.equal((await env.sql<{ must_change_password: boolean; temp_password_expires_at: Date | null }>('SELECT must_change_password, temp_password_expires_at FROM users WHERE id = $1', [u.id]))[0]!.temp_password_expires_at, null);
  // Quem tem must_change ainda sai.
  const again = await env.seedUser(condo, { password: temp, mustChange: true, tempExpiresAt: new Date(Date.now() + 3_600_000) });
  const c2 = (await env.login(again.username, temp)).cookie;
  assert.equal((await env.call('POST', `${API}/auth/logout`, { cookie: c2 })).status, 204);
});

// ------------------------------------------------------------------------------------------------------------ CSRF e 415

test('CSRF (S8): Origin de fora, sem Origin e sem Sec-Fetch-Site, e Origin null dão 403 — inclusive no login', async () => {
  const u = await env.seedUser(await env.seedCondo());
  const body = { username: u.username, password: u.password };
  const login = (o: Parameters<typeof env.call>[2]) => env.call('POST', `${API}/auth/login`, { body, ip: freshIp(), ...o });
  for (const origin of ['https://evil.example', 'null', `${ORIGIN}.evil.com`, 'http://portaria.teste', `${ORIGIN}/`]) {
    const r = await login({ origin });
    assert.equal(r.status, 403, origin);
    assert.deepEqual(r.json, { error: 'origem_invalida' });
  }
  assert.equal((await login({ origin: null })).status, 403, 'sem Origin e sem Sec-Fetch-Site');
  assert.equal((await login({ origin: null, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await login({ origin: null, headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await login({ origin: null, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200, 'sem Origin, só same-origin');
  // Origin errado vale mesmo com Sec-Fetch-Site same-origin.
  assert.equal((await login({ origin: 'https://evil.example', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 403);
  // Os outros métodos que gravam.
  const { cookie } = await env.login(u.username);
  for (const p of ['/auth/logout', '/auth/activity', '/auth/password']) {
    assert.equal((await env.call('POST', `${API}${p}`, { cookie, origin: 'https://evil.example' })).status, 403, p);
    assert.equal((await env.call('POST', `${API}${p}`, { cookie, origin: null })).status, 403, p);
  }
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie, origin: null })).status, 200, 'GET não exige Origin');
});

test('media type exato application/json (S8): outros dão 415', async () => {
  const u = await env.seedCondo().then((c) => env.seedUser(c));
  const body = JSON.stringify({ username: u.username, password: u.password });
  const login = (contentType: string | null) => env.call('POST', `${API}/auth/login`, { body, contentType, ip: freshIp() });
  for (const ct of ['application/json-x', 'text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', 'application/jsonx', 'application/json; charset=latin1', 'application/json, text/plain', null]) {
    const r = await login(ct);
    assert.equal(r.status, 415, String(ct));
    assert.deepEqual(r.json, { error: 'tipo_nao_suportado' });
  }
  assert.equal((await login('application/json')).status, 200);
  assert.equal((await login('application/json; charset=utf-8')).status, 200);
  assert.equal((await login('Application/JSON;charset=UTF-8')).status, 200);
  // Sem corpo, um Content-Type que não é JSON também é recusado.
  assert.equal((await env.call('POST', `${API}/auth/logout`, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
});

// ----------------------------------------------------------------------------------------------- isolamento e vazamento

test('isolamento entre condomínios: a sessão só enxerga o condomínio dela (RLS)', async () => {
  const a = await env.seedCondo({ name: 'Condomínio A' });
  const b = await env.seedCondo({ name: 'Condomínio B' });
  const sa = await env.seedUser(a, { role: 'sindico', username: 'sindica.alfa' });
  await env.seedUser(a, { username: 'porteiro.alfa' });
  const sb = await env.seedUser(b, { role: 'sindico', username: 'sindico.beta' });
  await env.seedUser(b, { username: 'porteiro.beta' });
  const ca = (await env.login(sa.username)).cookie;
  const cb = (await env.login(sb.username)).cookie;
  const la = await env.call('GET', `${API}/_t/users`, { cookie: ca });
  const lb = await env.call('GET', `${API}/_t/users`, { cookie: cb });
  assert.deepEqual(la.json, { usernames: ['porteiro.alfa', 'sindica.alfa'] });
  assert.deepEqual(lb.json, { usernames: ['porteiro.beta', 'sindico.beta'] });
  assert.equal(((await env.call('GET', `${API}/auth/me`, { cookie: ca })).json!.condo as { name: string }).name, 'Condomínio A');
  assert.equal(((await env.call('GET', `${API}/auth/me`, { cookie: cb })).json!.condo as { name: string }).name, 'Condomínio B');
  // A troca de senha no A não derruba nem toca as sessões do B.
  const r = await env.call('POST', `${API}/auth/password`, { cookie: ca, body: { current: PASSWORD, next: ADMIN_NEW_PASSWORD }, ip: freshIp() });
  assert.equal(r.status, 200);
  assert.equal((await env.call('GET', `${API}/auth/me`, { cookie: cb })).status, 200);
  assert.deepEqual(await auditActions(b), []);
  // A auditoria de A não é visível no contexto de B.
  const seenFromB = await env.central.withCondo(b, async (q) => (await q.query('SELECT 1 FROM audit_log')).rows.length);
  assert.equal(seenFromB, 0);
});

test('logs (S9): sem usuário, senha, cookie, IP nem valor de violação de unicidade; só o código do erro', async () => {
  const condo = await env.seedCondo();
  const sindico = await env.seedUser(condo, { role: 'sindico', username: 'rita.sindica' });
  const victim = await env.seedUser(condo, { username: 'maria.silva' });
  const { cookie } = await env.login(sindico.username);
  env.lines.length = 0;
  const dup = await env.call('POST', `${API}/_t/colide`, { cookie, body: { username: victim.username } });
  assert.equal(dup.status, 500);
  assert.deepEqual(dup.json, { error: 'internal' });
  await env.call('POST', `${API}/auth/login`, { body: { username: victim.username, password: 'Errada senha 1!' }, ip: '10.99.1.7' });
  await env.call('GET', `${API}/auth/me`, { cookie });
  await new Promise((ok) => setTimeout(ok, 30));
  assert.ok(env.lines.includes('erro interno: 23505'), env.lines.join('\n'));
  const all = env.lines.join('\n');
  for (const secret of ['maria.silva', 'rita.sindica', PASSWORD, 'Errada senha', cookie.split('=')[1]!, '10.99.1.7', '127.0.0.1', 'duplicate', 'users_username_key']) {
    assert.ok(!all.includes(secret), `o log não pode conter ${secret}`);
  }
  for (const l of env.lines) assert.match(l, /^(GET|POST) [\w/_:.-]+ \d{3} \d+ms$|^erro interno: [A-Za-z0-9_]+$/, l);
});
