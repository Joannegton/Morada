import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isVaultHeaderV4, openVaultLock, rotateAdminKey, openAdminLock, closeAdmin, type VaultHeaderV4 } from '../src/crypto/locks';
import { openPendingRotation, pendingRotationAad, sealPendingRotation, sealPendingRotationV4, type PendingRotationV2 } from '../src/crypto/rotation';
import { createSharedLockVault } from '../src/crypto/locks';
import { openEnvelope } from '../src/crypto/envelope';
import { fromHex } from '../src/crypto/keys';
import { fromBase64 } from '../src/domain/base64url';
import { ROTATION_PENDING_TEXT } from '../src/domain/rotation';
import { statusText } from '../src/domain/sync-status';
import { parseBackup, restoreIntoLocked } from '../src/db/backup';
import { UnreadableRecordsError } from '../src/db/rekey';
import { startPairing } from '../src/db/sync-pair-host';
import { RotationNeedCodeError, RotationRefusedError } from '../src/db/sync-rotation';
import { readAllMeta } from './helpers/raw-db';
import { validSyncConfig } from './helpers/sync-config';
import { decryptJson, randomBytes, WrongPinError } from '../src/crypto/vault';
import { RotationAppliedError, RotationUnreadableError, UserError, VaultKeyMismatchError } from '../src/errors';
import { toBase64Url } from '../src/domain/base64url';
import { formatRecoveryCode } from '../src/domain/recovery-code';
import { parseSealedRotation } from '../src/domain/rotation';
import { readLockout } from '../src/db/database';
import { attemptPin } from '../src/db/pin';
import { Session } from '../src/db/session';
import { prepareRecovery } from '../src/db/sync-recovery';
import { discardUnreadableRotation, prepareRotation, resumeRotation, type RotationRun } from '../src/db/sync-rotation';
import { readPendingRotation } from '../src/db/sync-store';
import { assertVaultEpoch, readStoredHeader, useMarkerStorage, vaultV4MarkerEpoch, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { createFakeSyncServer } from './helpers/fake-sync-server';
import { activateV4, newDevice, C, newDeviceV4, pkgInput, SYNC_PIN, sync, tinyPng, type TestDevice } from './helpers/sync-harness';

/**
 * ID-057c: troca de chave do condomínio (ID-040) no cofre v4. `PendingRotation` v2 com `next` v4 assinado (epoch + 1), selado com a
 * chave de dados de M′. Mesmos cenários do `sync-rotation.test.ts` (preparar, retomar com o mesmo PIN, adotar, corrida), mais o ajuste 7
 * da segurança: `v:1` sobre cabeçalho v4 é ilegível e nunca é adotado. O código de recuperação de teste é gerado, nunca fixo.
 */

const NOW = () => Date.now();
const WRONG_PIN = '11223344';
const NEW_PIN = 'Barco amarelo 73!';

// Poucas iterações só aqui; o cabeçalho continua dizendo 600 mil (produção).
const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
beforeAll(() => {
  crypto.subtle.deriveKey = ((algorithm: Pbkdf2Params, ...rest: unknown[]) =>
    (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)(
      algorithm.name === 'PBKDF2' ? { ...algorithm, iterations: 1000 } : algorithm,
      ...rest,
    )) as typeof crypto.subtle.deriveKey;
});
afterAll(() => {
  crypto.subtle.deriveKey = originalDeriveKey;
});

let marker: Map<string, string>;
beforeEach(() => {
  marker = new Map<string, string>();
  useMarkerStorage({
    getItem: (k: string) => marker.get(k) ?? null,
    setItem: (k: string, v: string) => void marker.set(k, v),
    removeItem: (k: string) => void marker.delete(k),
  } as Storage);
});
afterEach(() => {
  useMarkerStorage(undefined);
  vi.restoreAllMocks();
});

const codes = (d: TestDevice): string[] => d.session.list().map((p) => p.code).sort();
const pendingOf = (d: TestDevice) => d.db.get('meta', 'pending-rotation') as Promise<PendingRotationV2 | undefined>;
const headerOf = async (d: TestDevice) => (await readStoredHeader(d.db)) as VaultHeaderV4;

/** Aparelho v4 sincronizado, com dados e um código de recuperação gerado na hora. */
async function condo() {
  const server = createFakeSyncServer();
  const a = await newDeviceV4(server);
  await activateV4(a);
  await sync(a);
  const p = await a.session.receive(pkgInput('AAA111', '101'));
  await a.session.receive(pkgInput('AAA222', '102'));
  await a.session.deliver([p.id], 'João', tinyPng());
  const draft = await prepareRecovery(a.session, a.deps, { pin: SYNC_PIN });
  await draft.commit();
  await sync(a);
  return { server, a, code: draft.code, signatureId: a.session.get(p.id)!.signatureId! };
}

const prepare = (a: TestDevice, code: string, pin = SYNC_PIN): Promise<RotationRun> =>
  prepareRotation(a.session, a.deps, { pin, currentCode: code, engine: a.engine });

/** "Reiniciar o app": sessão nova do mesmo banco, aberta com o PIN pela fechadura 0. */
async function restart(d: TestDevice): Promise<Session> {
  const r = await attemptPin(d.db, SYNC_PIN, NOW, C, { lock: 0 });
  if (!r.ok) throw new Error('deveria abrir');
  const s = await Session.open(d.db, r.key, C);
  await s.setOperator('Porteiro');
  return s;
}

describe('preparar', () => {
  it('grava v:2 com next v4 assinado (epoch + 1, mesma fechadura), selado com a chave de M′; nada vai ao servidor', async () => {
    const { server, a, code } = await condo();
    const before = await headerOf(a);
    const requests = server.requests.length;
    const run = await prepare(a, code);
    expect(server.requests.slice(requests).filter((r) => r.path.startsWith('/v1/rotation'))).toHaveLength(0);
    expect(run.posted).toBe(false);

    const rec = (await pendingOf(a))!;
    expect(rec.v).toBe(2);
    expect(isVaultHeaderV4(rec.next)).toBe(true);
    expect(rec.next.epoch).toBe(before.epoch + 1);
    expect(rec.next.locks.map((l) => l.number)).toEqual(before.locks.map((l) => l.number));
    expect(toBase64Url(rec.next.keyId)).not.toBe(toBase64Url(before.keyId));
    // o cabeçalho gravado do cofre não mudou até a adoção
    expect((await headerOf(a)).epoch).toBe(before.epoch);
    // o selado abre com a chave de dados de M′ e o AAD v2 (e só com ele)
    const keys = await openVaultLock(rec.next, 0, SYNC_PIN);
    const body = parseSealedRotation(await decryptJson<unknown>(keys.data, rec.sealed, pendingRotationAad(rec.rotationId, 2)));
    expect(body?.code).toBe(run.code);
    await expect(decryptJson(keys.data, rec.sealed, pendingRotationAad(rec.rotationId, 1))).rejects.toThrow();
    expect(await readPendingRotation(a.db)).not.toBeNull();
  });

  it('PIN errado conta no bloqueio e não grava nada', async () => {
    const { a, code } = await condo();
    await expect(prepare(a, code, WRONG_PIN)).rejects.toBeInstanceOf(WrongPinError); // um só PBKDF2: withAdmin confere o PIN
    expect((await readLockout(a.db)).failures).toBe(1);
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('só uma troca por vez, mesmo com dois preparos ao mesmo tempo (corrida)', async () => {
    const { a, code } = await condo();
    const results = await Promise.allSettled([prepare(a, code), prepare(a, code)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await a.session.hasPendingRotation()).toBe(true);
  });

  it('o cabeçalho mudou entre o embrulho de M′ e a gravação: não prepara', async () => {
    const { a, code } = await condo();
    const real = a.session.rewrapForRotation.bind(a.session);
    vi.spyOn(a.session, 'rewrapForRotation').mockImplementationOnce(async (pin, m) => {
      const r = await real(pin, m);
      await a.session.changePin(SYNC_PIN, NEW_PIN); // outra operação grava um cabeçalho novo (com sync: só rotateAdminKey)
      return r;
    });
    await expect(prepare(a, code)).rejects.toThrow();
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('com troca pendente, nenhuma operação de fechadura é permitida (troca de PIN)', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    await expect(a.session.changePin(SYNC_PIN, NEW_PIN)).rejects.toThrow('troca de chave em andamento');
    expect(await a.session.hasPendingRotation()).toBe(true);
  });
});

describe('retomar', () => {
  it('depois de reiniciar, o mesmo PIN abre `next` e R′ aparece de novo; PIN errado conta no bloqueio', async () => {
    const { a, code } = await condo();
    const run = await prepare(a, code);
    const shown = run.code;
    const s2 = await restart(a);
    expect((await readLockout(a.db)).failures).toBe(0);
    await expect(resumeRotation(s2, a.deps, { pin: WRONG_PIN })).rejects.toBeInstanceOf(WrongPinError);
    expect((await readLockout(a.db)).failures).toBe(1);
    const again = await resumeRotation(s2, a.deps, { pin: SYNC_PIN });
    expect(again?.code).toBe(shown);
    expect((await readLockout(a.db)).failures).toBe(0);
  });

  it('sem pendente não há o que retomar', async () => {
    const { a } = await condo();
    expect(await resumeRotation(a.session, a.deps, { pin: SYNC_PIN })).toBeNull();
  });

  it('pendente com selado alterado não abre (PIN certo não conta como erro)', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    const rec = (await pendingOf(a))!;
    const data = new Uint8Array(rec.sealed.data.slice(0));
    data[0] = data[0]! ^ 0xff;
    await a.db.put('meta', { ...rec, sealed: { iv: rec.sealed.iv, data: data.buffer } } as never, 'pending-rotation');
    await expect(resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationUnreadableError);
    expect((await readLockout(a.db)).failures).toBe(0);
    await a.session.discardUnreadableRotation(SYNC_PIN);
    expect(await a.session.hasPendingRotation()).toBe(false);
  });
});

describe('adotar', () => {
  it('no 200 grava `next`, recifra tudo, regrava o canário, atualiza o marcador e a sessão reabre com o mesmo PIN', async () => {
    const { server, a, code, signatureId } = await condo();
    const before = await headerOf(a);
    const oldKeyId = toBase64Url(a.session.syncKeys().keyId);
    const run = await prepare(a, code);
    const next = (await pendingOf(a))!.next;
    await run.commit();

    expect(run.done).toBe(true);
    expect(await a.session.hasPendingRotation()).toBe(false);
    const after = await headerOf(a);
    expect(after.epoch).toBe(before.epoch + 1);
    expect(toBase64Url(after.keyId)).toBe(toBase64Url(next.keyId));
    expect(toBase64Url(after.keyId)).not.toBe(oldKeyId);
    expect(server.keyId()).toBe(toBase64Url(after.keyId));
    expect(vaultV4MarkerEpoch()).toBe(after.epoch);

    // dados legíveis na sessão atual e numa sessão nova; canário confere
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
    expect((await a.session.loadSignature(signatureId)).size).toBeGreaterThan(0);
    const keys = await openVaultLock(after, 0, SYNC_PIN);
    await assertVaultEpoch(keys.data, after, (await a.db.get('meta', VAULT_EPOCH_KEY)) as never);
    const reopened = await restart(a);
    expect(toBase64Url(reopened.syncKeys().keyId)).toBe(toBase64Url(after.keyId));
    expect(codes({ ...a, session: reopened })).toEqual(['AAA111', 'AAA222']);
  });

  it('cabeçalho que mudou entre preparar e adotar é recusado: nada é gravado e o pendente fica', async () => {
    const { a, code } = await condo();
    const run = await prepare(a, code);
    // Outra janela grava outro cabeçalho v4 válido (PIN novo) por cima.
    const h = await headerOf(a);
    const admin = await openAdminLock(h, 0, SYNC_PIN);
    let changed: VaultHeaderV4;
    try {
      changed = await rotateAdminKey(h, admin, [{ number: 0, currentPin: SYNC_PIN, newPin: NEW_PIN }]);
    } finally {
      closeAdmin(admin);
    }
    await a.db.put('meta', changed, 'vault');
    await expect(run.commit()).rejects.toThrow();
    expect(toBase64Url((await headerOf(a)).signature)).toBe(toBase64Url(changed.signature)); // nada foi sobrescrito
    expect(await a.session.hasPendingRotation()).toBe(true);
  });

  it('next que não é a sucessão direta (epoch) é recusado na adoção', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    const rec = (await pendingOf(a))!;
    const keys = await openVaultLock(rec.next, 0, SYNC_PIN);
    const stale = { ...rec.next, epoch: rec.next.epoch + 1 };
    await expect(a.session.adoptRotatedMaster({ header: stale, keys }, async () => () => undefined)).rejects.toBeInstanceOf(UserError);
    expect((await headerOf(a)).epoch).toBe(rec.next.epoch - 1);
  });
});

describe('registro ilegível', () => {
  it('malformado (next sem fechaduras, v desconhecido) é ilegível; só o PIN descarta', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    const rec = (await pendingOf(a))!;
    await a.db.put('meta', { ...rec, next: { ...rec.next, locks: [] } } as never, 'pending-rotation');
    expect(await a.session.pendingRotationState()).toBe('unreadable');
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(await resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN })).toBeNull();
    await a.db.put('meta', { ...rec, v: 3 } as never, 'pending-rotation');
    expect(await a.session.pendingRotationState()).toBe('unreadable');
    await expect(a.session.discardUnreadableRotation(WRONG_PIN)).rejects.toBeInstanceOf(WrongPinError);
    await a.session.discardUnreadableRotation(SYNC_PIN);
    expect(await a.session.pendingRotationState()).toBe('none');
  });

  it('ajuste 7: `v:1` (cabeçalho v2) sobre cofre v4 é ilegível, vai para o descarte e nunca é adotado', async () => {
    const { server, a } = await condo();
    const { record } = await sealPendingRotation(SYNC_PIN, randomBytes(32), crypto.randomUUID(), { qualquer: 'coisa' });
    await a.db.put('meta', record as never, 'pending-rotation');

    expect(await readPendingRotation(a.db)).toBeNull();
    expect(await a.session.pendingRotationState()).toBe('unreadable');
    expect(await a.session.hasPendingRotation()).toBe(true); // continua bloqueando o resto
    expect(await resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN })).toBeNull();

    // adoção direta com cabeçalho v2 sobre sessão v4: recusada, o cofre continua v4
    const opened = await openPendingRotation(SYNC_PIN, record, 0);
    const epoch = (await headerOf(a)).epoch;
    await expect(a.session.adoptRotatedMaster({ header: record.next, keys: opened.keys }, async () => () => undefined)).rejects.toBeInstanceOf(UserError);
    expect((await headerOf(a)).version).toBe(4);
    expect((await headerOf(a)).epoch).toBe(epoch);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);

    // o motor só sonda; o descarte pelo fluxo normal (sem postedAt) apaga sem tocar no servidor
    const requests = server.requests.length;
    expect(await discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).toEqual({ concluded: false });
    expect(server.requests.slice(requests).filter((r) => r.path.startsWith('/v1/rotation'))).toHaveLength(0);
    expect(await a.session.pendingRotationState()).toBe('none');
  });

  it('o `v:1` sobre v4 não é adotado nem quando o PIN abriria o selado (a retomada devolve null)', async () => {
    const { a } = await condo();
    const { record } = await sealPendingRotation(SYNC_PIN, randomBytes(32), crypto.randomUUID(), {});
    await a.db.put('meta', { ...record, postedAt: new Date().toISOString() } as never, 'pending-rotation');
    expect(await a.session.openPendingRotation(SYNC_PIN)).toBeNull();
  });
});

