import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/http-error.ts';
import { createPasswordService, DEFAULT_SCRYPT_PARAMS, scryptDerive, type Derive } from '../src/password.ts';
import { PASSWORD, WRONG_PASSWORD, freshIp, makeApi } from './helpers/api-env.ts';

const FAST = { logN: 10, r: 8, p: 3 };

test('hash: parâmetros de produção (N=2^15, r=8, p=3) no formato, sal aleatório, verificação certa e errada', async () => {
  assert.deepEqual(DEFAULT_SCRYPT_PARAMS, { logN: 15, r: 8, p: 3 });
  const s = createPasswordService();
  const h1 = await s.hash(PASSWORD);
  const h2 = await s.hash(PASSWORD);
  assert.match(h1, /^scrypt\$15\$8\$3\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/);
  assert.notEqual(h1, h2, 'sal novo a cada hash');
  assert.equal(await s.verify(PASSWORD, h1), true);
  assert.equal(await s.verify('Outra senha 9!', h1), false);
  // A senha entra normalizada (NFKC): a forma composta e a decomposta são a mesma.
  const h3 = await s.hash('Caf\u00e9 azul 42!');
  assert.equal(await s.verify('Cafe\u0301 azul 42!', h3), true);
});

test('verify: hash com parâmetros próprios continua valendo; malformado ou fora da faixa é falso, sem lançar', async () => {
  const fast = createPasswordService({ params: FAST });
  const prod = createPasswordService();
  const old = await fast.hash(PASSWORD);
  assert.equal(await prod.verify(PASSWORD, old), true, 'os parâmetros vêm do próprio hash');
  for (const bad of ['', 'x', 'scrypt$15$8$3$abc$def', 'bcrypt$10$x', `scrypt$30$8$3$${'A'.repeat(22)}==$${'A'.repeat(43)}=`, `scrypt$15$8$99$${'A'.repeat(22)}==$${'A'.repeat(43)}=`, 'hash-de-teste-123']) {
    assert.equal(await fast.verify(PASSWORD, bad), false, bad);
  }
});

test('fila (S5): 2 em execução, N esperando; acima disso, 503 com Retry-After, e a fila anda', async () => {
  let release!: () => void;
  const gate = new Promise<void>((ok) => (release = ok));
  let running = 0;
  let peak = 0;
  let warm = true; // o hash falso da criação não passa pela fila nem pela trava
  const derive: Derive = async (pw, salt, params) => {
    if (warm) {
      warm = false;
      return scryptDerive(pw, salt, params);
    }
    running++;
    peak = Math.max(peak, running);
    await gate;
    running--;
    return scryptDerive(pw, salt, params);
  };
  const s = createPasswordService({ params: FAST, derive, concurrency: 2, maxQueue: 3 });
  const jobs = Array.from({ length: 5 }, () => s.hash(PASSWORD));
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(running, 2);
  const over = await s.hash(PASSWORD).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(over instanceof HttpError);
  assert.equal(over.status, 503);
  assert.equal(over.code, 'servidor_ocupado');
  assert.equal(over.headers['Retry-After'], '2');
  release();
  const all = await Promise.all(jobs);
  assert.equal(all.length, 5);
  assert.equal(peak, 2, 'nunca mais de 2 ao mesmo tempo');
  // Depois de drenar, aceita de novo.
  assert.match(await s.hash(PASSWORD), /^scrypt\$10\$/);
});

test('HTTP: fila cheia responde 503 rápido com Retry-After, sem contar como erro de senha', async () => {
  const e = await makeApi({ concurrency: 1, maxQueue: 1 });
  try {
    const u = await e.seedUser(await e.seedCondo());
    let release!: () => void;
    e.probe.gate = new Promise<void>((ok) => (release = ok));
    const ip = freshIp();
    const login = () => e.call('POST', '/api/v1/auth/login', { body: { username: u.username, password: u.password }, ip });
    const first = login(); // calcula
    await new Promise((ok) => setTimeout(ok, 150));
    const second = login(); // espera na fila
    await new Promise((ok) => setTimeout(ok, 150));
    const third = await login(); // acima do teto
    assert.equal(third.status, 503);
    assert.equal(third.headers.get('retry-after'), '2');
    assert.deepEqual(third.json, { error: 'servidor_ocupado' });
    release();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
    assert.equal((await e.sql('SELECT 1 FROM login_failures')).length, 0, 'o 503 não conta como erro de senha');
  } finally {
    await e.close();
  }
});

test('hash falso (S5): é calculado na criação, fora da fila; fila cheia na 1ª chamada não vira oráculo de conta', async () => {
  let release!: () => void;
  const gate = new Promise<void>((ok) => (release = ok));
  let warm = true;
  const derive: Derive = async (pw, salt, params) => {
    if (warm) {
      warm = false;
      return scryptDerive(pw, salt, params);
    }
    await gate;
    return scryptDerive(pw, salt, params);
  };
  const s = createPasswordService({ params: FAST, derive, concurrency: 1, maxQueue: 0 });
  const real = await createPasswordService({ params: FAST }).hash(PASSWORD);
  const busy = s.verify(PASSWORD, real); // ocupa a única vaga
  await new Promise((ok) => setTimeout(ok, 20));
  // Fila cheia já na 1ª chamada de verifyDummy: 503 para a conta inexistente...
  const ghost = await s.verifyDummy(PASSWORD).then(() => null, (e: unknown) => e);
  assert.ok(ghost instanceof HttpError && ghost.status === 503);
  // ...e igual para a existente (mesmo status). A recusa NÃO ficou guardada no hash falso:
  const known = await s.verify(PASSWORD, real).then(() => null, (e: unknown) => e);
  assert.ok(known instanceof HttpError && known.status === 503);
  release();
  await busy;
  // Com a fila livre, os dois voltam ao normal (antes do conserto o inexistente continuava recusando para sempre).
  await s.verifyDummy(PASSWORD);
  assert.equal(await s.verify(PASSWORD, real), true);
});

test('custo igual: senha errada de conta existente e de inexistente fazem o mesmo número de derivações, com os mesmos parâmetros', async () => {
  const seen: string[] = [];
  const e = await makeApi({
    params: DEFAULT_SCRYPT_PARAMS,
    derive: async (pw, salt, params) => {
      seen.push(JSON.stringify(params));
      return scryptDerive(pw, salt, { logN: 10, r: 8, p: 3 }); // custo baixo só para o teste ser rápido; os parâmetros vistos são os de produção
    },
  });
  try {
    const u = await e.seedCondo().then((c) => e.seedUser(c));
    const count = async (name: string): Promise<number> => {
      const before = seen.length;
      const r = await e.call('POST', '/api/v1/auth/login', { body: { username: name, password: WRONG_PASSWORD }, ip: freshIp() });
      assert.equal(r.status, 401);
      return seen.length - before;
    };
    assert.equal(await count(u.username), await count('quem.nao.existe'));
    assert.equal(await count(u.username), 1);
    assert.ok(seen.every((p) => p === JSON.stringify(DEFAULT_SCRYPT_PARAMS)));
  } finally {
    await e.close();
  }
});
