import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { decryptJson, openVault, WrongPinError } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase, wipeAll, type Db, type StoredRecord } from '../src/db/database';
import { openKeys } from './helpers/header';
import { readStoredHeader } from '../src/db/vault-header';
import { Session, initializeVault } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { exportV3 } from './helpers/backup-fixtures';
import { contactContext } from '../src/db/contexts';
import { unitKey } from '../src/domain/packages';
import { UnreadableContactsError, UserError } from '../src/errors';
import { parseContactRecord } from '../src/domain/contacts';

let n = 0;
const freshDb = () => openDatabase(`contacts-${++n}`);
const PIN = 'Girassol azul 42!';
const OTHER_PIN = 'Lua cheia 7301!';
const NEW_PIN = 'Cafe com leite 15!';
const A = '11987654321';
const B = '1134567890';

/**
 * Cofre v4 (o que o app cria hoje) por padrão. `legacy`: cofre v2, para o que só existe nele: tolerar registro corrompido
 * (no v4 o R8 estrito recusa a abertura) e backup gerado/restaurado pelo caminho v2 (o v4 restaura por `restoreIntoLocked`).
 */
async function setup(pin = PIN, legacy = false) {
  const db = await freshDb();
  const key = await (legacy ? initializeVaultV2 : initializeVault)(db, pin, passthroughCoordinator);
  const s = await Session.open(db, key, passthroughCoordinator);
  await s.setOperator('Ana');
  return { db, s, key };
}

const setupV2 = (pin = PIN) => setup(pin, true);

const reopen = async (db: Db, pin: string) =>
  Session.open(db, await openKeys(db, pin), passthroughCoordinator);

