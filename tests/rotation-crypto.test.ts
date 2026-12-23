import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createSharedLockVault, rewrapAllLocks, openAdminLock, closeAdmin } from '../src/crypto/locks';
import { openPendingRotation, parsePendingRotation, pendingRotationAad, sealPendingRotation, sealPendingRotationV4 } from '../src/crypto/rotation';
import { createVault, openVault, openVaultWithExtra, randomBytes, sealMasterWithPin, WrongPinError, keyIdOfMaster } from '../src/crypto/vault';

const PIN = 'Tomate verde 4829!';
const UUID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const body = { hello: 'world' };

describe('pending-rotation (cripto)', () => {
  it('sela e abre com o mesmo PIN; as chaves abrem o mesmo M′ que o cofre v2 normal', async () => {
    const m = randomBytes(32);
    const { record, keys } = await sealPendingRotation(PIN, m, UUID, body);
    const opened = await openPendingRotation(PIN, record, 0);
    expect(opened.body).toEqual(body);
    expect(Array.from(opened.keys.keyId)).toEqual(Array.from(keys.keyId));
    expect(Array.from(keys.keyId)).toEqual(Array.from(await keyIdOfMaster(m)));
    const viaVault = await openVault(PIN, record.next);
    expect(Array.from(viaVault.keyId!)).toEqual(Array.from(keys.keyId));
    expect(record.postedAt).toBeUndefined();
  });

  it('PIN errado ou rotationId trocado: WrongPinError', async () => {
    const { record } = await sealPendingRotation(PIN, randomBytes(32), UUID, body);
    await expect(openPendingRotation('11223344', record, 0)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openPendingRotation(PIN, { ...record, rotationId: OTHER }, 0)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('o corpo selado não abre com o AAD de outro contexto', async () => {
    const m = randomBytes(32);
    const { header, sealed } = await sealMasterWithPin(PIN, m, body, pendingRotationAad(UUID));
    await expect(openVaultWithExtra(PIN, header, sealed, pendingRotationAad(OTHER))).rejects.toBeInstanceOf(WrongPinError);
    expect((await openVaultWithExtra(PIN, header, sealed, pendingRotationAad(UUID))).extra).toEqual(body);
  });

  it('o M do cofre atual e o M′ são independentes (keyId diferente)', async () => {
    const cur = await createVault(PIN);
    const { keys } = await sealPendingRotation(PIN, randomBytes(32), UUID, body);
    expect(Array.from(keys.keyId)).not.toEqual(Array.from(cur.keys.keyId));
  });

  it('a verificação estrutural aceita o que gravamos e rejeita desvios', async () => {
    const { record } = await sealPendingRotation(PIN, randomBytes(32), UUID, body);
    expect(parsePendingRotation(record)).toEqual(record);
    const posted = { ...record, postedAt: '2026-01-01T10:00:00.000Z' };
    expect(parsePendingRotation(posted)?.postedAt).toBe('2026-01-01T10:00:00.000Z');
    expect(parsePendingRotation({ ...record, postedAt: 'ontem' })).toBeNull();
    expect(parsePendingRotation({ ...record, v: 2 })).toBeNull();
    expect(parsePendingRotation({ ...record, rotationId: 'x' })).toBeNull();
    expect(parsePendingRotation({ ...record, sealed: null })).toBeNull();
    expect(parsePendingRotation({ ...record, next: { ...record.next, salt: new Uint8Array(3) } })).toBeNull();
    expect(parsePendingRotation({ ...record, next: { ...record.next, version: 1 } })).toBeNull();
    expect(parsePendingRotation(null)).toBeNull();
    expect(parsePendingRotation('x')).toBeNull();
  });

  it('v:2 (cofre v4): sela com a chave de M′, abre com o mesmo PIN, recusa PIN errado, id trocado e fechadura inexistente', async () => {
    const { header } = await createSharedLockVault(PIN);
    const admin = await openAdminLock(header, 0, PIN);
    let next;
    try {
      const m = randomBytes(32);
      try {
        next = await rewrapAllLocks(header, admin, m, { keep: [0] });
      } finally {
        m.fill(0);
      }
    } finally {
      closeAdmin(admin);
    }
    const record = await sealPendingRotationV4(next, UUID, body);
    expect(record.v).toBe(2);
    expect(record.next.epoch).toBe(header.epoch + 1);
    const opened = await openPendingRotation(PIN, record, 0);
    expect(opened.body).toEqual(body);
    await expect(openPendingRotation('11223344', record, 0)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openPendingRotation(PIN, { ...record, rotationId: OTHER }, 0)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openPendingRotation(PIN, record, 5)).rejects.toBeInstanceOf(WrongPinError);
    expect(parsePendingRotation(record)).toEqual(record);
    expect(parsePendingRotation({ ...record, next: { ...record.next, locks: [] } })).toBeNull();
    expect(parsePendingRotation({ ...record, next: { ...record.next, extra: 1 } })).toBeNull();
    expect(parsePendingRotation({ ...record, v: 1 })).toBeNull(); // v1 exige cabeçalho v2
  });
});
