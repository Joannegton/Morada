import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, loadConfig, loadMigrationConfig } from '../src/config.ts';

const URL_OK = 'postgres://app:segredo@db:5432/portaria';
const SENHA = 'AbCdEfGh12345678xyz';
const files = (m: Record<string, string>) => (p: string) => {
  const v = m[p];
  if (v === undefined) throw new Error('ENOENT');
  return v;
};

test('config: ADMIN_PORT válida, fora do intervalo ou igual a PORT', () => {
  const c = loadConfig({ DATABASE_URL: URL_OK, ADMIN_PORT: '9100', JOURNAL_DIR: '/var/j/' });
  assert.deepEqual([c.adminPort, c.adminSecretPath], [9100, join(tmpdir(), 'portaria-admin.secret')], 'fora do volume do diário');
  assert.equal(loadConfig({ DATABASE_URL: URL_OK, ADMIN_SECRET_PATH: '/run/x/s' }).adminSecretPath, '/run/x/s');
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, ADMIN_SECRET_PATH: 'relativo' }), /ADMIN_SECRET_PATH/);
  for (const bad of ['0', '70000', 'x']) assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, ADMIN_PORT: bad }), /ADMIN_PORT/);
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, ADMIN_PORT: '8080' }), /diferente de PORT/);
});

test('config: padrões e valores válidos', () => {
  assert.deepEqual(loadConfig({ DATABASE_URL: URL_OK }), {
    databaseUrl: URL_OK,
    migrationDatabaseUrl: null,
    port: 8080,
    corsOrigin: null,
    journalPath: '/journal/security.log',
    adminSecretPath: join(tmpdir(), 'portaria-admin.secret'),
    adminPort: 8788,
    trustProxy: 'none',
    trustProxyFrom: [],
  });
  const c = loadConfig({ DATABASE_URL: URL_OK, PORT: '9000', CORS_ORIGIN: 'https://app.exemplo.com.br', MIGRATION_DATABASE_URL: 'postgres://dono:x@db/portaria' });
  assert.equal(c.port, 9000);
  assert.equal(c.corsOrigin, 'https://app.exemplo.com.br');
  assert.equal(c.migrationDatabaseUrl, 'postgres://dono:x@db/portaria');
});

test('config: JOURNAL_DIR e TRUST_PROXY', () => {
  const c = loadConfig({ DATABASE_URL: URL_OK, JOURNAL_DIR: '/var/diario/', TRUST_PROXY: 'caddy', TRUST_PROXY_FROM: '172.16.0.0/12, ::1' });
  assert.deepEqual(c.trustProxyFrom, ['172.16.0.0/12', '::1']);
  assert.equal(c.journalPath, '/var/diario/security.log');
  assert.equal(c.trustProxy, 'caddy');
  assert.equal(loadConfig({ DATABASE_URL: URL_OK, TRUST_PROXY: 'cloudflare', TRUST_PROXY_FROM: '10.0.0.0/8' }).trustProxy, 'cloudflare');
  // TRUST_PROXY sem TRUST_PROXY_FROM (ou com CIDR inválido) não sobe.
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, TRUST_PROXY: 'caddy' }), /TRUST_PROXY_FROM/);
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, TRUST_PROXY: 'caddy', TRUST_PROXY_FROM: '10.0.0.0/99' }), /TRUST_PROXY_FROM/);
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, TRUST_PROXY_FROM: 'lixo' }), /TRUST_PROXY_FROM/);
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, TRUST_PROXY: 'sim', TRUST_PROXY_FROM: '10.0.0.0/8' }), /TRUST_PROXY deve/);
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, JOURNAL_DIR: 'relativo' }), /JOURNAL_DIR/);
});

test('config: DATABASE_URL ausente ou inválida', () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ DATABASE_URL: 'mysql://x' }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, MIGRATION_DATABASE_URL: 'x' }), /MIGRATION_DATABASE_URL/);
});

test('config: PORT e CORS_ORIGIN inválidos listam todos os problemas', () => {
  for (const PORT of ['0', '70000', 'abc', '80.5']) {
    assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, PORT }), /PORT/);
  }
  for (const CORS_ORIGIN of ['*', 'http://app.com', 'https://app.com/', 'https://app.com/x', 'app.com']) {
    assert.throws(() => loadConfig({ DATABASE_URL: URL_OK, CORS_ORIGIN }), /CORS_ORIGIN/);
  }
  assert.throws(() => loadConfig({ PORT: 'x', CORS_ORIGIN: '*' }), /DATABASE_URL[\s\S]*PORT[\s\S]*CORS_ORIGIN/);
});

test('config: senha por arquivo é montada na URL (com quebra de linha final removida)', () => {
  const c = loadConfig(
    {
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
  const env = { DATABASE_URL: 'postgres://u@db/x', DATABASE_PASSWORD_FILE: '/s' };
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
    loadConfig({ DATABASE_URL: 'mysql://app:segredo@db/x' });
    assert.fail('deveria lançar');
  } catch (err) {
    assert.ok(!(err as Error).message.includes('segredo'));
  }
});

test('config: loadMigrationConfig exige MIGRATION_DATABASE_URL', () => {
  assert.throws(() => loadMigrationConfig({ DATABASE_URL: URL_OK }), /MIGRATION_DATABASE_URL/);
  assert.equal(loadMigrationConfig({ MIGRATION_DATABASE_URL: URL_OK }).migrationDatabaseUrl, URL_OK);
});
