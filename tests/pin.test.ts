import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserError } from '../src/errors';
import { lockoutDelayMs, openDatabase, readLockout, writeLockout } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { attemptPin } from '../src/db/pin';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { initializeVault } from '../src/db/session';
import { openVault } from '../src/crypto/vault';

let n = 0;
const PIN = 'Girassol azul 42!';
const WRONG = 'Cafe com leite 15!';
const NEW_PIN = 'Lua cheia 7301!';
const T0 = 1_000_000;
const input = { code: 'ML1', carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' };

type Kind = 'v2' | 'v4';
const makers = { v2: initializeVaultV2, v4: initializeVault };
let kind: Kind = 'v2';

async function fresh() {
  const db = await openDatabase(`pin-${++n}`);
  const key = await makers[kind](db, PIN);
  return { db, key };
}

// O bloqueio progressivo e o desbloqueio valem igual no cofre antigo (v2) e no que o app cria hoje (v4).
describe.each(['v2', 'v4'] as const)('attemptPin (cofre %s)', (k) => {
  beforeEach(() => {
    kind = k;
  });
  it('PIN certo devolve a chave e zera bloqueio anterior', async () => {
    const { db } = await fresh();
    await writeLockout(db, { failures: 3, lockedUntil: 0 });
    const r = await attemptPin(db, PIN, () => T0, undefined, { lock: 0 });
    expect(r.ok).toBe(true);
    expect(await readLockout(db)).toEqual({ failures: 0, lockedUntil: 0 });
  }, 30_000);

  it('PIN errado soma falha, sem atraso abaixo de 5', async () => {
    const { db } = await fresh();
    const r = await attemptPin(db, WRONG, () => T0, undefined, { lock: 0 });
    expect(r).toEqual({ ok: false, reason: 'wrong', failures: 1, lockedUntil: T0 });
    expect(await readLockout(db)).toEqual({ failures: 1, lockedUntil: T0 });
  }, 30_000);

  it('5ª falha bloqueia; durante o bloqueio não soma nem zera', async () => {
    const { db } = await fresh();
    await writeLockout(db, { failures: 4, lockedUntil: 0 });
    const r = await attemptPin(db, WRONG, () => T0, undefined, { lock: 0 });
    expect(r).toEqual({ ok: false, reason: 'wrong', failures: 5, lockedUntil: T0 + 30_000 });
    expect(lockoutDelayMs(5)).toBe(30_000);

    const again = await attemptPin(db, WRONG, () => T0 + 10_000, undefined, { lock: 0 });
    expect(again).toEqual({ ok: false, reason: 'locked', lockedUntil: T0 + 30_000 });
    const right = await attemptPin(db, PIN, () => T0 + 10_000, undefined, { lock: 0 });
    expect(right).toEqual({ ok: false, reason: 'locked', lockedUntil: T0 + 30_000 });
    expect(await readLockout(db)).toEqual({ failures: 5, lockedUntil: T0 + 30_000 });
  }, 30_000);

  it('após o bloqueio, nova falha conta a 6ª', async () => {
    const { db } = await fresh();
    await writeLockout(db, { failures: 5, lockedUntil: T0 + 30_000 });
    const r = await attemptPin(db, WRONG, () => T0 + 30_000, undefined, { lock: 0 });
    expect(r).toEqual({ ok: false, reason: 'wrong', failures: 6, lockedUntil: T0 + 30_000 + lockoutDelayMs(6) });
  }, 30_000);

  it('duas tentativas erradas simultâneas contam 2 falhas', async () => {
    const { db } = await fresh();
    const [a, b] = await Promise.all([attemptPin(db, WRONG, () => T0, undefined, { lock: 0 }), attemptPin(db, WRONG, () => T0, undefined, { lock: 0 })]);
    expect(a).toMatchObject({ ok: false, reason: 'wrong' });
    expect(b).toMatchObject({ ok: false, reason: 'wrong' });
    expect((await readLockout(db)).failures).toBe(2);
  }, 60_000);

  it('acerto zera as falhas (inclusive junto de uma tentativa errada)', async () => {
    const { db } = await fresh();
    await writeLockout(db, { failures: 2, lockedUntil: 0 });
    const r = await attemptPin(db, PIN, () => T0, undefined, { lock: 0 });
    expect(r.ok).toBe(true);
    expect(await readLockout(db)).toEqual({ failures: 0, lockedUntil: 0 });
  }, 30_000);

  it('sem cabeçalho lança UserError', async () => {
    const db = await openDatabase(`pin-${++n}`);
    await expect(attemptPin(db, PIN, () => T0, undefined, { lock: 0 })).rejects.toBeInstanceOf(UserError);
  });

  it('o registro de bloqueio não contém o PIN', async () => {
    const { db } = await fresh();
    await attemptPin(db, WRONG, () => T0, undefined, { lock: 0 });
    expect(JSON.stringify(await readLockout(db))).not.toContain(WRONG);
  }, 30_000);
});

describe('Session.checkPin', () => {
  beforeEach(() => {
    kind = 'v2';
  });
  it('acerto não altera a sessão', async () => {
    const { db, key } = await fresh();
    const session = await Session.open(db, key);
    await session.setOperator('Ana');
    expect(await session.checkPin(PIN)).toEqual({ ok: true });
    const p = await session.receive(input);
    await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
    const reopened = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!));
    expect(reopened.get(p.id)?.status).toBe('entregue');
  }, 30_000);

  it('falha é contada no bloqueio', async () => {
    const { db, key } = await fresh();
    const session = await Session.open(db, key);
    const r = await session.checkPin(WRONG);
    expect(r).toMatchObject({ ok: false, reason: 'wrong', failures: 1 });
    expect((await readLockout(db)).failures).toBe(1);
    expect(await session.lockedUntil()).toBeLessThanOrEqual(Date.now());
  }, 30_000);

  it('após changePin, vale só o PIN novo', async () => {
    const { db, key } = await fresh();
    const session = await Session.open(db, key);
    await session.changePin(PIN, (kind === 'v2' ? 'Lua cheia 7301!' : NEW_PIN));
    expect(await session.checkPin(PIN)).toMatchObject({ ok: false, reason: 'wrong' });
    expect(await session.checkPin((kind === 'v2' ? 'Lua cheia 7301!' : NEW_PIN))).toEqual({ ok: true });
  }, 60_000);
});
