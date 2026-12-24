import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { revokeDevice, type RevokeReason } from '../src/devices.ts';
import { Journal, JournalError, journaled, verifyJournalFile, verifyJournalText } from '../src/journal.ts';
import { sha256 } from '../src/util.ts';
import { makeEnv, newToken, type Env } from './helpers/env.ts';

let env: Env;
before(async () => {
  env = await makeEnv();
});
after(() => env.close());

function journalLines(path = env.journalPath): Record<string, unknown>[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const targetRow = async (id: string) =>
  (await env.db.query<{ id: string; token_hash: Uint8Array }>('SELECT id, token_hash FROM devices WHERE id = $1', [id])).rows[0]!;

test('cada motivo de revogação gera token-revoked no diário (intent + commit)', async () => {
  const a = await env.enroll();
  const reasons: RevokeReason[] = ['revoked', 'key-rotated', 'left', 'pairing-rejected', 'pairing-expired', 'restore'];
  const targets: Record<string, { id: string; token_hash: Uint8Array }> = {};
  for (const reason of reasons) {
    const d = await env.addDevice(a.condoId, { pending: reason.startsWith('pairing') });
    targets[reason] = await targetRow(d.deviceId);
  }
  const before = journalLines().length;
  for (const reason of reasons) {
    await journaled(env.journal, env.db, async (tx, emit) => {
      await revokeDevice(tx, emit, { condoId: a.condoId, actor: a.deviceId, target: targets[reason]!, reason });
    });
  }
  const lines = journalLines().slice(before);
  const intents = lines.filter((l) => l.phase === 'intent');
  assert.deepEqual(intents.map((l) => l.reason), reasons);
  for (const l of intents) {
    assert.equal(l.t, 'token-revoked');
    assert.equal(l.condo, a.condoId);
    assert.match(l.hash as string, /^[0-9a-f]{64}$/);
    assert.match(l.on as string, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(lines.some((c) => c.phase === 'commit' && c.tx === l.tx), 'commit do mesmo tx');
  }
  assert.equal(intents[0]!.hash, Buffer.from(targets.revoked!.token_hash).toString('hex'));
  const dbReasons = (
    await env.db.query<{ revoked_reason: string }>('SELECT revoked_reason FROM devices WHERE condo_id = $1 AND revoked_on IS NOT NULL', [a.condoId])
  ).rows.map((r) => r.revoked_reason);
  assert.deepEqual([...dbReasons].sort(), [...reasons].sort());

  // Revogar de novo é no-op: nada novo no diário.
  const n = journalLines().length;
  await journaled(env.journal, env.db, async (tx, emit) => {
    await revokeDevice(tx, emit, { condoId: a.condoId, actor: null, target: targets.revoked!, reason: 'revoked' });
  });
  assert.equal(journalLines().length, n);
  assert.equal((await verifyJournalFile(env.journalPath)).ok, true);
});

test('rotas HTTP gravam token-revoked para revoked, left e pairing-rejected', async () => {
  const a = await env.enroll();
  const b = await env.addDevice(a.condoId);
  const c = await env.addDevice(a.condoId);
  const p = await env.addDevice(a.condoId, { pending: true });
  const before = journalLines().length;
  await env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token });
  await env.call('DELETE', '/v1/devices/me', { token: c.token });
  await env.call('DELETE', `/v1/devices/${p.deviceId}`, { token: a.token });
  const intents = journalLines().slice(before).filter((l) => l.phase === 'intent');
  assert.deepEqual(intents.map((l) => l.reason), ['revoked', 'left', 'pairing-rejected']);
});

test('jseq: em toda resposta autenticada, cresce a cada evento do diário', async () => {
  const a = await env.enroll();
  const x = await env.addDevice(a.condoId);
  const r0 = await env.call('GET', '/v1/devices', { token: a.token });
  const j0 = r0.json!.jseq as number;
  assert.equal(typeof j0, 'number');
  assert.equal(r0.headers.get('x-jseq'), String(j0));
  const epoch = (await env.db.query<{ epoch: string }>('SELECT epoch FROM sync_condos WHERE id = $1', [a.condoId])).rows[0]!.epoch;
  assert.equal(r0.json!.epoch, epoch);
  assert.equal(r0.headers.get('x-epoch'), epoch);
  assert.equal(r0.json!.head, 0);
  // Sem evento, o jseq não muda.
  assert.equal((await env.call('GET', '/v1/devices', { token: a.token })).json!.jseq, j0);

  const del = await env.call('DELETE', `/v1/devices/${x.deviceId}`, { token: a.token });
  assert.equal(del.status, 204);
  const j1 = Number(del.headers.get('x-jseq'));
  assert.equal(j1, j0 + 2, 'intent + commit');
  assert.equal((await env.call('GET', '/v1/devices', { token: a.token })).json!.jseq, j1);

  const y = await env.addDevice(a.condoId);
  const del2 = await env.call('DELETE', `/v1/devices/${y.deviceId}`, { token: a.token });
  assert.equal(Number(del2.headers.get('x-jseq')), j1 + 2);
  // 403 revoked também leva o jseq.
  assert.equal((await env.call('GET', '/v1/devices', { token: y.token })).json!.jseq, j1 + 2);
  assert.equal(env.journal.lastSeq, j1 + 2);
});