// ---------- revisão: adulteração do `next`, âncora, retomada que conclui, bloqueios, servidor ----------

const flip = <T extends Uint8Array | ArrayBuffer>(b: T): T => {
  const c = b instanceof Uint8Array ? new Uint8Array(b) : new Uint8Array(b.slice(0));
  c[0] = c[0]! ^ 0xff;
  return (b instanceof Uint8Array ? c : c.buffer) as T;
};
const TAMPERS: Record<string, (n: VaultHeaderV4) => VaultHeaderV4> = {
  assinatura: (n) => ({ ...n, signature: flip(n.signature) }),
  wrappedM: (n) => ({ ...n, locks: n.locks.map((l, i) => (i === 0 ? { ...l, wrappedM: { ...l.wrappedM, data: flip(l.wrappedM.data) } } : l)) }),
  verificador: (n) => ({ ...n, verifier: { ...n.verifier, data: flip(n.verifier.data) } }),
};
const tamper = async (a: TestDevice, kind: string): Promise<void> => {
  const rec = (await pendingOf(a))!;
  await a.db.put('meta', { ...rec, next: TAMPERS[kind]!(rec.next) } as never, 'pending-rotation');
};

describe.each(Object.keys(TAMPERS))('`next` adulterado (%s)', (kind) => {
  it('sem postedAt: RotationUnreadableError sem contar tentativa, e o PIN descarta', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    await tamper(a, kind);
    await expect(resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationUnreadableError);
    expect((await readLockout(a.db)).failures).toBe(0);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(await discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).toEqual({ concluded: false });
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect((await readLockout(a.db)).failures).toBe(0);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('com postedAt e o servidor não aplicou (404): descarta', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    await tamper(a, kind);
    expect(await discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).toEqual({ concluded: false });
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect((await readLockout(a.db)).failures).toBe(0);
  });

  it('com postedAt e o servidor aplicou (200): RotationAppliedError, nada é apagado', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    await tamper(a, kind);
    await expect(discardUnreadableRotation(a.session, a.deps, { pin: SYNC_PIN })).rejects.toBeInstanceOf(RotationAppliedError);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect((await readLockout(a.db)).failures).toBe(0);
  });
});

