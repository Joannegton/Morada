import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { decryptJson, encryptBytes, encryptJson, openVault, WrongPinError } from '../src/crypto/vault';
import { openDatabase, readVaultHeader } from '../src/db/database';
import { initializeVault, Session } from '../src/db/session';
import { exportBackup, InvalidBackupError, parseBackup, restoreBackup, type ParsedBackup } from '../src/db/backup';
import { pkgContext, SETTINGS_CONTEXT, sigContext } from '../src/db/contexts';
import { DEFAULT_SETTINGS } from '../src/domain/types';

let n = 0;
const freshDb = () => openDatabase(`restore-${++n}`);
const PIN = '482915';
const DEST_PIN = '730164';
const input = { code: 'ML1', carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' };

async function makeBackup(): Promise<{ key: CryptoKey; backup: ParsedBackup }> {
  const db = await freshDb();
  const key = await initializeVault(db, PIN);
  const session = await Session.open(db, key);
  await session.setOperator('Ana');
  const p = await session.receive(input);
  await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
  return { key, backup: parseBackup(await (await exportBackup(db)).text()) };
}

async function destinationWithData() {
  const dest = await freshDb();
  const s = await Session.open(dest, await initializeVault(dest, DEST_PIN));
  await s.setOperator('Bia');
  const p = await s.receive({ ...input, code: 'DEST1' });
  return { dest, p, header: (await readVaultHeader(dest))! };
}

async function expectDestinationIntact(dest: Awaited<ReturnType<typeof freshDb>>, id: string, header: unknown) {
  expect(await readVaultHeader(dest)).toEqual(header);
  const s = await Session.open(dest, await openVault(DEST_PIN, (await readVaultHeader(dest))!));
  expect(s.get(id)?.code).toBe('DEST1');
}

describe('restauração de backup: validação antes de apagar', () => {
  it('recusa assinatura com id trocado (AAD quebrada)', async () => {
    const { backup } = await makeBackup();
    backup.signatures[0] = { ...backup.signatures[0]!, id: 'outro-id' };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it.each([
    ['null', null],
    ['lista', []],
    ['autoLockMinutes 0', { autoLockMinutes: 0 }],
  ])('recusa ajustes autênticos com forma inválida: %s', async (_nome, value) => {
    const { key, backup } = await makeBackup();
    backup.settings = { id: 'settings', ...(await encryptJson(key, value, SETTINGS_CONTEXT)) };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('restaura ajustes parciais (backup antigo) completando com o padrão', async () => {
    const { key, backup } = await makeBackup();
    backup.settings = { id: 'settings', ...(await encryptJson(key, { lastOperator: 'Ana' }, SETTINGS_CONTEXT)) };
    const { dest } = await destinationWithData();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    expect(restored.settings).toEqual({ ...DEFAULT_SETTINGS, lastOperator: 'Ana' });
  });

  it('restaura backup com settings: null e zera ajustes do destino', async () => {
    const { backup } = await makeBackup();
    backup.settings = null;
    const { dest } = await destinationWithData();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    expect(restored.settings).toEqual(DEFAULT_SETTINGS);
    expect(await dest.get('meta', 'settings')).toBeUndefined();
  });

  it('recusa encomenda adulterada com InvalidBackupError (não DOMException)', async () => {
    const { backup } = await makeBackup();
    new Uint8Array(backup.packages[0]!.data)[0]! ^= 0xff;
    const { dest, p, header } = await destinationWithData();
    const err = await restoreBackup(dest, backup, PIN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidBackupError);
    expect(err).not.toBeInstanceOf(DOMException);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('recusa encomenda cujo id interno difere do id do registro', async () => {
    const { key, backup } = await makeBackup();
    const rec = backup.packages[0]!;
    const plain = await decryptJson<Record<string, unknown>>(key, rec, pkgContext(rec.id));
    backup.packages[0] = { id: rec.id, ...(await encryptJson(key, { ...plain, id: 'id-interno-diferente' }, pkgContext(rec.id))) };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('recusa encomenda autêntica sem receivedAt e preserva o destino', async () => {
    const { key, backup } = await makeBackup();
    const rec = backup.packages[0]!;
    const { receivedAt: _drop, ...plain } = await decryptJson<Record<string, unknown>>(key, rec, pkgContext(rec.id));
    backup.packages[0] = { id: rec.id, ...(await encryptJson(key, plain, pkgContext(rec.id))) };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('recusa encomenda com signatureId sem assinatura no backup', async () => {
    const { backup } = await makeBackup();
    backup.signatures = [];
    const { dest, p, header } = await destinationWithData();
    const err = await restoreBackup(dest, backup, PIN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidBackupError);
    expect((err as Error).message).toContain('assinatura ausente');
    await expectDestinationIntact(dest, p.id, header);
  });

  it('restaura descartando assinatura órfã', async () => {
    const { key, backup } = await makeBackup();
    const referenced = backup.signatures[0]!.id;
    backup.signatures.push({ id: 'orfa', ...(await encryptBytes(key, new Uint8Array([1, 2, 3]), sigContext('orfa'))) });
    const { dest } = await destinationWithData();
    await restoreBackup(dest, backup, PIN);
    expect(await dest.get('signatures', 'orfa')).toBeUndefined();
    expect(await dest.get('signatures', referenced)).toBeDefined();
  });

  it('PIN errado lança WrongPinError e preserva o destino com dados', async () => {
    const { backup } = await makeBackup();
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, '000001')).rejects.toBeInstanceOf(WrongPinError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('sanidade: backup íntegro restaura e substitui os dados do destino', async () => {
    const { backup } = await makeBackup();
    const { dest, p } = await destinationWithData();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    expect(restored.get(p.id)).toBeUndefined();
    expect(await dest.getAll('packages')).toHaveLength(1);
  });

  it('contextos de AAD distinguem encomenda, assinatura e ajustes', () => {
    expect(sigContext('x')).toBe('sig:x');
    expect(pkgContext('x')).not.toBe(sigContext('x'));
    expect(SETTINGS_CONTEXT).not.toBe(sigContext('settings'));
  });

  it('falha de gravação dentro da transação aborta tudo e preserva o destino', async () => {
    const { backup } = await makeBackup();
    const { dest, p, header } = await destinationWithData();
    const original = IDBObjectStore.prototype.put;
    let calls = 0;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (++calls === 2) throw new Error('falha simulada');
      return original.apply(this, args as Parameters<typeof original>);
    });
    try {
      await expect(restoreBackup(dest, backup, PIN)).rejects.toThrow('falha simulada');
    } finally {
      spy.mockRestore();
    }
    await expectDestinationIntact(dest, p.id, header);
  });
});

describe('parseBackup: arquivo malformado sempre vira InvalidBackupError', () => {
  const b64 = (n: number) => btoa('x'.repeat(n));
  const good = () => ({
    format: 'portaria-encomendas-backup',
    version: 1,
    createdAt: new Date().toISOString(),
    vault: { version: 1, salt: b64(16), iterations: 600_000, verifier: { iv: b64(12), data: b64(20) } },
    settings: null,
    packages: [],
    signatures: [],
  });
  const withVault = (patch: Record<string, unknown>) => {
    const f = good();
    return JSON.stringify({ ...f, vault: { ...f.vault, ...patch } });
  };
  const withTop = (patch: Record<string, unknown>) => JSON.stringify({ ...good(), ...patch });

  it('aceita backup bem formado', () => {
    expect(parseBackup(JSON.stringify(good())).header.salt.length).toBe(16);
  });

  it('aceita o backup gerado pelo app', async () => {
    const { backup } = await makeBackup();
    expect(backup.header.iterations).toBe(600_000);
    expect(backup.packages.length).toBe(1);
    expect(backup.signatures.length).toBe(1);
  });

  it('aceita createdAt ausente', () => {
    const f: Record<string, unknown> = good();
    delete f.createdAt;
    expect(parseBackup(JSON.stringify(f)).createdAt).toBe('');
  });

  it('aceita iterações nos limites da faixa', () => {
    expect(parseBackup(withVault({ iterations: 600_000 })).header.iterations).toBe(600_000);
    expect(parseBackup(withVault({ iterations: 2_000_000 })).header.iterations).toBe(2_000_000);
  });

  it('rejeita cofre ou verificador ausente', () => {
    const noVault: Record<string, unknown> = good();
    delete noVault.vault;
    expect(() => parseBackup(JSON.stringify(noVault))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ verifier: undefined }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ verifier: { iv: b64(12) } }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ salt: undefined }))).toThrow(InvalidBackupError);
  });

  it('rejeita base64 inválido ou de tamanho inválido', () => {
    expect(() => parseBackup(withVault({ salt: '@@@' }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ salt: 'A' }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ verifier: { iv: 'A', data: b64(20) } }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ verifier: { iv: b64(12), data: 'A' } }))).toThrow(InvalidBackupError);
  });

  it('rejeita tamanhos errados, iterações fora da faixa e data malformada', () => {
    expect(() => parseBackup(withVault({ salt: b64(8) }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ verifier: { iv: b64(8), data: b64(20) } }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ verifier: { iv: b64(12), data: '' } }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ iterations: 10 }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ iterations: 599_999 }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ iterations: 2_000_001 }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ iterations: 99_999_999 }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withVault({ iterations: '600000' }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withTop({ createdAt: 'ontem' }))).toThrow(InvalidBackupError);
    expect(() => parseBackup(withTop({ createdAt: 5 }))).toThrow(InvalidBackupError);
  });

  it('nenhuma forma inválida escapa como TypeError/DOMException', () => {
    const shapes = [
      'null', '[]', '5', '"texto"', 'true', '{}', '{"format":"portaria-encomendas-backup"}',
      withTop({ vault: null }), withTop({ vault: [] }), withTop({ vault: 5 }), withTop({ vault: {} }),
      withVault({ verifier: null }), withVault({ verifier: [] }), withVault({ verifier: 'x' }),
      withTop({ packages: null }), withTop({ packages: [null] }), withTop({ packages: [5] }),
      withTop({ packages: [{ id: 'a', iv: 'A', data: 'A' }] }), withTop({ signatures: {} }),
      withTop({ settings: 5 }), withTop({ settings: { id: 'a', iv: b64(12), data: 7 } }),
    ];
    for (const s of shapes) expect(() => parseBackup(s), s).toThrow(InvalidBackupError);
  });
});
