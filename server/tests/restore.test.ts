import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createCondoCode } from '../src/admin.ts';
import { createEnrollCode } from '../src/codes.ts';
import { Journal, restorePendingPath, verifyJournalText } from '../src/journal.ts';
import { runMigrations } from '../src/migrate.ts';
import { analyzeJournal, checkJournal, finalRecovery, markRestorePending, runRestore, type RestoreMode } from '../src/restore.ts';
import { MIGRATIONS_DIR, makeEnv, newToken, type Account, type Env } from './helpers/env.ts';
import { b64, keyIdOf, newRecovery, postRotation, putRecovery } from './helpers/flows.ts';
import { createDumpablePglite } from './helpers/pglite-db.ts';

/** Servidor "de antes do dump": PGlite migrado + API + diário. */
async function origin() {
  const d = createDumpablePglite();
  await runMigrations(d.db, MIGRATIONS_DIR);
  const env = await makeEnv({ db: d.db });
  return { env, dump: d.dump, db: d.db };
}
type Origin = Awaited<ReturnType<typeof origin>>;

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'portaria-restore-'));
  tmpDirs.push(d);
  return d;
}
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** Fecha o servidor de origem e devolve o que sobrou: o diário (texto). */
async function shutdown(o: Origin): Promise<string> {
  const text = readFileSync(o.env.journalPath, 'utf8');
  await o.env.close();
  await o.db.close();
  return text;
}

/** pg_restore (banco aberto a partir do dump) + restore-journal + API de novo no ar sobre o resultado. */
async function restoreFrom(dump: Blob | File, journalText: string | null, mode: RestoreMode) {
  const path = join(tmp(), 'security.log');
  if (journalText !== null) writeFileSync(path, journalText, { mode: 0o600 });
  const d = createDumpablePglite(dump);
  const report = await runRestore(d.db, path, { mode });
  const env = await makeEnv({ db: d.db, journalPath: path });
  return {
    env,
    report,
    path,
    async close() {
      await env.close();
      await d.db.close();
    },
  };
}

const q = async <T extends object>(env: Env, sql: string, params: unknown[] = []): Promise<T[]> => (await env.db.query<T>(sql, params)).rows;
const device = async (env: Env, id: string) =>
  (await q<{ revoked_on: string | null; revoked_reason: string | null }>(env, 'SELECT revoked_on::text, revoked_reason FROM devices WHERE id = $1', [id]))[0]!;
const condo = async (env: Env, id: string) =>
  (
    await q<{ epoch: string; key_id: Uint8Array; last_rotation_id: string | null; recovery_auth_hash: Uint8Array | null; recovery_blob: Uint8Array | null }>(
      env,
      'SELECT epoch, key_id, last_rotation_id, recovery_auth_hash, recovery_blob FROM sync_condos WHERE id = $1',
      [id],
    )
  )[0]!;
const hex = (u: Uint8Array | null): string | null => (u ? Buffer.from(u).toString('hex') : null);
const listDevices = (env: Env, a: Account) => env.call('GET', '/v1/devices', { token: a.token });

async function pushOne(env: Env, a: Account): Promise<void> {
  const keyId = await keyIdOf(env, a.condoId);
  const r = await env.call('POST', '/v1/sync/push', {
    token: a.token,
    headers: { 'X-Key-Id': b64(keyId) },
    body: { changes: [{ rid: randomBytes(16).toString('hex'), baseRev: 0, blob: randomBytes(540).toString('base64') }] },
  });
  assert.equal(r.status, 200);
}

/** Corpo extra do claim atômico: o código novo (R′) que o app gera antes de consumir o antigo. */
function nextRecovery() {
  const n = newRecovery();
  return { newAuthHash: b64(n.authHash), newBlob: b64(n.blob) };
}

test('dump anterior a uma revogação + diário: o token continua recusado', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  const dump = await o.dump();
  assert.equal((await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token })).status, 204);
  assert.equal((await listDevices(o.env, b)).status, 403);
  const journal = await shutdown(o);

  const r = await restoreFrom(dump, journal, 'journal');
  try {
    assert.equal(r.report.status, 'ok');
    assert.equal(r.report.condos[0]!.mode, 'journal');
    const res = await listDevices(r.env, b);
    assert.deepEqual([res.status, res.json?.error, res.json?.reason], [403, 'revoked', 'revoked']);
    assert.equal((await listDevices(r.env, a)).status, 200, 'quem não foi revogado continua');
  } finally {
    await r.close();
  }
});

