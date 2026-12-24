import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// S2: a única via de consulta das rotas é `withCondo` (src/db-central.ts). Chamada solta de `.query(`, `.exec(` ou
// `.transaction(` (inclusive com genérico, `db.query<T>(`, quebra de linha, `db['query']` e desestruturação
// `{ query } = db`) só é aceita na camada de banco (src/db*.ts, src/migrate.ts) e nos arquivos da sincronização antiga
// abaixo, que o PR 2b apaga. A lista só pode encolher: arquivo novo (em qualquer subpasta de src/) com chamada solta falha.
const SRC = fileURLToPath(new URL('../src', import.meta.url));
const DB_LAYER = /^(db(-[a-z]+)?|migrate)\.ts$/;
const LEGACY_SYNC = new Set([
  'admin.ts', 'admin-server.ts', 'app.ts', 'auth.ts', 'codes.ts', 'condo.ts', 'devices.ts', 'journal.ts', 'limits.ts',
  'pairing.ts', 'ratelimit.ts', 'recovery.ts', 'restore.ts', 'rotation.ts', 'routes.ts', 'sync.ts', 'util.ts', 'writer-lock.ts',
]);
export const RAW_CALL = /\.\s*(query|exec|transaction)\s*(<[^()]*>)?\s*\(|\[\s*['"`](query|exec|transaction)['"`]\s*\]|\{[^{}]*\b(query|exec|transaction)\b[^{}]*\}\s*=\s*[\w.]+/;

const files = (): string[] => readdirSync(SRC, { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.ts'));
const read = (f: string): string => readFileSync(join(SRC, f), 'utf8');

test('o detector pega as formas de chamada solta', () => {
  for (const code of ['db.query(sql)', 'pool.query<{ a: number }>(sql)', 'db\n  .query(sql)', 'db.query <T>\n(sql)', "db['query'](sql)", 'const { query } = db;', 'const { exec, transaction } = pool', 'tx.transaction(fn)']) {
    assert.ok(RAW_CALL.test(code), code);
  }
  for (const code of ['withCondo(db, id, (q) => q.run())', 'const query = 1;', 'const q = { query: 1 };']) assert.ok(!RAW_CALL.test(code), code);
});

test('consulta ao banco só por withCondo/auth_*: sem query solta fora de db*.ts', () => {
  const all = files();
  const offenders = all.filter((f) => !(DB_LAYER.test(f) || LEGACY_SYNC.has(f)) && RAW_CALL.test(read(f)));
  assert.deepEqual(offenders, [], 'use withCondo (src/db-central.ts) em vez de db.query/pool.query');
  // Entrada velha na lista que já não existe ou já não consulta: tire da lista.
  for (const f of LEGACY_SYNC) {
    assert.ok(all.includes(f), `${f} saiu: remova da lista`);
    assert.ok(RAW_CALL.test(read(f)), `${f} não consulta mais: remova da lista`);
  }
});

test('withCondo é a única que define app.condo_id', () => {
  for (const f of files().filter((x) => x !== 'db-central.ts')) assert.ok(!read(f).includes('app.condo_id'), `${f} mexe em app.condo_id`);
});
