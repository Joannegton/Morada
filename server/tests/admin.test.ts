import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { createAdminServer, writeAdminSecret } from '../src/admin-server.ts';
import { verifyJournalFile } from '../src/journal.ts';
import { makeEnv, type Env } from './helpers/env.ts';
import { newRecovery, putRecovery } from './helpers/flows.ts';

let env: Env;
let dir: string;
let secretPath: string;
let secret: Buffer;
let base: string;
let admin: ReturnType<typeof createAdminServer>;

before(async () => {
  env = await makeEnv();
  dir = mkdtempSync(join(tmpdir(), 'portaria-admin-'));
  secretPath = join(dir, 'admin.secret');
  secret = await writeAdminSecret(secretPath);
  admin = createAdminServer({ db: env.db, journal: env.journal, secret });
  await new Promise<void>((ok) => admin.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(admin.address() as AddressInfo).port}`;
});
after(async () => {
  admin.closeAllConnections();
  await new Promise((ok) => admin.close(ok));
  await env.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, token: string | null = secret.toString('base64url')) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('segredo: 32 bytes aleatórios num arquivo 0600, novo a cada geração', async () => {
  assert.equal(readFileSync(secretPath, 'utf8'), secret.toString('base64url'));
  assert.equal(secret.length, 32);
  if (process.platform !== 'win32') assert.equal(statSync(secretPath).mode & 0o777, 0o600);
  const again = await writeAdminSecret(join(dir, 'outro.secret'));
  assert.notDeepEqual(again, secret);
});

test('segredo errado, ausente ou malformado => 401; rotas normais da API no listener admin => 404', async () => {
  const body = { condoId: randomUUID(), deviceId: randomUUID() };
  for (const token of [randomBytes(32).toString('base64url'), null, 'x', secret.toString('base64url').slice(1)]) {
    assert.equal((await post('/admin/reset-recovery', body, token)).status, 401, String(token));
  }
  for (const path of ['/healthz', '/v1/condos', '/v1/devices', '/v1/pairings', '/admin', '/admin/reset-recovery/x']) {
    assert.equal((await post(path, body)).status, 404, path);
    assert.equal((await fetch(`${base}${path}`)).status, 404, `GET ${path}`);
  }
  assert.equal((await fetch(`${base}/admin/reset-recovery`)).status, 405);
  assert.equal((await post('/admin/reset-recovery', { condoId: 'x' })).status, 400);
  assert.equal((await post('/admin/reset-recovery', body)).status, 404, 'condomínio inexistente');
});

test('reset-recovery pela API grava recovery-retired, evento recovery-reset e a cadeia continua válida', async () => {
  const a = await env.enroll();
  const r1 = newRecovery();
  await putRecovery(env, a, r1);
  const b = await env.addDevice(a.condoId);
  const before = readFileSync(env.journalPath, 'utf8').split('\n').filter(Boolean).length;
  const res = await post('/admin/reset-recovery', { condoId: a.condoId, deviceId: b.deviceId });
  assert.equal(res.status, 200);
  const lines = readFileSync(env.journalPath, 'utf8').split('\n').filter(Boolean).slice(before).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.map((l) => [l.phase, l.t]), [['intent', 'recovery-retired'], ['commit', undefined]]);
  assert.equal(lines[0]!.hash, r1.authHash.toString('hex'));
  assert.equal((await verifyJournalFile(env.journalPath)).ok, true);
  const c = await env.db.query<{ recovery_auth_hash: unknown; recovery_reset_device: string }>('SELECT recovery_auth_hash, recovery_reset_device FROM sync_condos WHERE id = $1', [a.condoId]);
  assert.deepEqual([c.rows[0]!.recovery_auth_hash, c.rows[0]!.recovery_reset_device], [null, b.deviceId]);
  assert.equal((await env.db.query(`SELECT 1 FROM security_events WHERE condo_id = $1 AND type = 'recovery-reset'`, [a.condoId])).rows.length, 1);
  // Aparelho que não é ativo do condomínio: 404 e nada gravado.
  const n = readFileSync(env.journalPath, 'utf8').length;
  assert.equal((await post('/admin/reset-recovery', { condoId: a.condoId, deviceId: randomUUID() })).status, 404);
  assert.equal(readFileSync(env.journalPath, 'utf8').length, n);
});

test('PoC do diário: escrita lenta da API e pedidos da CLI ao mesmo tempo, sem corromper a cadeia (um só escritor)', async () => {
  const a = await env.enroll();
  const devices = [await env.addDevice(a.condoId), await env.addDevice(a.condoId)];
  await putRecovery(env, a, newRecovery());
  env.faults.writeDelayMs = 150;
  try {
    const rs = await Promise.all([
      post('/admin/reset-recovery', { condoId: a.condoId, deviceId: devices[0]!.deviceId }),
      env.call('DELETE', `/v1/devices/${devices[1]!.deviceId}`, { token: a.token }),
      post('/admin/reset-recovery', { condoId: a.condoId, deviceId: devices[1]!.deviceId }),
      post('/admin/reset-recovery', { condoId: a.condoId, deviceId: devices[0]!.deviceId }),
    ]);
    assert.ok(rs.every((r) => r.status < 500), rs.map((r) => r.status).join());
  } finally {
    env.faults.writeDelayMs = 0;
  }
  const check = await verifyJournalFile(env.journalPath);
  assert.deepEqual([check.ok, check.uncommitted], [true, []]);
  assert.equal(check.lastSeq, env.journal.lastSeq);
});

// --- A CLI de verdade (processo filho) -------------------------------------------------------------------

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
/** Assíncrono: a API de teste roda neste mesmo processo e precisa responder enquanto a CLI espera. */
function runCli(args: string[], envVars: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((ok) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://u:senha-secreta-1234567@127.0.0.1:1/x', ...envVars }, timeout: 30_000 },
      (err, stdout, stderr) => ok({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
    );
  });
}

test('CLI reset-recovery sem a API rodando: falha com mensagem clara e não grava no diário', async () => {
  const j = mkdtempSync(join(tmpdir(), 'portaria-cli-'));
  try {
    const args = ['reset-recovery', randomUUID(), randomUUID()];
    // Sem o arquivo do segredo.
    const none = await runCli(args, { ADMIN_SECRET_PATH: join(j, 'admin.secret'), ADMIN_PORT: '8799' });
    assert.equal(none.code, 1);
    assert.match(none.out, /a API não está rodando/);
    // Com o arquivo (de uma subida antiga) e nada escutando.
    writeFileSync(join(j, 'admin.secret'), randomBytes(32).toString('base64url'));
    const dead = await runCli(args, { ADMIN_SECRET_PATH: join(j, 'admin.secret'), ADMIN_PORT: '8799' });
    assert.equal(dead.code, 1);
    assert.match(dead.out, /a API não está rodando/);
    assert.ok(!dead.out.includes('senha-secreta'));
    assert.equal(existsSync(join(j, 'security.log')), false, 'a CLI não abre nem cria o diário');
  } finally {
    rmSync(j, { recursive: true, force: true });
  }
});

test('CLI reset-recovery: segredo errado => 401 na API e mensagem na CLI; segredo certo funciona', async () => {
  const j = mkdtempSync(join(tmpdir(), 'portaria-cli-'));
  try {
    const a = await env.enroll();
    const b = await env.addDevice(a.condoId);
    const port = String((admin.address() as AddressInfo).port);
    const args = ['reset-recovery', a.condoId, b.deviceId];
    writeFileSync(join(j, 'admin.secret'), randomBytes(32).toString('base64url'));
    const wrong = await runCli(args, { ADMIN_SECRET_PATH: join(j, 'admin.secret'), ADMIN_PORT: port });
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /recusou o segredo/);
    writeFileSync(join(j, 'admin.secret'), secret.toString('base64url'));
    const ok = await runCli(args, { ADMIN_SECRET_PATH: join(j, 'admin.secret'), ADMIN_PORT: port });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /aposentado/);
    assert.equal((await env.db.query(`SELECT 1 FROM security_events WHERE condo_id = $1 AND type = 'recovery-reset'`, [a.condoId])).rows.length, 1);
    assert.equal((await verifyJournalFile(env.journalPath)).ok, true);
  } finally {
    rmSync(j, { recursive: true, force: true });
  }
});