test('o dump sem o diário ressuscita o token (por isso o diário existe)', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  const dump = await o.dump();
  await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token });
  await shutdown(o);
  const d = createDumpablePglite(dump);
  const env = await makeEnv({ db: d.db });
  try {
    assert.equal((await listDevices(env, b)).status, 200);
  } finally {
    await env.close();
    await d.db.close();
  }
});

test('dump anterior a uma rotação + diário: key_id e last_rotation_id atuais, records antigos apagados, GET /v1/rotation/:id = 200', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const r1 = newRecovery();
  assert.equal((await putRecovery(o.env, a, r1)).status, 204);
  const b = await o.env.addDevice(a.condoId);
  await pushOne(o.env, a);
  const oldKey = await keyIdOf(o.env, a.condoId);
  const dump = await o.dump();

  const rot = await postRotation(o.env, a, { keyId: oldKey, recoveryAuth: b64(r1.auth) });
  assert.equal(rot.status, 200);
  const journal = await shutdown(o);

  const r = await restoreFrom(dump, journal, 'journal');
  try {
    const c = await condo(r.env, a.condoId);
    assert.equal(hex(c.key_id), rot.newKeyId.toString('hex'));
    assert.equal(c.last_rotation_id, rot.rotationId);
    assert.equal(hex(c.recovery_auth_hash), rot.next.authHash.toString('hex'));
    assert.equal(Buffer.from(c.recovery_blob!).toString('hex'), rot.next.blob.toString('hex'));
    assert.equal((await q(r.env, 'SELECT 1 FROM records WHERE condo_id = $1', [a.condoId])).length, 0);
    assert.equal(r.report.condos[0]!.recordsWiped, true);
    assert.equal((await device(r.env, b.deviceId)).revoked_reason, 'key-rotated');
    // O aparelho que rotacionou conclui: a rotação vigente responde 200.
    const get = await r.env.call('GET', `/v1/rotation/${rot.rotationId}`, { token: a.token });
    assert.equal(get.status, 200);
  } finally {
    await r.close();
  }
});

test('troca do código de recuperação depois do dump: vale o novo, o antigo é recusado', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const r1 = newRecovery();
  assert.equal((await putRecovery(o.env, a, r1)).status, 204);
  const dump = await o.dump();
  const r2 = newRecovery();
  assert.equal((await putRecovery(o.env, a, r2, r1.auth)).status, 204);
  const journal = await shutdown(o);

  const r = await restoreFrom(dump, journal, 'journal');
  try {
    const claim = (auth: Buffer) => r.env.call('POST', '/v1/recovery/claim', { body: { auth: b64(auth), tokenHash: newToken().hashB64, ...nextRecovery() } });
    assert.equal((await claim(r1.auth)).status, 404);
    const ok = await claim(r2.auth);
    assert.equal(ok.status, 200);
    assert.equal(typeof ok.json?.deviceId, 'string');
  } finally {
    await r.close();
  }
});

test('código da CLI emitido antes do dump é recusado depois da restauração; os de cadastro também', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const reenroll = await createCondoCode(o.env.db, 'reenroll', a.condoId);
  const enroll = await createEnrollCode(o.env.db);
  const dump = await o.dump();
  const journal = await shutdown(o);

  const r = await restoreFrom(dump, journal, 'journal');
  try {
    assert.equal((await q(r.env, 'SELECT 1 FROM cli_codes WHERE NOT used')).length, 0);
    const t = newToken();
    const re = await r.env.call('POST', `/v1/condos/${a.condoId}/reenroll`, { body: { code: reenroll, keyId: b64(randomBytes(16)), tokenHash: t.hashB64 } });
    assert.equal(re.status, 404);
    const en = await r.env.call('POST', '/v1/condos', { body: { enrollCode: enroll, keyId: b64(randomBytes(16)), tokenHash: newToken().hashB64 } });
    assert.ok([400, 404].includes(en.status), `cadastro com código antigo: ${en.status}`);
  } finally {
    await r.close();
  }
});

