import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ROLES, can, type Role } from '../../shared/domain/permissions.ts';
import { createApi } from '../src/api.ts';
import { routeMatrix, send, type RouteDef } from '../src/app.ts';
import type { Central } from '../src/db-central.ts';
import { createPasswordService } from '../src/password.ts';
import { WRONG_PASSWORD, freshIp, makeApi, type ApiEnv } from './helpers/api-env.ts';

let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

const apiOptions = { central: {} as Central, passwords: createPasswordService(), appOrigin: 'https://portaria.teste' };

test('rota sem action impede a API de subir (S15)', () => {
  const handler = async () => {};
  assert.throws(() => createApi({ ...apiOptions, extraRoutes: [{ method: 'GET', path: '/api/v1/solta', handler } as unknown as RouteDef] }), /sem action válida/);
  assert.throws(() => createApi({ ...apiOptions, extraRoutes: [{ method: 'GET', path: '/api/v1/solta', action: 'inventada', handler } as unknown as RouteDef] }), /sem action válida/);
  // Rota duplicada, GET que renova e publica com sessão também não sobem.
  const ok: RouteDef = { method: 'GET', path: '/api/v1/x', action: 'receber', handler };
  assert.throws(() => createApi({ ...apiOptions, extraRoutes: [ok, ok] }), /duplicada/);
  assert.throws(() => createApi({ ...apiOptions, extraRoutes: [{ ...ok, renews: true }] }), /GET não renova/);
  assert.throws(() => createApi({ ...apiOptions, extraRoutes: [{ ...ok, action: 'publica' }] }), /publica/);
  // Rota optional com ação de administração pularia o can(): o registro recusa (só sessao-propria pode ser optional).
  assert.throws(() => createApi({ ...apiOptions, extraRoutes: [{ ...ok, action: 'ajustes', auth: 'optional' }] }), /optional só com action sessao-propria/);
  assert.doesNotThrow(() => createApi({ ...apiOptions, extraRoutes: [ok] }).close());
});

test('matriz rotas x papéis derivada do registro: cada rota responde conforme can() para cada papel', async () => {
  const matrix = routeMatrix(env.routes);
  assert.ok(matrix.length >= 9, 'registro de auth + rotas de teste');
  const paths = matrix.map((m) => `${m.method} ${m.path}`);
  for (const p of ['POST /api/v1/auth/login', 'POST /api/v1/auth/logout', 'GET /api/v1/auth/me', 'POST /api/v1/auth/password', 'POST /api/v1/auth/activity', 'POST /api/v1/auth/hidden']) {
    assert.ok(paths.includes(p), p);
  }
  // Nenhuma rota fora da lista de ações conhecidas, e a matriz bate com can().
  for (const m of matrix) {
    for (const role of ROLES) {
      const expected = m.action === 'publica' || m.action === 'sessao-propria' ? true : can(role, m.action);
      assert.equal(m.allowed[role], expected, `${m.method} ${m.path} / ${role}`);
    }
  }
  const condo = await env.seedCondo();
  const users = {} as Record<Role, { username: string; password: string }>;
  for (const role of ROLES) users[role] = await env.seedUser(condo, { role });
  let denied = 0;
  let allowed = 0;
  for (const m of matrix) {
    if (m.action === 'publica') continue;
    for (const role of ROLES) {
      const { cookie } = await env.login(users[role].username, users[role].password, freshIp());
      const r = await env.call(m.method, m.path, { cookie, body: m.method === 'GET' ? undefined : m.path.endsWith('/password') || m.path.endsWith('/colide') ? { current: 'x', next: 'y' } : undefined });
      const label = `${m.method} ${m.path} / ${role} -> ${r.status}`;
      if (m.allowed[role]) {
        assert.ok(r.status !== 403 || r.json?.error !== 'sem_permissao', label);
        assert.notEqual(r.status, 401, label);
        allowed++;
      } else {
        assert.equal(r.status, 403, label);
        assert.deepEqual(r.json, { error: 'sem_permissao' }, label);
        denied++;
      }
    }
  }
  assert.ok(denied >= 4 && allowed >= 20, `denied ${denied}, allowed ${allowed}`);
});

test('a matriz inclui as rotas de equipe e de administração com o papel certo', () => {
  const byPath = Object.fromEntries(routeMatrix(env.routes).map((m) => [m.path, m.allowed]));
  assert.deepEqual(byPath['/api/v1/_t/pending'], { sindico: true, subsindico: true, porteiro: true, morador: false });
  assert.deepEqual(byPath['/api/v1/_t/users'], { sindico: true, subsindico: true, porteiro: false, morador: false });
  assert.deepEqual(byPath['/api/v1/auth/me'], { sindico: true, subsindico: true, porteiro: true, morador: true });
});

