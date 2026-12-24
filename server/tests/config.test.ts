import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig, loadMigrationConfig, loadSupportConfig } from '../src/config.ts';

const URL_OK = 'postgres://app:segredo@db:5432/portaria';
const APP = 'https://portaria.exemplo.com.br';
/** Ambiente mínimo de produção: origem https exige TRUST_PROXY (S4). */
const PROD = { DATABASE_URL: URL_OK, APP_ORIGIN: APP, TRUST_PROXY: 'caddy', TRUST_PROXY_FROM: '172.29.41.0/24' };
const DEV = { DATABASE_URL: URL_OK, APP_ORIGIN: 'http://localhost:5173' };
const SENHA = 'AbCdEfGh12345678xyz';
const files = (m: Record<string, string>) => (p: string) => {
  const v = m[p];
  if (v === undefined) throw new Error('ENOENT');
  return v;
};

test('config: padrões e valores válidos', () => {
  assert.deepEqual(loadConfig(PROD), {
    databaseUrl: URL_OK,
    migrationDatabaseUrl: null,
    port: 8080,
    appOrigin: APP,
    accessLog: false,
    trustProxy: 'caddy',
    trustProxyFrom: ['172.29.41.0/24'],
  });
  const c = loadConfig({ ...PROD, PORT: '9000', MIGRATION_DATABASE_URL: 'postgres://dono:x@db/portaria', ACCESS_LOG: 'on' });
  assert.equal(c.port, 9000);
  assert.equal(c.accessLog, true);
  assert.equal(c.migrationDatabaseUrl, 'postgres://dono:x@db/portaria');
  assert.equal(loadConfig({ ...PROD, ACCESS_LOG: 'off' }).accessLog, false);
  assert.throws(() => loadConfig({ ...PROD, ACCESS_LOG: 'talvez' }), /ACCESS_LOG/);
});

test('config: APP_ORIGIN é obrigatória e precisa ser uma origem (https; http só em localhost)', () => {
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK }), /APP_ORIGIN é obrigatória/);
  for (const APP_ORIGIN of ['*', 'http://app.com', 'https://app.com/', 'https://app.com/x', 'app.com', 'http://localhost.evil.com']) {
    assert.throws(() => loadConfig({ ...PROD, APP_ORIGIN }), /APP_ORIGIN/, APP_ORIGIN);
  }
  assert.equal(loadConfig(DEV).appOrigin, 'http://localhost:5173');
  assert.equal(loadConfig({ ...DEV, APP_ORIGIN: 'http://127.0.0.1:8443' }).trustProxy, 'none');
});

test('config: TRUST_PROXY é obrigatório com APP_ORIGIN https (S4): a API não sobe sem ele', () => {
  const { TRUST_PROXY: _t, TRUST_PROXY_FROM: _f, ...semProxy } = PROD;
  assert.throws(() => loadConfig(semProxy), /TRUST_PROXY é obrigatório com APP_ORIGIN https/);
  assert.throws(() => loadConfig({ ...semProxy, TRUST_PROXY_FROM: '172.29.41.0/24' }), /TRUST_PROXY é obrigatório/);
  // Com TRUST_PROXY, a sub-rede dos proxies também é obrigatória.
  assert.throws(() => loadConfig({ ...PROD, TRUST_PROXY_FROM: '' }), /TRUST_PROXY_FROM/);
  assert.equal(loadConfig({ ...semProxy, TRUST_PROXY: 'cloudflare', TRUST_PROXY_FROM: '10.0.0.0/8' }).trustProxy, 'cloudflare');
  // Só o desenvolvimento em localhost dispensa.
  assert.equal(loadConfig(DEV).trustProxy, 'none');
});

test('config: TRUST_PROXY_FROM', () => {
  const c = loadConfig({ ...PROD, TRUST_PROXY_FROM: '172.16.0.0/12, ::1' });
  assert.deepEqual(c.trustProxyFrom, ['172.16.0.0/12', '::1']);
  assert.throws(() => loadConfig({ ...DEV, TRUST_PROXY: 'caddy' }), /TRUST_PROXY_FROM/);
  assert.throws(() => loadConfig({ ...PROD, TRUST_PROXY_FROM: '10.0.0.0/99' }), /TRUST_PROXY_FROM/);
  assert.throws(() => loadConfig({ ...DEV, TRUST_PROXY_FROM: 'lixo' }), /TRUST_PROXY_FROM/);
  assert.throws(() => loadConfig({ ...PROD, TRUST_PROXY: 'sim' }), /TRUST_PROXY deve/);
});