test('rotação pendente sem commit: o condomínio vai para o modo sem diário; o aparelho recadastra com o M ativo e o GET da rotação dá 404', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const r1 = newRecovery();
  assert.equal((await putRecovery(o.env, a, r1)).status, 204);
  const b = await o.env.addDevice(a.condoId);
  const activeKey = await keyIdOf(o.env, a.condoId);
  const dump = await o.dump();

  o.env.faults.crashBeforeCommitLine = true; // o COMMIT acontece; a linha `commit` do diário, não
  await postRotation(o.env, a, { keyId: activeKey, recoveryAuth: b64(r1.auth) });
  assert.equal(o.env.faults.poisoned, 1);
  const journal = await shutdown(o);
  assert.equal(verifyJournalText(journal).uncommitted.length, 1);
  const pendingRotation = JSON.parse(journal.split('\n').find((l) => l.includes('"t":"key-id"'))!) as { rotationId: string };

  const r = await restoreFrom(dump, journal, 'journal');
  try {
    const rep = r.report.condos[0]!;
    assert.deepEqual([rep.mode, rep.fellBack], ['none', 'uncommitted']);
    assert.equal((await device(r.env, a.deviceId)).revoked_reason, 'restore');
    assert.equal((await device(r.env, b.deviceId)).revoked_reason, 'restore');
    const c = await condo(r.env, a.condoId);
    assert.deepEqual([c.recovery_auth_hash, c.last_rotation_id], [null, null]);
    assert.equal(hex(c.key_id), activeKey.toString('hex'), 'o M ativo continua valendo');

    // Recadastro com o M ativo (mesmo keyId): sem apagar os records.
    const code = await createCondoCode(r.env.db, 'reenroll', a.condoId);
    const t = newToken();
    const re = await r.env.call('POST', `/v1/condos/${a.condoId}/reenroll`, { body: { code, keyId: b64(activeKey), tokenHash: t.hashB64 } });
    assert.equal(re.status, 201);
    const gone = await r.env.call('GET', `/v1/rotation/${pendingRotation.rotationId}`, { token: t.token });
    assert.equal(gone.status, 404, 'o aparelho descarta M′ depois deste 404');
  } finally {
    await r.close();
  }
});

test('intent de recovery-* sem commit: só aquele condomínio vai para o modo sem diário', async () => {
  const o = await origin();
  const x = await o.env.enroll();
  const y = await o.env.enroll();
  const y2 = await o.env.addDevice(y.condoId);
  const x2 = await o.env.addDevice(x.condoId);
  const dump = await o.dump();
  // Y: revogação normal, com commit. X: troca de código que cai antes do `commit`.
  assert.equal((await o.env.call('DELETE', `/v1/devices/${y2.deviceId}`, { token: y.token })).status, 204);
  o.env.faults.crashBeforeCommitLine = true;
  await putRecovery(o.env, x, newRecovery());
  assert.equal(o.env.faults.poisoned, 1);
  const journal = await shutdown(o);

  const r = await restoreFrom(dump, journal, 'journal');
  try {
    const byCondo = new Map(r.report.condos.map((c) => [c.condoId, c]));
    assert.equal(byCondo.get(x.condoId)!.mode, 'none');
    assert.equal(byCondo.get(y.condoId)!.mode, 'journal');
    assert.equal((await device(r.env, x.deviceId)).revoked_reason, 'restore');
    assert.equal((await device(r.env, x2.deviceId)).revoked_reason, 'restore');
    assert.equal((await device(r.env, y2.deviceId)).revoked_reason, 'revoked');
    assert.equal((await device(r.env, y.deviceId)).revoked_on, null, 'o outro condomínio segue ativo');
  } finally {
    await r.close();
  }
});