test('queda entre o COMMIT e a linha commit: o banco avançou e o diário fica só com o intent', async () => {
  const env = await makeEnv(); // próprio: a queda envenena o diário
  try {
  const a = await env.enroll();
  const x = await env.addDevice(a.condoId);
  const before = journalLines(env.journalPath).length;
  env.faults.crashBeforeCommitLine = true;
  try {
    assert.equal((await env.call('DELETE', `/v1/devices/${x.deviceId}`, { token: a.token })).status, 500);
  } finally {
    env.faults.crashBeforeCommitLine = false;
  }
  const dev = await env.db.query<{ revoked_reason: string | null }>('SELECT revoked_reason FROM devices WHERE id = $1', [x.deviceId]);
  assert.equal(dev.rows[0]?.revoked_reason, 'revoked', 'o COMMIT aconteceu');
  const added = journalLines(env.journalPath).slice(before);
  assert.equal(added.length, 1);
  assert.equal(added[0]!.phase, 'intent');
  assert.equal(added[0]!.reason, 'revoked');
  const check = await verifyJournalFile(env.journalPath);
  assert.equal(check.ok, true);
  assert.deepEqual(check.uncommitted, [added[0]!.tx]);
  assert.equal((await env.call('GET', '/v1/devices', { token: x.token })).status, 403);
  // Falha na linha `commit` depois do COMMIT envenena o diário (a API encerra); não é só um 500.
  assert.equal(env.faults.poisoned, 1);
  assert.equal(env.journal.healthy, false);
  assert.equal((await env.call('GET', '/healthz')).status, 503);
  } finally {
    await env.close();
  }
});

test('o intent chega ao arquivo antes do COMMIT (ordem do diário)', async () => {
  const a = await env.enroll();
  const x = await env.addDevice(a.condoId);
  const target = await targetRow(x.deviceId);
  let intentSeenBeforeCommit = false;
  const wrapped = {
    ...env.db,
    transaction: <T>(fn: Parameters<typeof env.db.transaction<T>>[0]) =>
      env.db.transaction(async (tx) => {
        const r = await fn(tx);
        // Fim do callback = imediatamente antes do COMMIT.
        intentSeenBeforeCommit = journalLines().some((l) => l.phase === 'intent' && l.hash === Buffer.from(target.token_hash).toString('hex'));
        return r;
      }),
  };
  await journaled(env.journal, wrapped, async (tx, emit) => {
    await revokeDevice(tx, emit, { condoId: a.condoId, actor: a.deviceId, target, reason: 'revoked' });
  });
  assert.equal(intentSeenBeforeCommit, true);
});

test('cadeia h confere e detecta adulteração', async () => {
  const a = await env.enroll();
  const x = await env.addDevice(a.condoId);
  await env.call('DELETE', `/v1/devices/${x.deviceId}`, { token: a.token });
  const text = readFileSync(env.journalPath, 'utf8');
  const ok = verifyJournalText(text);
  assert.equal(ok.ok, true);
  assert.equal(ok.lines, ok.lastSeq);

  const lines = text.split('\n').filter(Boolean);
  const first = JSON.parse(lines[0]!) as { seq: number; h: string };
  assert.equal(first.seq, 1);
  // h(1) = sha256(32 bytes zero || linha sem h)
  const base = lines[0]!.replace(/,"h":"[0-9a-f]{64}"\}$/, '}');
  assert.equal(first.h, sha256(Buffer.concat([Buffer.alloc(32), Buffer.from(base)])).toString('hex'));
  // h(2) encadeia o h(1)
  const second = JSON.parse(lines[1]!) as { h: string };
  const base2 = lines[1]!.replace(/,"h":"[0-9a-f]{64}"\}$/, '}');
  assert.equal(second.h, sha256(Buffer.concat([Buffer.from(first.h, 'hex'), Buffer.from(base2)])).toString('hex'));

  const tampered = lines.slice();
  tampered[1] = tampered[1]!.replace('"tx":"', '"tx":"x');
  const t = verifyJournalText(tampered.join('\n') + '\n');
  assert.deepEqual([t.ok, t.brokenLine], [false, 2]);
  assert.equal(verifyJournalText(lines.filter((_, i) => i !== 1).join('\n') + '\n').ok, false);
  assert.equal(verifyJournalText(lines.slice().reverse().join('\n') + '\n').ok, false);
  assert.equal(verifyJournalText(text.slice(0, -5)).ok, false, 'última linha incompleta');
  assert.equal(verifyJournalText('').ok, true);
});