test('papel relido do banco a cada requisição: rebaixado, perde o acesso na hora', async () => {
  const condo = await env.seedCondo();
  const u = await env.seedUser(condo, { role: 'subsindico' });
  const { cookie } = await env.login(u.username);
  assert.equal((await env.call('GET', '/api/v1/_t/users', { cookie })).status, 200);
  await env.sql("UPDATE users SET role = 'porteiro' WHERE id = $1", [u.id]);
  const r = await env.call('GET', '/api/v1/_t/users', { cookie });
  assert.equal(r.status, 403);
  assert.deepEqual(r.json, { error: 'sem_permissao' });
});

test('rotas desconhecidas e métodos errados: 404 e 405 com Allow, sempre com Vary: Cookie', async () => {
  const r404 = await env.call('GET', '/api/v1/nada');
  assert.equal(r404.status, 404);
  assert.equal(r404.headers.get('vary'), 'Cookie');
  assert.equal((await env.call('GET', '/v1/devices')).status, 404, 'o /v1 antigo saiu');
  const r405 = await env.call('GET', '/api/v1/auth/login');
  assert.equal(r405.status, 405);
  assert.equal(r405.headers.get('allow'), 'POST');
  const h = await env.call('GET', '/healthz');
  assert.deepEqual(h.json, { ok: true });
});

test('X-Forwarded-For forjado por socket fora de TRUST_PROXY_FROM não muda o prefixo do bloqueio (S4)', async () => {
  // Só 10.0.0.0/8 é proxy; os testes chamam de 127.0.0.1 (fora): o cabeçalho vale nada.
  const e = await makeApi({ trustProxy: 'caddy', trustProxyFrom: ['10.0.0.0/8'] });
  try {
    const u = await e.seedUser(await e.seedCondo());
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await e.call('POST', '/api/v1/auth/login', { body: { username: u.username, password: WRONG_PASSWORD }, ip: `203.0.113.${i * 10}` })).status);
    }
    assert.deepEqual(codes, [401, 401, 401, 401, 429], 'cada IP forjado cairia num prefixo novo se o cabeçalho valesse');
    const rows = await e.sql<{ ip_prefix: string }>('SELECT ip_prefix FROM login_failures');
    assert.deepEqual(rows.map((x) => x.ip_prefix), ['127.0.0.0/24']);
  } finally {
    await e.close();
  }
});

test('prefixo do bloqueio: /24 no IPv4 e /64 no IPv6, atrás do proxy confiável (último item do X-Forwarded-For)', async () => {
  const u = await env.seedUser(await env.seedCondo());
  const bad = (ip: string) => env.call('POST', '/api/v1/auth/login', { body: { username: u.username, password: WRONG_PASSWORD }, headers: { 'X-Forwarded-For': ip } });
  await bad('1.1.1.1, 192.0.2.77');
  await bad('2001:db8:1:2:3:4:5:6');
  await bad('2001:db8:1:2:ffff::1');
  const rows = await env.sql<{ ip_prefix: string; failures: number }>('SELECT ip_prefix, failures FROM login_failures WHERE username = $1 ORDER BY ip_prefix', [u.username]);
  assert.deepEqual(rows.map((x) => [x.ip_prefix, x.failures]), [['192.0.2.0/24', 1], ['v6/64:2001:db8:1:2', 2]]);
});

test('rota optional com sessão: suspenso, troca obrigatória e papel continuam valendo; só anyState (logout) dispensa', async () => {
  const touch: RouteDef[] = [
    { method: 'GET', path: '/api/v1/_o/solta', action: 'sessao-propria', auth: 'optional', handler: async ({ res, session }) => send(res, 200, { logado: session !== null }) },
    { method: 'GET', path: '/api/v1/_o/qualquer-estado', action: 'sessao-propria', auth: 'optional', anyState: true, handler: async ({ res }) => send(res, 200, { ok: true }) },
  ];
  const e = await makeApi({ extraRoutes: touch });
  try {
    const condo = await e.seedCondo();
    const u = await e.seedUser(condo);
    const { cookie } = await e.login(u.username);
    assert.deepEqual((await e.call('GET', '/api/v1/_o/solta')).json, { logado: false }, 'sem sessão passa');
    assert.deepEqual((await e.call('GET', '/api/v1/_o/solta', { cookie })).json, { logado: true });
    await e.sql("UPDATE users SET must_change_password = true WHERE id = $1", [u.id]);
    assert.deepEqual((await e.call('GET', '/api/v1/_o/solta', { cookie })).json, { error: 'troque_a_senha' });
    assert.equal((await e.call('GET', '/api/v1/_o/qualquer-estado', { cookie })).status, 200);
    await e.sql("UPDATE users SET must_change_password = false WHERE id = $1", [u.id]);
    await e.sql("UPDATE condos SET status = 'suspenso' WHERE id = $1", [condo]);
    assert.deepEqual((await e.call('GET', '/api/v1/_o/solta', { cookie })).json, { error: 'condominio_suspenso' });
    assert.equal((await e.call('GET', '/api/v1/_o/qualquer-estado', { cookie })).status, 200);
    assert.equal((await e.call('POST', '/api/v1/auth/logout', { cookie })).status, 204, 'logout sai mesmo suspenso');
  } finally {
    await e.close();
  }
});