test('cadeia adulterada: para no último seq válido sem tocar no banco; --sem-diario põe em quarentena e corta', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const targets = [await o.env.addDevice(a.condoId), await o.env.addDevice(a.condoId)];
  const dump = await o.dump();
  for (const t of targets) assert.equal((await o.env.call('DELETE', `/v1/devices/${t.deviceId}`, { token: a.token })).status, 204);
  const journal = await shutdown(o);
  const lines = journal.split('\n');
  const total = verifyJournalText(journal).lines;
  assert.ok(total >= 4);
  // Altera o motivo de uma linha do meio (a 3ª): a cadeia quebra nela, o último seq válido é 2.
  lines[2] = lines[2]!.replace(/"reason":"[a-z-]+"/, '"reason":"left"');
  const tampered = lines.join('\n');

  const dir = tmp();
  const path = join(dir, 'security.log');
  writeFileSync(path, tampered, { mode: 0o600 });
  const check = await checkJournal(path);
  assert.deepEqual([check.ok, check.brokenLine, check.lastSeq], [false, 3, 2]);

  const d = createDumpablePglite(dump);
  const stop = await runRestore(d.db, path, { mode: 'journal' });
  assert.equal(stop.status, 'chain-broken');
  assert.equal(stop.chain.lastSeq, 2);
  assert.equal(stop.chain.brokenLine, 3);
  assert.equal(readFileSync(path, 'utf8'), tampered, 'o arquivo não foi alterado');
  const live = await d.db.query<{ n: number }>('SELECT count(*)::int AS n FROM devices WHERE revoked_on IS NULL');
  assert.equal(live.rows[0]!.n, 3, 'nada foi revogado nem reaplicado');

  const none = await runRestore(d.db, path, { mode: 'none' });
  assert.equal(none.status, 'ok');
  assert.equal(none.quarantine, `${path}.corrompido-seq2`);
  assert.equal(readFileSync(none.quarantine!, 'utf8'), tampered, 'a cópia guarda o arquivo adulterado inteiro');
  if (process.platform !== 'win32') assert.equal(statSync(none.quarantine!).mode & 0o777, 0o600);
  const after = verifyJournalText(readFileSync(path, 'utf8'));
  assert.equal(after.ok, true);
  assert.ok(after.lastSeq >= 2, 'o seq não regride');
  const left = await d.db.query<{ n: number }>('SELECT count(*)::int AS n FROM devices WHERE revoked_on IS NULL');
  assert.equal(left.rows[0]!.n, 0);
  await d.db.close();
});

test('diário vindo de backup: o jseq regride (os clientes com jseq maior suspendem) e o modo sem diário nunca volta o seq', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  const c = await o.env.addDevice(a.condoId);
  const dump = await o.dump();
  assert.equal((await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token })).status, 204);
  const backupText = readFileSync(o.env.journalPath, 'utf8'); // "backup" tirado aqui (seq 2)
  assert.equal((await o.env.call('DELETE', `/v1/devices/${c.deviceId}`, { token: a.token })).status, 204);
  const seen = Number((await listDevices(o.env, a)).headers.get('x-jseq'));
  assert.ok(seen > verifyJournalText(backupText).lastSeq);
  const full = await shutdown(o);
  assert.ok(verifyJournalText(full).lastSeq === seen);

  // Servidor sobe com o diário antigo: o jseq que o cliente recebe é menor que o que ele guardou.
  const oldPath = join(tmp(), 'security.log');
  writeFileSync(oldPath, backupText, { mode: 0o600 });
  const d = createDumpablePglite(dump);
  const stale = await makeEnv({ db: d.db, journalPath: oldPath });
  const jseq = Number((await listDevices(stale, a)).headers.get('x-jseq'));
  assert.ok(jseq < seen, `jseq ${jseq} < ${seen}`);
  await stale.close();
  await d.db.close();

  // Restauração com esse diário (modo sem diário, como manda o guia): revoga tudo e o seq só cresce.
  const r = await restoreFrom(dump, backupText, 'none');
  try {
    assert.equal(r.report.status, 'ok');
    const after = verifyJournalText(readFileSync(r.path, 'utf8'));
    assert.ok(after.lastSeq > verifyJournalText(backupText).lastSeq);
    const res = await listDevices(r.env, a);
    assert.deepEqual([res.status, res.json?.reason], [403, 'restore']);
  } finally {
    await r.close();
  }
});