test('abrir o diário: retoma seq e h, corta linha incompleta e recusa cadeia quebrada', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'portaria-j-'));
  const path = join(dir, 'sub', 'security.log');
  try {
    const j1 = await Journal.open(path); // cria o diretório
    const ev = { t: 'token-revoked' as const, condo: randomUUID(), hash: 'a'.repeat(64), reason: 'revoked', on: '2027-03-12' };
    await j1.intent('t1', [ev, ev]);
    await j1.commit('t1');
    assert.equal(j1.lastSeq, 3);
    await j1.close();

    // Queda no meio de uma linha: a ponta incompleta é cortada na abertura.
    appendFileSync(path, '{"seq":4,"phase":"intent"');
    const j2 = await Journal.open(path);
    assert.equal(j2.lastSeq, 3);
    await j2.intent('t2', [ev]);
    await j2.close();
    const check = await verifyJournalFile(path);
    assert.deepEqual([check.ok, check.lastSeq, check.uncommitted], [true, 4, ['t2']]);

    // Concorrência de appends: seq sem repetição e cadeia válida.
    const j3 = await Journal.open(path);
    await Promise.all(Array.from({ length: 20 }, (_, i) => j3.intent(`c${i}`, [ev])));
    await j3.close();
    assert.equal((await verifyJournalFile(path)).lastSeq, 24);

    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);

    // Arquivo adulterado: a API não sobe.
    writeFileSync(path, readFileSync(path, 'utf8').replace('"c3"', '"x3"'));
    await assert.rejects(Journal.open(path), (err: unknown) => err instanceof JournalError && /corrompido/.test(err.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CORS: só a origem configurada, sem credentials; preflight; cabeçalhos de segurança', async () => {
  const origin = 'https://portaria.exemplo.com.br';
  const e = await makeEnv({ corsOrigin: origin });
  try {
    const ok = await e.call('GET', '/healthz', { headers: { Origin: origin } });
    assert.equal(ok.headers.get('access-control-allow-origin'), origin);
    assert.equal(ok.headers.get('access-control-allow-credentials'), null);
    assert.equal(ok.headers.get('vary'), 'Origin');
    const other = await e.call('GET', '/healthz', { headers: { Origin: 'https://evil.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    assert.equal((await e.call('GET', '/healthz')).headers.get('access-control-allow-origin'), null);

    const pre = await fetch(`${e.base}/v1/devices`, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), origin);
    assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, POST, PUT, DELETE');
    assert.equal(pre.headers.get('access-control-allow-headers'), 'Authorization, Content-Type, X-Key-Id');
    assert.equal(pre.headers.get('access-control-max-age'), '600');
    assert.equal(pre.headers.get('access-control-allow-credentials'), null);
    const bad = await fetch(`${e.base}/v1/devices`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);

    // Respostas autenticadas e de erro também levam os cabeçalhos de segurança.
    const a = await e.enroll();
    const responses = [await e.call('GET', '/v1/devices', { token: a.token }), await e.call('GET', '/v1/devices'), await e.call('DELETE', '/v1/devices/me', { token: a.token })];
    for (const r of responses) {
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
      assert.equal(r.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
    }
  } finally {
    await e.close();
  }
  // Sem CORS_ORIGIN: nada de CORS, nem no preflight.
  const pre = await fetch(`${env.base}/v1/devices`, { method: 'OPTIONS', headers: { Origin: origin } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
});

test('log: só método, rota-modelo, status e duração; sem IP, token nem ids', async () => {
  env.lines.length = 0;
  const a = await env.enroll();
  const x = await env.addDevice(a.condoId);
  await env.call('GET', '/v1/devices', { token: a.token });
  await env.call('DELETE', `/v1/devices/${x.deviceId}`, { token: a.token });
  await env.call('GET', '/v1/devices', { token: x.token });
  await env.call('GET', '/v1/devices', { token: newToken().token });
  await new Promise((ok) => setTimeout(ok, 50));
  const all = env.lines.join('\n');
  assert.ok(env.lines.length >= 5);
  for (const l of env.lines) assert.match(l, /^[A-Z]+ \S+ \d{3} \d+ms$/);
  for (const secret of ['127.0.0.1', '::1', a.token, x.token, a.deviceId, x.deviceId, a.condoId]) assert.ok(!all.includes(secret), secret);
  assert.match(all, /DELETE \/v1\/devices\/:id 204/);
});