describe('âncora do `next` e geração do registro', () => {
  it('`next` assinado com outro par (fechadura recriada com o mesmo PIN) é ilegível e recusado na adoção', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    const rec = (await pendingOf(a))!;
    const before = await headerOf(a);
    const other = await createSharedLockVault(SYNC_PIN); // mesma fechadura 0, mesmo PIN, par novo
    const forged = { ...other.header, epoch: before.epoch + 1 };
    await expect(a.session.adoptRotatedMaster({ header: forged, keys: other.keys }, async () => () => undefined)).rejects.toBeInstanceOf(UserError);
    expect(toBase64Url((await headerOf(a)).signature)).toBe(toBase64Url(before.signature));
    // e como registro gravado
    await a.db.put('meta', { ...rec, next: forged } as never, 'pending-rotation');
    expect(await readPendingRotation(a.db)).toBeNull();
    expect(await a.session.pendingRotationState()).toBe('unreadable');
  });

  it('`v:2` sobre cofre v2 é ilegível', async () => {
    const server = createFakeSyncServer();
    const d = await newDevice(server);
    const v4 = await createSharedLockVault(SYNC_PIN);
    const rec = await sealPendingRotationV4({ header: v4.header, keys: v4.keys }, crypto.randomUUID(), {});
    await d.db.put('meta', rec as never, 'pending-rotation');
    expect(await readPendingRotation(d.db)).toBeNull();
    expect(await d.session.pendingRotationState()).toBe('unreadable');
    await d.session.discardUnreadableRotation(SYNC_PIN);
    expect(await d.session.pendingRotationState()).toBe('none');
  });
});