test('restauração sem diário: todos revogados com reason=restore, código apagado, reenroll funciona com zero aparelhos ativos', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const r1 = newRecovery();
  assert.equal((await putRecovery(o.env, a, r1)).status, 204);
  const b = await o.env.addDevice(a.condoId);
  const pending = await o.env.addDevice(a.condoId, { pending: true });
  await pushOne(o.env, a);
  const oldKey = await keyIdOf(o.env, a.condoId);
  const dump = await o.dump();
  await shutdown(o);

  const r = await restoreFrom(dump, null, 'none'); // o arquivo do diário nem existe
  try {
    assert.equal(r.report.status, 'ok');
    assert.equal(r.report.condos[0]!.mode, 'none');
    for (const d of [a, b, pending]) assert.equal((await device(r.env, d.deviceId)).revoked_reason, 'restore');
    const c = await condo(r.env, a.condoId);
    assert.deepEqual([c.recovery_auth_hash, c.recovery_blob], [null, null]);
    const lines = readFileSync(r.path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const revoked = lines.filter((l) => l.phase === 'intent' && l.t === 'token-revoked');
    assert.equal(revoked.length, 3);
    assert.ok(revoked.every((l) => l.reason === 'restore'));
    assert.ok(lines.some((l) => l.phase === 'intent' && l.t === 'recovery-retired' && l.hash === r1.authHash.toString('hex')));
    assert.equal(verifyJournalText(readFileSync(r.path, 'utf8')).uncommitted.length, 0);

    const denied = await listDevices(r.env, a);
    assert.deepEqual([denied.status, denied.json?.reason], [403, 'restore']);

    // O código de recuperação de antes não vale mais.
    assert.equal((await r.env.call('POST', '/v1/recovery/claim', { body: { auth: b64(r1.auth), tokenHash: newToken().hashB64, ...nextRecovery() } })).status, 404);

    // Recadastro com chave nova: zero aparelhos ativos, apaga os records.
    const code = await createCondoCode(r.env.db, 'reenroll', a.condoId);
    const t = newToken();
    const newKey = randomBytes(16);
    const re = await r.env.call('POST', `/v1/condos/${a.condoId}/reenroll`, { body: { code, keyId: b64(newKey), tokenHash: t.hashB64 } });
    assert.equal(re.status, 201);
    assert.notEqual(newKey.toString('hex'), oldKey.toString('hex'));
    assert.equal((await q(r.env, 'SELECT 1 FROM records WHERE condo_id = $1', [a.condoId])).length, 0);
    assert.equal((await r.env.call('GET', '/v1/devices', { token: t.token })).status, 200);
    assert.equal((await q(r.env, `SELECT 1 FROM security_events WHERE condo_id = $1 AND type = 'restore-applied'`, [a.condoId])).length, 1);
  } finally {
    await r.close();
  }
});

test('troca o epoch de cada condomínio e grava restore-applied; é idempotente nos aparelhos', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const before = (await condo(o.env, a.condoId)).epoch;
  const dump = await o.dump();
  const journal = await shutdown(o);
  const r = await restoreFrom(dump, journal, 'journal');
  try {
    assert.notEqual((await condo(r.env, a.condoId)).epoch, before);
    assert.equal((await q(r.env, `SELECT 1 FROM security_events WHERE condo_id = $1 AND type = 'restore-applied'`, [a.condoId])).length, 1);
    assert.equal(r.report.condos[0]!.revoked, 0);
  } finally {
    await r.close();
  }
});

test('modo journal sem arquivo de diário: recusa e não mexe no banco', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const dump = await o.dump();
  await shutdown(o);
  const d = createDumpablePglite(dump);
  const path = join(tmp(), 'nao-existe', 'security.log');
  const res = await runRestore(d.db, path, { mode: 'journal' });
  assert.equal(res.status, 'journal-missing');
  assert.equal(existsSync(path), false);
  assert.equal((await d.db.query('SELECT 1 FROM devices WHERE id = $1 AND revoked_on IS NULL', [a.deviceId])).rows.length, 1);
  await d.db.close();
});