describe('contatos cifrados', () => {
  it('ida e volta, com normalização do apto', async () => {
    const { s } = await setup();
    const saved = await s.saveContact('a', '0302', [{ phone: '+55 (11) 98765-4321', label: ' Ana ' }, { phone: B }]);
    expect(saved?.entries).toEqual([{ phone: A, label: 'Ana' }, { phone: B }]);
    const got = await s.getContact('A', '302');
    expect(got).toEqual(saved);
    expect(await s.getContact('a', '0302')).toEqual(saved);
    expect(await s.getContact('B', '302')).toBeUndefined();
    expect(await s.listContacts()).toEqual([saved]);
  });

  it('lista ordenada por bloco e apto', async () => {
    const { s } = await setup();
    await s.saveContact('B', '10', [{ phone: A }]);
    await s.saveContact('A', '20', [{ phone: A }]);
    await s.saveContact('A', '3', [{ phone: A }]);
    expect((await s.listContacts()).map((c) => `${c.block}${c.unit}`)).toEqual(['A3', 'A20', 'B10']);
  });

  it('apto vazio e entradas inválidas são UserError', async () => {
    const { s, db } = await setup();
    await expect(s.getContact('A', ' ')).rejects.toThrow('Informe o apartamento.');
    await expect(s.saveContact('A', '', [{ phone: A }])).rejects.toBeInstanceOf(UserError);
    await expect(s.saveContact('A', '1', [{ phone: '1' }])).rejects.toThrow('Telefone inválido. Use DDD + número.');
    await expect(s.saveContact('A', '1', null as never)).rejects.toBeInstanceOf(UserError);
    expect(await db.count('contacts')).toBe(0);
  });

  it('salvar de novo mantém 1 registro e o mesmo id', async () => {
    const { s, db } = await setup();
    const first = await s.saveContact('', '302', [{ phone: A }]);
    const second = await s.saveContact('', '0302', [{ phone: B }]);
    expect(second!.id).toBe(first!.id);
    expect(await db.count('contacts')).toBe(1);
    expect((await s.getContact('', '302'))!.entries).toEqual([{ phone: B }]);
  });

  it('lista vazia apaga; remove é idempotente', async () => {
    const { s, db } = await setup();
    await s.saveContact('', '302', [{ phone: A }]);
    expect(await s.saveContact('', '302', [])).toBeNull();
    expect(await db.count('contacts')).toBe(0);
    await s.saveContact('', '302', [{ phone: A }]);
    await s.removeContact('', '302');
    await s.removeContact('', '302');
    await s.removeContact('Z', '9');
    expect(await s.listContacts()).toEqual([]);
  });

  it('no store cru: chave UUID, nada em claro, registro só {id, iv, data}', async () => {
    const { s, db } = await setup();
    await s.saveContact('TORREX', '777', [{ phone: A, label: 'Zelmira' }]);
    const keys = await db.getAllKeys('contacts');
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(unitKey('TORREX', '777'));
    const [raw] = await db.getAll('contacts');
    expect(Object.keys(raw!).sort()).toEqual(['data', 'id', 'iv']);
    const dump = JSON.stringify(Array.from(new Uint8Array(raw!.data))) + keys[0] + Array.from(raw!.iv).join(',');
    const bytes = new TextDecoder('latin1').decode(raw!.data);
    for (const secret of [A, 'Zelmira', 'TORREX', '777']) {
      expect(bytes).not.toContain(secret);
      expect(dump).not.toContain(secret);
    }
  });

  it('AAD: registro copiado para outro id não decifra', async () => {
    const { s, db } = await setup();
    const a = await s.saveContact('', '1', [{ phone: A }]);
    const b = await s.saveContact('', '2', [{ phone: B }]);
    const rawA = (await db.get('contacts', a!.id))!;
    await db.put('contacts', { id: b!.id, iv: rawA.iv, data: rawA.data });
    await expect(s.listContacts()).rejects.toBeDefined();
  });

  it('id de dentro diferente da chave do store é recusado', async () => {
    const { s, db, key } = await setup();
    const a = await s.saveContact('', '1', [{ phone: A }]);
    const forged = { ...a!, id: 'outro' };
    const { encryptJson } = await import('../src/crypto/vault');
    await db.put('contacts', { id: 'xyz', ...(await encryptJson(key.data, forged, contactContext('xyz'))) });
    await expect(s.listContacts()).rejects.toBeInstanceOf(UserError);
  });

  it('troca de PIN: chave nova lê, a antiga não', async () => {
    const { s, db } = await setup();
    const saved = await s.saveContact('A', '302', [{ phone: A, label: 'Ana' }]);
    await s.changePin(PIN, NEW_PIN);
    expect(await s.getContact('A', '302')).toEqual(saved);
    expect(await (await reopen(db, NEW_PIN)).listContacts()).toEqual([saved]);
    await expect(openKeys(db, PIN)).rejects.toBeInstanceOf(WrongPinError);
    const [raw] = await db.getAll('contacts');
    const newKey = await openKeys(db, NEW_PIN);
    await expect(decryptJson(newKey.data, raw as StoredRecord, contactContext(raw!.id))).resolves.toBeDefined();
  });

  it('M local novo com contato ilegível: descarta o ilegível e conclui', async () => {
    const { s, db } = await setup();
    const p = await s.receive({ code: 'ML1', carrier: 'mercado_livre', block: '', unit: '1', recipientName: 'M' });
    const a = await s.saveContact('', '1', [{ phone: A }]);
    const good = await s.saveContact('', '2', [{ phone: B }]);
    const raw = (await db.get('contacts', a!.id))!;
    const bad = new Uint8Array(raw.data);
    bad[0] = bad[0]! ^ 0xff;
    await db.put('contacts', { id: raw.id, iv: raw.iv, data: bad.buffer });
    expect(await s.renewLocalMaster(PIN)).toMatchObject({ droppedContacts: 1 });
    expect(await db.getAllKeys('contacts')).toEqual([good!.id]);
    const again = await reopen(db, PIN);
    expect(again.get(p.id)?.code).toBe('ML1');
    expect(await again.listContacts()).toEqual([good]);
  });

  it('contato ilegível: clearContacts apaga sem ler; depois changePin e saveContact funcionam', async () => {
    const { s, db } = await setup();
    const a = await s.saveContact('', '1', [{ phone: A }]);
    const raw = (await db.get('contacts', a!.id))!;
    await db.put('contacts', { id: raw.id, iv: raw.iv, data: new Uint8Array(raw.data.byteLength).buffer });
    await expect(s.listContacts()).rejects.toBeInstanceOf(UnreadableContactsError);
    await s.clearContacts();
    expect(await db.count('contacts')).toBe(0);
    await s.changePin(PIN, NEW_PIN);
    expect(await s.saveContact('', '2', [{ phone: B }])).not.toBeNull();
    expect(await s.listContacts()).toHaveLength(1);
  });

  it('getContact, saveContact e removeContact ignoram ilegíveis; listContacts rejeita com erro específico', async () => {
    const { s, db } = await setup();
    const a = await s.saveContact('', '1', [{ phone: A }]);
    const ok = await s.saveContact('', '2', [{ phone: B }]);
    const raw = (await db.get('contacts', a!.id))!;
    await db.put('contacts', { id: raw.id, iv: raw.iv, data: new Uint8Array(raw.data.byteLength).buffer });
    expect(await s.getContact('', '2')).toEqual(ok);
    expect(await s.getContact('', '1')).toBeUndefined();
    await expect(s.listContacts()).rejects.toThrow('Há telefones ilegíveis. Use "Apagar todos os telefones".');
    const saved = await s.saveContact('', '3', [{ phone: A }]);
    expect(saved).not.toBeNull();
    await s.removeContact('', '2');
    expect(await s.getContact('', '2')).toBeUndefined();
    expect(await s.getContact('', '3')).toEqual(saved);
    expect(await db.count('contacts')).toBe(2); // o ilegível continua lá até "Apagar todos"
  });

  it('rótulo: bidi, largura zero, BOM e C1 são removidos; registro com eles é recusado', async () => {
    const { s } = await setup();
    const dirty = 'A\u202Eb\u200Bc\uFEFFd\u2066e\u0085f';
    const saved = await s.saveContact('', '1', [{ phone: A, label: dirty }]);
    expect(saved!.entries[0]!.label).toBe('Abcdef');
    expect(await s.saveContact('', '2', [{ phone: A, label: '\u202E\u200B' }])).toMatchObject({ entries: [{ phone: A }] });
    const base = { id: 'x', block: '', unit: '1', updatedAt: '2026-01-01T00:00:00.000Z' };
    expect(() => parseContactRecord({ ...base, entries: [{ phone: A, label: 'a\u202Eb' }] })).toThrow(UserError);
    expect(() => parseContactRecord({ ...base, entries: [{ phone: A, label: 'a\u200Bb' }] })).toThrow(UserError);
    expect(parseContactRecord({ ...base, entries: [{ phone: A, label: 'Ana' }] }).entries[0]!.label).toBe('Ana');
  });

  it('contato que não decifra: Session.open funciona, listContacts rejeita', async () => {
    const { s, db } = await setupV2();
    const a = await s.saveContact('', '1', [{ phone: A }]);
    const raw = (await db.get('contacts', a!.id))!;
    await db.put('contacts', { id: raw.id, iv: raw.iv, data: new Uint8Array(raw.data.byteLength).buffer });
    const again = await reopen(db, PIN);
    await expect(again.listContacts()).rejects.toBeDefined();
  });

  it('wipe (da sessão) e wipeAll esvaziam contacts', async () => {
    const one = await setup();
    await one.s.saveContact('', '1', [{ phone: A }]);
    await one.s.wipe();
    expect(await one.db.count('contacts')).toBe(0);

    const two = await setup();
    await two.s.saveContact('', '1', [{ phone: A }]);
    await wipeAll(two.db, passthroughCoordinator);
    expect(await two.db.count('contacts')).toBe(0);
  });

  it('purgeExpired não apaga contatos', async () => {
    const { s, db } = await setup();
    await s.saveContact('', '1', [{ phone: A }]);
    const p = await s.receive({ code: 'ML1', carrier: 'mercado_livre', block: '', unit: '1', recipientName: 'M' });
    await s.deliver([p.id], 'João', new Uint8Array([1, 2, 3]));
    expect(await s.purgeExpired(new Date(Date.now() + 3650 * 86_400_000))).toBe(1);
    expect(await db.count('contacts')).toBe(1);
  });

  it('duplicados inseridos à mão: get devolve o mais recente e save deixa 1', async () => {
    const { s, db, key } = await setup();
    const { encryptJson } = await import('../src/crypto/vault');
    const mk = (id: string, updatedAt: string, phone: string) => ({
      id,
      block: '',
      unit: '5',
      entries: [{ phone }],
      updatedAt,
    });
    for (const r of [mk('d1', '2026-01-01T00:00:00.000Z', A), mk('d2', '2026-06-01T00:00:00.000Z', B)]) {
      await db.put('contacts', { id: r.id, ...(await encryptJson(key.data, r, contactContext(r.id))) });
    }
    expect((await s.getContact('', '5'))!.id).toBe('d2');
    expect(await s.listContacts()).toHaveLength(1);
    const saved = await s.saveContact('', '5', [{ phone: A }]);
    expect(saved!.id).toBe('d2');
    expect(await db.getAllKeys('contacts')).toEqual(['d2']);
  });
});