describe('retomada que conclui e sync depois da troca', () => {
  it('queda depois do 200 e antes do commit local: o desbloqueio conclui; dados, canário, marcador e o próximo ciclo (rids novos)', async () => {
    const { server, a, code, signatureId } = await condo();
    const oldRids = new Set(server.records().keys());
    const before = await headerOf(a);
    const run = await prepare(a, code);
    const shown = run.code;
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    const s2 = await restart(a);
    const again = (await resumeRotation(s2, a.deps, { pin: SYNC_PIN }))!;
    expect(again.code).toBe(shown);
    expect(await again.resume()).toBe('done');
    expect(await s2.hasPendingRotation()).toBe(false);
    const after = await headerOf(a);
    expect(after.epoch).toBe(before.epoch + 1);
    expect(toBase64Url(s2.syncKeys().keyId)).toBe(server.keyId());
    expect(codes({ ...a, session: s2 })).toEqual(['AAA111', 'AAA222']);
    expect((await s2.loadSignature(signatureId)).size).toBeGreaterThan(0);
    const keys = await openVaultLock(after, 0, SYNC_PIN);
    await assertVaultEpoch(keys.data, after, (await a.db.get('meta', VAULT_EPOCH_KEY)) as never);
    expect(vaultV4MarkerEpoch()).toBe(after.epoch);
    // próximo ciclo: tudo reenviado com rids novos, abrindo com as chaves novas
    const t2 = { ...a, session: s2, engine: (await import('../src/db/sync-engine')).createSyncEngine(s2, { transport: a.transport, origin: server.origin, now: () => a.clock.now }) };
    await sync(t2);
    const newRids = [...server.records().keys()];
    expect(newRids.some((r) => oldRids.has(r))).toBe(false);
    const k = s2.syncKeys();
    for (const [rid, rec] of server.records()) expect((await openEnvelope(k.data, k.rid, server.condoId()!, fromHex(rid)!, fromBase64(rec.blob)!)).ok).toBe(true);
  });

  it('queda antes do 200 com o servidor tendo aplicado: o mesmo rotationId é idempotente e conclui; depois o sync usa rids novos', async () => {
    const { server, a, code } = await condo();
    const oldRids = new Set(server.records().keys());
    const run = await prepare(a, code);
    const rid = (await pendingOf(a))!.rotationId;
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(server.lastRotationId()).toBe(rid);
    await run.commit();
    expect(run.done).toBe(true);
    expect(server.events().filter((e) => e.type === 'key-rotated')).toHaveLength(1);
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
    const after = await headerOf(a);
    expect(vaultV4MarkerEpoch()).toBe(after.epoch);
    await sync(a);
    const rids = [...server.records().keys()];
    expect(rids.some((r) => oldRids.has(r))).toBe(false);
    expect(rids.length).toBeGreaterThanOrEqual(oldRids.size);
    const k = a.session.syncKeys();
    for (const [r, rec] of server.records()) expect((await openEnvelope(k.data, k.rid, server.condoId()!, fromHex(r)!, fromBase64(rec.blob)!)).ok).toBe(true);
    expect((await restart(a)).list()).toHaveLength(2);
  });

  it('reiniciar depois de queda sem resposta: não aplicou, pede o código e repete o mesmo pedido', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    const again = (await resumeRotation(await restart(a), a.deps, { pin: SYNC_PIN }))!;
    expect(again.uncertain).toBe(true);
    expect(await again.resume()).toBe('not-applied');
    await expect(again.commit()).rejects.toBeInstanceOf(RotationNeedCodeError);
    await again.commit(code);
    expect(again.done).toBe(true);
  });
});