test('linha incompleta no fim (cópia no meio da gravação) é ignorada na conferência e cortada ao abrir', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  const dump = await o.dump();
  await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token });
  const journal = await shutdown(o);
  const path = join(tmp(), 'security.log');
  writeFileSync(path, `${journal}{"seq":99,"pha`, { mode: 0o600 });
  const c = await checkJournal(path);
  assert.deepEqual([c.ok, c.lastSeq, c.incompleteTailBytes], [true, verifyJournalText(journal).lastSeq, 14]);
  const d = createDumpablePglite(dump);
  const res = await runRestore(d.db, path, { mode: 'journal' });
  assert.equal(res.status, 'ok');
  assert.equal((await device({ db: d.db } as Env, b.deviceId)).revoked_reason, 'revoked');
  await d.db.close();
});

test('analyzeJournal e finalRecovery: o último código não aposentado vence; sem nenhum, nulo', () => {
  const set = (hash: string) => ({ set: true as const, hash, blob: Buffer.from('b') });
  const ret = (hash: string) => ({ set: false as const, hash });
  const h = (c: string) => c.repeat(64);
  assert.equal(finalRecovery([set(h('a')), set(h('b')), ret(h('a'))])!.hash, h('b'));
  assert.equal(finalRecovery([set(h('a')), ret(h('a'))]), null);
  assert.equal(finalRecovery([ret(h('a')), set(h('b'))])!.hash, h('b'));

  const condoId = randomUUID();
  const intent = (seq: number, tx: string, ev: Record<string, unknown>) => ({ seq, phase: 'intent' as const, tx, condo: condoId, ...ev });
  const plans = analyzeJournal([
    intent(1, 't1', { t: 'recovery-set', hash: h('a'), blob: Buffer.from('x').toString('base64') }),
    { seq: 2, phase: 'commit', tx: 't1' },
    intent(3, 't2', { t: 'token-revoked', hash: h('c'), reason: 'revoked', on: '2027-01-02' }), // sem commit: vale
    intent(4, 't3', { t: 'key-id', keyId: 'd'.repeat(32) }), // sem commit: incerto
  ]);
  const p = plans.get(condoId)!;
  assert.equal(p.revocations.length, 1);
  assert.equal(p.recovery.length, 1);
  assert.equal(p.keyId, null);
  assert.equal(p.uncertain, true);
});

test('Journal.open reaproveita o diário restaurado: o seq continua de onde parou', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token });
  const journal = await shutdown(o);
  const path = join(tmp(), 'security.log');
  writeFileSync(path, journal, { mode: 0o600 });
  const j = await Journal.open(path);
  assert.equal(j.lastSeq, verifyJournalText(journal).lastSeq);
  await j.close();
});

test('diário mais antigo que o dump (journal_state): modo journal recusa sem tocar no banco; sem diário segue', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  const c = await o.env.addDevice(a.condoId);
  assert.equal((await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token })).status, 204);
  const old = readFileSync(o.env.journalPath, 'utf8'); // seq 2
  assert.equal((await o.env.call('DELETE', `/v1/devices/${c.deviceId}`, { token: a.token })).status, 204);
  // O banco guarda o seq do `intent` (3) na mesma transação.
  assert.equal((await q<{ seq: string }>(o.env, 'SELECT seq::text FROM journal_state'))[0]!.seq, '3');
  const dump = await o.dump();
  const live = await shutdown(o);

  const path = join(tmp(), 'security.log');
  writeFileSync(path, old, { mode: 0o600 });
  const d = createDumpablePglite(dump);
  const res = await runRestore(d.db, path, { mode: 'journal' });
  assert.equal(res.status, 'journal-older');
  assert.deepEqual([res.dumpSeq, res.chain.lastSeq], [3, 2]);
  assert.equal(readFileSync(path, 'utf8'), old);
  assert.equal((await d.db.query('SELECT 1 FROM devices WHERE revoked_on IS NOT NULL')).rows.length, 2, 'nada foi reaplicado');
  // O diário vivo (seq 4) cobre o dump.
  writeFileSync(path, live, { mode: 0o600 });
  assert.equal((await runRestore(d.db, path, { mode: 'journal' })).status, 'ok');
  await d.db.close();
});