test('config: DATABASE_URL ausente ou inválida', () => {
  assert.throws(() => loadConfig({ APP_ORIGIN: APP }), ConfigError);
  assert.throws(() => loadConfig({ ...DEV, DATABASE_URL: 'mysql://x' }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ ...DEV, MIGRATION_DATABASE_URL: 'x' }), /MIGRATION_DATABASE_URL/);
});

test('config: PORT inválida e vários problemas de uma vez', () => {
  for (const PORT of ['0', '70000', 'abc', '80.5']) {
    assert.throws(() => loadConfig({ ...DEV, PORT }), /PORT/);
  }
  assert.throws(() => loadConfig({ PORT: 'x', APP_ORIGIN: '*' }), /DATABASE_URL[\s\S]*PORT[\s\S]*APP_ORIGIN/);
});

test('config: senha por arquivo é montada na URL (com quebra de linha final removida)', () => {
  const c = loadConfig(
    {
      ...DEV,
      DATABASE_URL: 'postgres://portaria_app@db:5432/portaria',
      DATABASE_PASSWORD_FILE: '/run/secrets/app',
      MIGRATION_DATABASE_URL: 'postgres://portaria_owner@db:5432/portaria',
      MIGRATION_DATABASE_PASSWORD_FILE: '/run/secrets/owner',
    },
    files({ '/run/secrets/app': `${SENHA}\n`, '/run/secrets/owner': `${SENHA}2\r\n` }),
  );
  assert.equal(c.databaseUrl, `postgres://portaria_app:${SENHA}@db:5432/portaria`);
  assert.equal(c.migrationDatabaseUrl, `postgres://portaria_owner:${SENHA}2@db:5432/portaria`);
});

test('config: senha de arquivo inválida, placeholder, ilegível ou duplicada na URL é recusada sem ecoar a senha', () => {
  const env = { ...DEV, DATABASE_URL: 'postgres://u@db/x', DATABASE_PASSWORD_FILE: '/s' };
  const casos: [string, RegExp][] = [
    ['curta', /inválida/],
    ['troque-esta-senha-por-outra', /inválida/],
    ['tem espaço e símbolos!!!!!!!', /inválida/],
  ];
  for (const [conteudo, re] of casos) {
    try {
      loadConfig(env, files({ '/s': conteudo }));
      assert.fail('deveria lançar');
    } catch (err) {
      assert.match((err as Error).message, re);
      assert.ok(!(err as Error).message.includes(conteudo));
    }
  }
  assert.throws(() => loadConfig(env, files({})), /não foi possível ler/);
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: URL_OK }, files({ '/s': SENHA })), /não deve ter senha/);
});

test('config: a mensagem de erro nunca ecoa a senha do banco', () => {
  try {
    loadConfig({ ...DEV, DATABASE_URL: 'mysql://app:segredo@db/x' });
    assert.fail('deveria lançar');
  } catch (err) {
    assert.ok(!(err as Error).message.includes('segredo'));
  }
});

test('config: loadMigrationConfig exige MIGRATION_DATABASE_URL', () => {
  assert.throws(() => loadMigrationConfig({ DATABASE_URL: URL_OK }), /MIGRATION_DATABASE_URL/);
  assert.equal(loadMigrationConfig({ MIGRATION_DATABASE_URL: URL_OK }).migrationDatabaseUrl, URL_OK);
});

test('config: loadSupportConfig exige SUPPORT_DATABASE_URL e monta a senha do arquivo sem vazá-la em erro', () => {
  assert.throws(() => loadSupportConfig({ DATABASE_URL: URL_OK }), /SUPPORT_DATABASE_URL/);
  const url = loadSupportConfig(
    { SUPPORT_DATABASE_URL: 'postgres://portaria_maint@db:5432/portaria', SUPPORT_DATABASE_PASSWORD_FILE: '/run/secrets/maint_password' },
    files({ '/run/secrets/maint_password': `${SENHA}\n` }),
  ).supportDatabaseUrl;
  assert.equal(new URL(url).username, 'portaria_maint');
  assert.equal(new URL(url).password, SENHA);
  try {
    loadSupportConfig({ SUPPORT_DATABASE_URL: 'postgres://portaria_maint@db/portaria', SUPPORT_DATABASE_PASSWORD_FILE: '/x' }, files({ '/x': 'curta' }));
    assert.fail('deveria lançar');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.ok(!err.message.includes('curta'));
  }
});