describe('cancelar', () => {
  it('sem envio: descarta sem falar com o servidor e o código atual segue valendo', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    const before = server.requests.length;
    expect(await run.cancel()).toBe('discarded');
    expect(server.requests.length).toBe(before);
    expect(await a.session.hasPendingRotation()).toBe(false);
    expect((await headerOf(a)).version).toBe(4);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });

  it('com envio e o servidor já aplicou: conclui em vez de descartar M′', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(await run.cancel()).toBe('done');
    expect(toBase64Url(a.session.syncKeys().keyId)).toBe(server.keyId());
  });

  it('com envio que não chegou ao servidor (404): descarta', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.failBefore('/v1/rotation', 1);
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    expect(await run.cancel()).toBe('discarded');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });
});

describe('com troca pendente nenhuma operação com M ou fechadura roda', () => {
  const blocked = 'troca de chave';
  it.each([
    ['trocar o PIN', (a: TestDevice) => a.session.changePin(SYNC_PIN, NEW_PIN)],
    ['renovar o M local', (a: TestDevice) => a.session.renewLocalMaster(SYNC_PIN)],
    ['reparar', (a: TestDevice) => a.session.repair(SYNC_PIN)],
    ['entrar num condomínio com dados', (a: TestDevice) => a.session.joinCondoWithData(SYNC_PIN, randomBytes(32), validSyncConfig(), { saveBackup: async () => undefined })],
    ['entregar M para parear', (a: TestDevice) => a.session.masterForPairing(SYNC_PIN)],
    ['abrir um pareamento', (a: TestDevice) => startPairing(a.session, a.deps, { pin: SYNC_PIN })],
    [
      'restaurar um backup',
      async (a: TestDevice) => restoreIntoLocked(a.db, parseBackup(await (await a.session.backup(SYNC_PIN)).text()), SYNC_PIN, { number: 0, pin: SYNC_PIN }, C),
    ],
  ])('%s é recusado e nada muda', async (_nome, op) => {
    const { a, code } = await condo();
    await prepare(a, code);
    const header = await headerOf(a);
    await expect(op(a)).rejects.toThrow(new RegExp(blocked, 'i'));
    expect(toBase64Url((await headerOf(a)).signature)).toBe(toBase64Url(header.signature));
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(codes(a)).toEqual(['AAA111', 'AAA222']);
  });
});