test('marca restore-pending: a API recusa subir; só um restore-journal que termina a remove', async () => {
  const dir = tmp();
  const path = join(dir, 'security.log');
  await markRestorePending(path);
  assert.ok(existsSync(restorePendingPath(path)));
  if (process.platform !== 'win32') assert.equal(statSync(restorePendingPath(path)).mode & 0o777, 0o600);
  const server = fileURLToPath(new URL('..', import.meta.url));
  const r = spawnSync(process.execPath, ['src/index.ts'], {
    cwd: server,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, DATABASE_URL: 'postgres://portaria_app:senhaDeTeste12345678@127.0.0.1:1/portaria', JOURNAL_DIR: dir },
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /restore-pending/);
  assert.match(r.stdout + r.stderr, /NÃO suba a API/);

  const o = await origin();
  await o.env.enroll();
  const dump = await o.dump();
  await shutdown(o);
  const d = createDumpablePglite(dump);
  // Falha no meio (diário mais antigo que o dump não chega a mexer, mas também não libera): a marca fica.
  assert.equal((await runRestore(d.db, path, { mode: 'journal' })).status, 'journal-missing');
  assert.ok(existsSync(restorePendingPath(path)));
  assert.equal((await runRestore(d.db, path, { mode: 'none' })).status, 'ok');
  assert.equal(existsSync(restorePendingPath(path)), false);
  await d.db.close();
});

test('CLI restore-journal --check: 0 íntegro, 3 cadeia adulterada, 4 diário ausente', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const b = await o.env.addDevice(a.condoId);
  await o.env.call('DELETE', `/v1/devices/${b.deviceId}`, { token: a.token });
  const journal = await shutdown(o);
  const server = fileURLToPath(new URL('..', import.meta.url));
  const check = (dir: string) =>
    spawnSync(process.execPath, ['src/cli.ts', 'restore-journal', '--check'], {
      cwd: server,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, DATABASE_URL: 'postgres://portaria_app:senhaDeTeste12345678@127.0.0.1:1/portaria', JOURNAL_DIR: dir },
    });
  const good = tmp();
  writeFileSync(join(good, 'security.log'), journal);
  assert.equal(check(good).status, 0);
  const bad = tmp();
  writeFileSync(join(bad, 'security.log'), journal.replace('"reason":"revoked"', '"reason":"left"'));
  const r3 = check(bad);
  assert.equal(r3.status, 3);
  assert.match(r3.stderr, /último seq válido é 0/);
  const r4 = check(tmp());
  assert.equal(r4.status, 4);
});

test('modo journal apaga todos os pareamentos do condomínio e expira o pendente que ficou órfão', async () => {
  const o = await origin();
  const a = await o.env.enroll();
  const pending = await o.env.addDevice(a.condoId, { pending: true });
  await o.env.db.query(
    `INSERT INTO pairings (id, condo_id, created_by, auth_hash, blob, expires_at, claimed_device) VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes', $6)`,
    [randomUUID(), a.condoId, a.deviceId, randomBytes(32), randomBytes(100), pending.deviceId],
  );
  const dump = await o.dump();
  const journal = await shutdown(o);
  const r = await restoreFrom(dump, journal, 'journal');
  try {
    assert.equal((await q(r.env, 'SELECT 1 FROM pairings')).length, 0);
    assert.equal((await device(r.env, pending.deviceId)).revoked_reason, 'pairing-expired');
    const lines = readFileSync(r.path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(lines.some((l) => l.phase === 'intent' && l.t === 'token-revoked' && l.reason === 'pairing-expired'), 'a revogação ficou no diário');
    assert.equal((await device(r.env, a.deviceId)).revoked_on, null);
  } finally {
    await r.close();
  }
});

test('journal_state: o seq não regride, nem por UPDATE direto (trigger do dono)', async () => {
  const o = await origin();
  try {
    await o.db.exec('UPDATE journal_state SET seq = 10');
    await assert.rejects(o.db.exec('UPDATE journal_state SET seq = 9'), /não pode regredir/);
    await o.db.exec('UPDATE journal_state SET seq = GREATEST(seq, 5)');
    await o.db.exec('UPDATE journal_state SET seq = 11');
    assert.equal((await q<{ seq: string }>(o.env, 'SELECT seq::text FROM journal_state'))[0]!.seq, '11');
  } finally {
    await shutdown(o);
  }
});