describe('contatos e backup', () => {
  it('restore de backup v1 (sem contatos) de outro cofre esvazia contacts', async () => {
    const src = await setupV2(OTHER_PIN);
    const backup = parseBackup(await (await exportV3(src.db, OTHER_PIN)).text());
    const dest = await setupV2();
    await dest.s.saveContact('', '1', [{ phone: A }]);
    const key = await restoreBackup(dest.db, backup, OTHER_PIN, passthroughCoordinator);
    expect(await dest.db.count('contacts')).toBe(0);
    const s = await Session.open(dest.db, key, passthroughCoordinator);
    expect(await s.listContacts()).toEqual([]);
    await s.changePin(OTHER_PIN, 'Cafe com leite 15!');
    await s.saveContact('', '2', [{ phone: B }]);
    expect(await s.listContacts()).toHaveLength(1);
  });

  it('restore com PIN errado ou backup adulterado mantém os contatos', async () => {
    const src = await setupV2(OTHER_PIN);
    await src.s.receive({ code: 'ML1', carrier: 'mercado_livre', block: '', unit: '1', recipientName: 'M' });
    const backup = parseBackup(await (await exportV3(src.db, OTHER_PIN)).text());
    const dest = await setupV2();
    await dest.s.saveContact('', '1', [{ phone: A }]);
    await expect(restoreBackup(dest.db, backup, PIN, passthroughCoordinator)).rejects.toBeDefined();
    const bad = new Uint8Array(backup.packages[0]!.data);
    bad[0] = bad[0]! ^ 0xff;
    backup.packages[0] = { ...backup.packages[0]!, data: bad.buffer };
    await expect(restoreBackup(dest.db, backup, OTHER_PIN, passthroughCoordinator)).rejects.toBeDefined();
    expect(await dest.db.count('contacts')).toBe(1);
    expect(await dest.s.listContacts()).toHaveLength(1);
  });
});