describe('registros corrompidos (R8 estrito)', () => {
  const corrupt = async (a: TestDevice): Promise<void> => {
    const victim = (await a.db.getAll('packages'))[0]!;
    await a.db.put('packages', { ...victim, data: new Uint8Array(victim.data.byteLength).buffer });
  };

  it('antes do envio: nada é enviado e o pendente fica', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    await corrupt(a);
    await expect(run.commit()).rejects.toBeInstanceOf(UnreadableRecordsError);
    expect(server.lastRotationId()).toBeNull();
    expect(run.posted).toBe(false);
    expect(await a.session.hasPendingRotation()).toBe(true);
  });

  it('depois do 200: a ativação aborta sem gravar e o pendente fica', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    await corrupt(a);
    const header = await headerOf(a);
    const canary = await a.db.get('meta', VAULT_EPOCH_KEY);
    const syncStore = await a.db.getAll('sync');
    await expect(run.resume()).rejects.toBeInstanceOf(UnreadableRecordsError);
    expect(toBase64Url((await headerOf(a)).signature)).toBe(toBase64Url(header.signature));
    expect(await a.db.get('meta', VAULT_EPOCH_KEY)).toEqual(canary);
    expect(await a.db.getAll('sync')).toEqual(syncStore);
    expect(await a.session.hasPendingRotation()).toBe(true);
  });

  it.each([
    ['audit', VaultKeyMismatchError],
    ['sync-config', UserError], // ilegível = "sync desligada" antes mesmo da ativação: recusa sem gravar
  ])('auxiliar corrompido (%s): a ativação aborta e nada é gravado', async (aux, expected) => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.dropNextResponse('/v1/rotation');
    await expect(run.commit()).rejects.toThrow('Sem conexão');
    const keys = (await a.db.getAllKeys('meta')).map(String);
    const key = aux === 'audit' ? keys.find((k) => k.startsWith('audit:')) : 'sync-config';
    if (!key) throw new Error('sem auxiliar para corromper');
    const rec = (await a.db.get('meta', key as never)) as unknown as { data: ArrayBuffer };
    await a.db.put('meta', { ...rec, data: new Uint8Array(rec.data.byteLength).buffer } as never, key as never);
    const header = await headerOf(a);
    const canary = await a.db.get('meta', VAULT_EPOCH_KEY);
    await expect(run.resume()).rejects.toBeInstanceOf(expected);
    expect(toBase64Url((await headerOf(a)).signature)).toBe(toBase64Url(header.signature));
    expect(await a.db.get('meta', VAULT_EPOCH_KEY)).toEqual(canary);
    expect(await a.session.hasPendingRotation()).toBe(true);
  });
});

