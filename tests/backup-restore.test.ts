import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { decryptJson, encryptBytes, encryptJson, openVault, WrongPinError } from '../src/crypto/vault';
import { openDatabase } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { openBackupKey, type BackupKeyHeader } from '../src/crypto/backup-key';
import { countUnsentChanges, InvalidBackupError, MAX_BACKUP_CONTACTS, parseBackup, restoreBackup, type ParsedBackup } from '../src/db/backup';
import { exportV3 } from './helpers/backup-fixtures';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from '../src/db/contexts';
import { DEFAULT_SETTINGS } from '../src/domain/types';

let n = 0;
const freshDb = () => openDatabase(`restore-${++n}`);
const PIN = '482915';
const DEST_PIN = '730164';
const input = { code: 'ML1', carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' };

async function makeBackup(): Promise<{ key: CryptoKey; backup: ParsedBackup }> {
  const db = await freshDb();
  const session = await Session.open(db, await initializeVaultV2(db, PIN));
  await session.setOperator('Ana');
  const p = await session.receive(input);
  await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
  return bundle(await exportV3(db, PIN));
}

/** Chave de backup (BK) do arquivo e o contexto AAD do v3, para os testes forjarem registros autênticos. */
async function bundle(blob: Blob): Promise<{ key: CryptoKey; backup: ParsedBackup }> {
  const backup = parseBackup(await blob.text());
  return { key: await openBackupKey(PIN, backup.header as BackupKeyHeader), backup };
}
const V3 = (c: string) => `backup:v3:${c}`;

/** Refaz a lista autenticada (manifest) depois de o teste mexer nos registros: assim o teste exercita a validação do conteúdo. */
async function resign(key: CryptoKey, b: ParsedBackup): Promise<void> {
  const ids = (l: { id: string }[]) => l.map((r) => r.id).sort();
  const manifest = {
    createdAt: b.createdAt,
    settings: b.settings !== null,
    packages: ids(b.packages),
    signatures: ids(b.signatures),
    contacts: ids(b.contacts),
    ...(b.staff ? { staff: ids(b.staff) } : {}),
  };
  b.manifest = await encryptJson(key, manifest, V3('manifest'));
}

async function destinationWithData() {
  const dest = await freshDb();
  const s = await Session.open(dest, await initializeVaultV2(dest, DEST_PIN));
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
    backup.settings = { id: 'settings', ...(await encryptJson(key, value, V3(SETTINGS_CONTEXT))) };
    await resign(key, backup);
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('restaura ajustes parciais (backup antigo) completando com o padrão', async () => {
    const { key, backup } = await makeBackup();
    backup.settings = { id: 'settings', ...(await encryptJson(key, { lastOperator: 'Ana' }, V3(SETTINGS_CONTEXT))) };
    await resign(key, backup);
    const { dest } = await destinationWithData();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    expect(restored.settings).toEqual({ ...DEFAULT_SETTINGS, lastOperator: 'Ana' });
  });

  it('restaura backup antigo sem lastBackupAt e backup com lastBackupAt', async () => {
    const { key, backup } = await makeBackup();
    const old = { retentionDays: 90, autoLockMinutes: 5, lastBlock: '', lastOperator: 'Ana' };
    backup.settings = { id: 'settings', ...(await encryptJson(key, old, V3(SETTINGS_CONTEXT))) };
    await resign(key, backup);
    const { dest } = await destinationWithData();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    expect(restored.settings.retentionDays).toBe(90);
    expect(restored.settings.lastBackupAt).toBeUndefined();

    const at = new Date().toISOString();
    backup.settings = { id: 'settings', ...(await encryptJson(key, { ...old, lastBackupAt: at }, V3(SETTINGS_CONTEXT))) };
    await resign(key, backup);
    const dest2 = await freshDb();
    await initializeVaultV2(dest2, DEST_PIN);
    const again = await Session.open(dest2, await restoreBackup(dest2, backup, PIN));
    expect(again.settings.lastBackupAt).toBe(at);
  });

  it('restaura backup com settings: null e zera ajustes do destino', async () => {
    const { key, backup } = await makeBackup();
    backup.settings = null;
    await resign(key, backup);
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
    const plain = await decryptJson<Record<string, unknown>>(key, rec, V3(pkgContext(rec.id)));
    backup.packages[0] = { id: rec.id, ...(await encryptJson(key, { ...plain, id: 'id-interno-diferente' }, V3(pkgContext(rec.id)))) };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('recusa encomenda autêntica sem receivedAt e preserva o destino', async () => {
    const { key, backup } = await makeBackup();
    const rec = backup.packages[0]!;
    const { receivedAt: _drop, ...plain } = await decryptJson<Record<string, unknown>>(key, rec, V3(pkgContext(rec.id)));
    backup.packages[0] = { id: rec.id, ...(await encryptJson(key, plain, V3(pkgContext(rec.id)))) };
    const { dest, p, header } = await destinationWithData();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
  });

  it('recusa encomenda com signatureId sem assinatura no backup', async () => {
    const { key, backup } = await makeBackup();
    backup.signatures = [];
    await resign(key, backup);
    const { dest, p, header } = await destinationWithData();
    const err = await restoreBackup(dest, backup, PIN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidBackupError);
    expect((err as Error).message).toContain('assinatura ausente');
    await expectDestinationIntact(dest, p.id, header);
  });

  it('restaura descartando assinatura órfã', async () => {
    const { key, backup } = await makeBackup();
    const referenced = backup.signatures[0]!.id;
    backup.signatures.push({ id: 'orfa', ...(await encryptBytes(key, new Uint8Array([1, 2, 3]), V3(sigContext('orfa')))) });
    await resign(key, backup);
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

const CID1 = '11111111-1111-4111-8111-111111111111';
const CID2 = '22222222-2222-4222-8222-222222222222';
const CID3 = '33333333-3333-4333-8333-333333333333';
const contact = (id: string, unit: string, updatedAt = '2026-01-01T10:00:00.000Z', phone = '11987654321') => ({
  id,
  block: '',
  unit,
  entries: [{ phone }],
  updatedAt,
});
const sealContact = async (key: CryptoKey, id: string, value: unknown, aadId = id) => ({
  id,
  ...(await encryptJson(key, value, V3(contactContext(aadId)))),
});

async function makeBackupWithContacts() {
  const db = await freshDb();
  const session = await Session.open(db, await initializeVaultV2(db, PIN));
  await session.setOperator('Ana');
  const p = await session.receive(input);
  await session.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71]));
  await session.saveContact('', '101', [{ phone: '11987654321' }]);
  await session.saveContact('A', '202', [{ phone: '21912345678', label: 'Mãe' }]);
  const text = await (await exportV3(db, PIN)).text();
  return { text, backup: parseBackup(text) };
}

async function expectContactsIntact(dest: Awaited<ReturnType<typeof freshDb>>, dbBefore: number) {
  expect(await dest.getAll('contacts')).toHaveLength(dbBefore);
}

async function destinationWithContact() {
  const d = await destinationWithData();
  const s = await Session.open(d.dest, await openVault(DEST_PIN, d.header));
  await s.saveContact('', '999', [{ phone: '31988887777' }]);
  return d;
}

describe('backup v2: telefones', () => {
  it('ida e volta: restaura só os contatos da origem', async () => {
    const { backup } = await makeBackupWithContacts();
    const { dest } = await destinationWithContact();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    const list = await restored.listContacts();
    expect(list.map((c) => c.unit).sort()).toEqual(['101', '202']);
    expect(await dest.getAll('contacts')).toHaveLength(2);
  });

  it('arquivo é version 3 e telefone não aparece em claro', async () => {
    const { text } = await makeBackupWithContacts();
    expect(JSON.parse(text).version).toBe(3);
    expect(text).not.toContain('11987654321');
    expect(text).not.toContain('21912345678');
    expect(text).not.toContain('Mãe');
  });

  it('exporta v3 com contacts vazio quando não há contatos', async () => {
    const { backup } = await makeBackup();
    expect(backup.contacts).toEqual([]);
    const db = await freshDb();
    await initializeVaultV2(db, PIN);
    const f = JSON.parse(await (await exportV3(db, PIN)).text());
    expect(f.version).toBe(3);
    expect(f.contacts).toEqual([]);
  });

  it('backup v1 restaura e esvazia os contatos do destino', async () => {
    const { backup } = await makeBackup();
    const { dest } = await destinationWithContact();
    expect(await dest.getAll('contacts')).toHaveLength(1);
    await restoreBackup(dest, backup, PIN);
    expect(await dest.getAll('contacts')).toHaveLength(0);
  });

  it('aptos duplicados: fica só o mais recente', async () => {
    const { key, backup } = await makeBackup();
    backup.contacts = [
      await sealContact(key, CID1, contact(CID1, '101', '2026-01-01T10:00:00.000Z', '11911111111')),
      await sealContact(key, CID2, contact(CID2, '101', '2026-02-01T10:00:00.000Z', '11922222222')),
    ];
    await resign(key, backup);
    const { dest } = await destinationWithData();
    const restored = await Session.open(dest, await restoreBackup(dest, backup, PIN));
    expect(await dest.getAll('contacts')).toHaveLength(1);
    expect((await restored.getContact('', '101'))?.entries[0]?.phone).toBe('11922222222');
  });

  const failures: [string, (key: CryptoKey, b: ParsedBackup) => Promise<void>][] = [
    ['contato adulterado', async (_k, b) => {
      new Uint8Array(b.contacts[0]!.data)[0]! ^= 0xff;
    }],
    ['id trocado', async (_k, b) => {
      b.contacts[0] = { ...b.contacts[0]!, id: CID3 };
    }],
    ['id interno diferente', async (k, b) => {
      b.contacts[0] = await sealContact(k, CID1, contact(CID3, '101'));
    }],
    ['telefone não normalizado', async (k, b) => {
      b.contacts[0] = await sealContact(k, CID1, contact(CID1, '101', undefined, '(11) 98765-4321'));
    }],
    ['3 entradas', async (k, b) => {
      b.contacts[0] = await sealContact(k, CID1, { ...contact(CID1, '101'), entries: [{ phone: '11911111111' }, { phone: '11922222222' }, { phone: '11933333333' }] });
    }],
    ['campo extra', async (k, b) => {
      b.contacts[0] = await sealContact(k, CID1, { ...contact(CID1, '101'), extra: 1 });
    }],
    ['unit vazio', async (k, b) => {
      b.contacts[0] = await sealContact(k, CID1, contact(CID1, ''));
    }],
    ['ids duplicados', async (_k, b) => {
      b.contacts[1] = { ...b.contacts[0]! };
    }],
    ['chave de outro cofre', async (_k, b) => {
      const other = (await openVault(DEST_PIN, (await readVaultHeader(await (async () => {
        const d = await freshDb();
        await initializeVaultV2(d, DEST_PIN);
        return d;
      })()))!)).data;
      b.contacts[0] = await sealContact(other, CID1, contact(CID1, '101'));
    }],
  ];

  it.each(failures)('recusa %s e preserva o destino inclusive contatos', async (_nome, mutate) => {
    const { key, backup } = await makeBackup();
    backup.contacts = [
      await sealContact(key, CID1, contact(CID1, '101')),
      await sealContact(key, CID2, contact(CID2, '202')),
    ];
    await mutate(key, backup);
    await resign(key, backup);
    const { dest, p, header } = await destinationWithContact();
    await expect(restoreBackup(dest, backup, PIN)).rejects.toBeInstanceOf(InvalidBackupError);
    await expectDestinationIntact(dest, p.id, header);
    await expectContactsIntact(dest, 1);
  });
});

describe('parseBackup v2: contatos', () => {
  const b64 = (n: number) => btoa('x'.repeat(n));
  const rec = (patch: Record<string, unknown> = {}) => ({ id: CID1, iv: b64(12), data: b64(32), ...patch });
  const good = (contacts: unknown = [], version: unknown = 2) => ({
    format: 'portaria-encomendas-backup',
    version,
    createdAt: new Date().toISOString(),
    vault: { version: 1, salt: b64(16), iterations: 600_000, verifier: { iv: b64(12), data: b64(20) } },
    settings: null,
    packages: [],
    signatures: [],
    contacts,
  });
  const parse = (o: unknown) => parseBackup(JSON.stringify(o));

  it('aceita [] e um contato válido', () => {
    expect(parse(good([])).contacts).toEqual([]);
    expect(parse(good([rec()])).contacts).toHaveLength(1);
  });

  it('aceita 17 e 2048 bytes e exatamente o máximo de itens', () => {
    expect(parse(good([rec({ data: b64(17) })])).contacts).toHaveLength(1);
    expect(parse(good([rec({ data: b64(2048) })])).contacts).toHaveLength(1);
    const many = Array.from({ length: MAX_BACKUP_CONTACTS }, (_, i) =>
      rec({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }),
    );
    expect(parse(good(many)).contacts).toHaveLength(MAX_BACKUP_CONTACTS);
  });

  it('rejeita MAX+1 contatos', () => {
    const many = Array.from({ length: MAX_BACKUP_CONTACTS + 1 }, () => rec());
    expect(() => parse(good(many))).toThrow(InvalidBackupError);
  });

  it('rejeita v2 sem contacts, null ou objeto', () => {
    const noKey: Record<string, unknown> = good();
    delete noKey.contacts;
    expect(() => parse(noKey)).toThrow(InvalidBackupError);
    expect(() => parse(good(null))).toThrow(InvalidBackupError);
    expect(() => parse(good({}))).toThrow(InvalidBackupError);
  });

  it('rejeita v1 com chave contacts e aceita v1 sem ela', () => {
    expect(() => parse(good([], 1))).toThrow(InvalidBackupError);
    const v1: Record<string, unknown> = good([], 1);
    delete v1.contacts;
    expect(parse(v1).contacts).toEqual([]);
  });

  it('rejeita id inválido, iv curto e tamanhos de data fora da faixa', () => {
    const bad = [
      rec({ id: 'abc' }),
      rec({ id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }),
      rec({ id: 'a'.repeat(65) }),
      rec({ iv: b64(8) }),
      rec({ data: '' }),
      rec({ data: b64(16) }),
      rec({ data: b64(2049) }),
      rec({ data: '@@@' }),
    ];
    for (const r of bad) expect(() => parse(good([r])), JSON.stringify(r).slice(0, 80)).toThrow(InvalidBackupError);
  });

  it('data gigante é recusado pelo tamanho do texto, antes de decodificar', () => {
    // 'A' repetido é base64 válido: se fosse decodificado, a mensagem seria 'contato', não 'tamanho'.
    expect(() => parse(good([rec({ data: 'A'.repeat(4_000_000) })]))).toThrow('tamanho');
    expect(() => parse(good([rec({ iv: 'A'.repeat(100) })]))).toThrow('tamanho');
  });

  it('versão mais nova pede atualização; 0 e "2" são formato desconhecido', () => {
    expect(() => parse(good([], 4))).toThrow('atualize o app');
    expect(() => parse(good([], 0))).toThrow('formato desconhecido');
    expect(() => parse(good([], '2'))).toThrow('formato desconhecido');
  });

  it('formas inválidas de item viram InvalidBackupError', () => {
    for (const c of [[null], [5], [{ id: 'x', iv: 'A', data: 'A' }]]) {
      expect(() => parse(good(c))).toThrow(InvalidBackupError);
    }
  });
});