describe('segurança, backup, motor e servidor', () => {
  it('o pendente fica fora do backup', async () => {
    const { a, code } = await condo();
    await prepare(a, code);
    const rotationId = (await pendingOf(a))!.rotationId;
    const text = await (await a.session.backup(SYNC_PIN)).text();
    expect(text.includes(rotationId)).toBe(false);
    expect(text.includes('pending')).toBe(false);
  });

  it('varredura: nem R, nem R′, nem M′ ficam em claro no IndexedDB, antes e depois da troca', async () => {
    const { a, code } = await condo();
    const material: Uint8Array[] = [];
    const real = crypto.subtle.importKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((format: string, data: unknown, ...rest: unknown[]) => {
      if (format === 'raw' && data instanceof Uint8Array && data.length === 32 && rest[0] === 'HKDF') material.push(new Uint8Array(data));
      return (real as (...x: unknown[]) => Promise<CryptoKey>)(format, data, ...rest);
    }) as typeof crypto.subtle.importKey);
    const run = await prepare(a, code);
    const shown = run.code;
    const scan = async (): Promise<void> => {
      const all: unknown[] = [...(await readAllMeta(a.db))];
      for (const store of ['packages', 'signatures', 'contacts'] as const) all.push(await a.db.getAll(store));
      const text = JSON.stringify(all, (_k, v: unknown) => (v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)).join(',') : ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength)).join(',') : v));
      for (const c of [code, shown]) {
        expect(text.includes(c)).toBe(false);
        expect(text.includes(c.replace(/-/g, ''))).toBe(false);
      }
      expect(material.length).toBeGreaterThan(0);
      for (const m of material) {
        expect(text.includes(Array.from(m).join(','))).toBe(false);
        expect(text.includes(Array.from(m, (x) => x.toString(16).padStart(2, '0')).join(''))).toBe(false);
        expect(text.includes(btoa(String.fromCharCode(...m)))).toBe(false);
      }
    };
    await scan();
    expect(Object.keys((await pendingOf(a))!).sort()).toEqual(['next', 'rotationId', 'sealed', 'v']);
    await run.commit();
    await scan();
    expect(await a.db.get('meta', 'pending-rotation')).toBeUndefined();
  });

  it('o motor fica pausado (só sonda) e volta ao normal depois da ativação, mandando o que mudou no meio', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    await a.session.receive(pkgInput('AAA333', '103'));
    const before = server.requests.length;
    await sync(a);
    expect(server.requests.slice(before).map((r) => `${r.method} ${r.path.replace(/[0-9a-f-]{36}/, ':id')}`)).toEqual(['GET /v1/rotation/:id']);
    expect(statusText(a.engine.status())).toBe(ROTATION_PENDING_TEXT);
    await run.commit();
    await sync(a);
    expect(statusText(a.engine.status())).toBe('Tudo sincronizado.');
    const k = a.session.syncKeys();
    const got: string[] = [];
    for (const [rid, rec] of server.records()) {
      const r = await openEnvelope(k.data, k.rid, server.condoId()!, fromHex(rid)!, fromBase64(rec.blob)!);
      if (r.ok && r.item.kind === 'pkg') got.push(r.item.body.code);
    }
    expect(got.sort()).toEqual(['AAA111', 'AAA222', 'AAA333']);
  });

  it('409 key_mismatch: só resta cancelar', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.forceKeyMismatch();
    await expect(run.commit()).rejects.toBeInstanceOf(RotationRefusedError);
    expect(await a.session.hasPendingRotation()).toBe(true);
    expect(await run.cancel()).toBe('discarded');
    expect(await a.session.hasPendingRotation()).toBe(false);
  });

  it('403 recovery_auth_required mantém o pendente e aceita outro código', async () => {
    const { a, code } = await condo();
    const wrong = formatRecoveryCode(randomBytes(16)); // formato válido, mas não é o do condomínio
    const run = await prepare(a, wrong);
    await expect(run.commit()).rejects.toBeInstanceOf(RotationNeedCodeError);
    expect(await a.session.hasPendingRotation()).toBe(true);
    await run.commit(code);
    expect(run.done).toBe(true);
  });

  it('5xx (503) no envio é incerto: o pendente fica e repetir conclui', async () => {
    const { server, a, code } = await condo();
    const run = await prepare(a, code);
    server.failNext(1);
    await expect(run.commit()).rejects.toThrow();
    expect(await a.session.hasPendingRotation()).toBe(true);
    await run.commit();
    expect(run.done).toBe(true);
  });
});
