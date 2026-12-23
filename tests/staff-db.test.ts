import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { decryptJson, openVault } from '../src/crypto/vault';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDB } from 'idb';
import { createVault, encryptJson } from '../src/crypto/vault';
import { contactContext, pkgContext } from '../src/db/contexts';
import { createPackage } from '../src/domain/packages';
import { DB_VERSION, openDatabase } from '../src/db/database';
import { openKeys } from './helpers/header';
import { Session, initializeVault } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { staffContext } from '../src/db/contexts';
import { exportV3 } from './helpers/backup-fixtures';
import { UserError } from '../src/errors';

const C = passthroughCoordinator;
const PIN = '482915';
const OTHER = '730164';
let n = 0;

/**
 * Cofre v4 (o que o app cria hoje) por padrão. `legacy`: cofre v2, para o que só existe nele: tolerar registro corrompido
 * (no v4 o R8 estrito recusa a abertura) e backup gerado/restaurado pelo caminho v2 (o v4 restaura por `restoreIntoLocked`).
 */
async function setup(pin = PIN, legacy = false) {
  const db = await openDatabase(`staff-${++n}`);
  const keys = await (legacy ? initializeVaultV2 : initializeVault)(db, pin, C);
  const s = await Session.open(db, keys, C);
  await s.setOperator('Ana');
  return { db, s, keys };
}

const setupV2 = (pin = PIN) => setup(pin, true);

const person = (name: string, number: number, role: 'sindico' | 'subsindico' | 'porteiro' = 'porteiro') => ({ name, role, number });

describe('equipe cifrada', () => {
  it('cadastra, edita e remove; grava cifrado com AAD staff:<id>', async () => {
    const { s, db, keys } = await setup();
    const a = await s.saveStaff(person('Ana Souza', 1, 'sindico'));
    const b = await s.saveStaff(person('Beto', 2));
    expect((await s.listStaff()).filter((m) => m.active)).toHaveLength(2);

    const raw = (await db.get('staff', a.id))!;
    expect(new TextDecoder().decode(raw.data)).not.toContain('Ana');
    expect(await decryptJson(keys.data, raw, staffContext(a.id))).toMatchObject({ name: 'Ana Souza', role: 'sindico', number: 1 });
    await expect(decryptJson(keys.data, raw, staffContext(b.id))).rejects.toBeDefined(); // AAD amarrada ao id

    const edited = await s.saveStaff(person('Beto Lima', 2, 'subsindico'), b.id);
    expect(edited.id).toBe(b.id);
    expect((await s.listStaff()).find((m) => m.id === b.id)).toMatchObject({ name: 'Beto Lima', role: 'subsindico' });

    await s.removeStaff(b.id);
    expect((await s.listStaff()).some((m) => m.id === b.id)).toBe(false);
    expect(await db.get('staff', b.id)).toBeUndefined(); // apagou de verdade, sem marca de remoção
    await s.removeStaff(b.id); // idempotente
    await s.saveStaff(person('Caio', 2)); // o número volta a ficar livre
  });

  it('recusa número repetido e dados inválidos', async () => {
    const { s } = await setup();
    await s.saveStaff(person('Ana', 5));
    await expect(s.saveStaff(person('Outra', 5))).rejects.toThrow('número 5');
    await expect(s.saveStaff(person('Ana', 6))).rejects.toBeInstanceOf(UserError);
    await expect(s.saveStaff(person('X', 100))).rejects.toBeInstanceOf(UserError);
    await expect(s.saveStaff(person('Y', 7), 'nao-existe')).rejects.toBeInstanceOf(UserError);
  });

  it('sobrevive a trocar o PIN e a reabrir; apagar tudo esvazia', async () => {
    const { s, db } = await setup();
    await s.saveStaff(person('Ana', 1));
    await s.changePin(PIN, '159357');
    const again = await Session.open(db, await openKeys(db, '159357'), C);
    expect(await again.listStaff()).toHaveLength(1);
    await again.wipe();
    expect(await db.count('staff')).toBe(0);
  });
});

describe('equipe e backup v3', () => {
  it('vai no backup e volta na restauração', async () => {
    const src = await setupV2(OTHER);
    await src.s.saveStaff(person('Ana Souza', 1, 'sindico'));
    const text = await (await exportV3(src.db, OTHER)).text();
    expect(text).not.toContain('Ana Souza');
    expect(JSON.parse(text).staff).toHaveLength(1);

    const dest = await setupV2();
    await dest.s.saveStaff(person('Velho', 9));
    const keys = await restoreBackup(dest.db, parseBackup(text), OTHER, C);
    const r = await Session.open(dest.db, keys, C);
    expect((await r.listStaff()).map((m) => m.name)).toEqual(['Ana Souza']);
  });

  it('equipe corrompida ou com número repetido recusa a restauração e não apaga nada', async () => {
    const src = await setupV2(OTHER);
    await src.s.saveStaff(person('Ana', 1));
    const backup = parseBackup(await (await exportV3(src.db, OTHER)).text());
    const dest = await setupV2();
    await dest.s.saveStaff(person('Velho', 9));

    const bad = new Uint8Array(backup.staff![0]!.data);
    bad[0] = bad[0]! ^ 0xff;
    const tampered = { ...backup, staff: [{ ...backup.staff![0]!, data: bad.buffer }] };
    await expect(restoreBackup(dest.db, tampered, OTHER, C)).rejects.toBeDefined();
    expect((await dest.s.listStaff()).map((m) => m.name)).toEqual(['Velho']);

    const dropped = { ...backup, staff: [] }; // manifesto acusa o sumiço
    await expect(restoreBackup(dest.db, dropped, OTHER, C)).rejects.toBeDefined();
    expect(await dest.db.count('staff')).toBe(1);
  });
});

describe('equipe: remoção, limites e concorrência', () => {
  it('201 ciclos de cadastrar e remover: nada acumula e o backup exporta e restaura', async () => {
    const { s, db } = await setupV2(OTHER);
    for (let i = 0; i < 201; i++) {
      const m = await s.saveStaff(person('Temp', 1 + (i % 99)));
      await s.removeStaff(m.id);
    }
    expect(await db.count('staff')).toBe(0);
    for (let i = 1; i <= 99; i++) await s.saveStaff(person(`Pessoa ${i}`, i));
    const text = await (await exportV3(db, OTHER)).text();
    const dest = await setupV2();
    const keys = await restoreBackup(dest.db, parseBackup(text), OTHER, C);
    expect(await (await Session.open(dest.db, keys, C)).listStaff()).toHaveLength(99);
  });

  it('remover e recriar com o mesmo número', async () => {
    const { s } = await setup();
    const a = await s.saveStaff(person('Ana', 7));
    await s.removeStaff(a.id);
    const b = await s.saveStaff(person('Ana', 7));
    expect(b.id).not.toBe(a.id);
    expect((await s.listStaff()).map((m) => m.number)).toEqual([7]);
  });

  it('saveStaff concorrente com o mesmo número: só uma vence', async () => {
    const { s, db } = await setup();
    const results = await Promise.allSettled([s.saveStaff(person('Ana', 3)), s.saveStaff(person('Beto', 3))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await db.count('staff')).toBe(1);
  });

  it('exportar com equipe acima do limite diz "Equipe grande demais"', async () => {
    const { s, db, keys } = await setup(OTHER);
    for (let i = 0; i < 201; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const rec = { id, name: `P${i}`, role: 'porteiro', number: 1 + (i % 99), active: false, updatedAt: '2026-01-01T00:00:00.000Z' };
      await db.put('staff', { id, ...(await encryptJson(keys.data, rec, staffContext(id))) });
    }
    await expect(s.backup(OTHER)).rejects.toThrow('Equipe grande demais');
  });
});

describe('equipe ilegível', () => {
  it('troca de PIN descarta só o registro ilegível, conta e mantém o resto', async () => {
    const { s, db } = await setupV2();
    await s.saveStaff(person('Ana', 1));
    await s.saveStaff(person('Beto', 2));
    await db.put('staff', { id: '00000000-0000-4000-8000-0000000000aa', iv: new Uint8Array(12).fill(7), data: new Uint8Array(40).fill(9).buffer });
    const again = await Session.open(db, await openKeys(db, PIN), C);
    expect(again.unreadableCount).toBe(1);
    const r = await again.changePin(PIN, '159357');
    expect(r).toEqual({ droppedContacts: 0, droppedStaff: 1 });
    expect(await db.count('staff')).toBe(2);
    const final = await Session.open(db, await openKeys(db, '159357'), C);
    expect((await final.listStaff()).map((m) => m.name).sort()).toEqual(['Ana', 'Beto']);
  });
});

describe('equipe e backup antigo', () => {
  it('backup sem equipe: arquivo e manifesto sem a chave; restaurar por cima esvazia a equipe só depois de verificar', async () => {
    const src = await setupV2(OTHER);
    const text = await (await exportV3(src.db, OTHER)).text();
    expect('staff' in JSON.parse(text)).toBe(false);

    const dest = await setupV2();
    await dest.s.saveStaff(person('Velha', 4));
    // arquivo adulterado (manifesto não confere): recusa e a equipe fica
    const bad = parseBackup(text);
    bad.settings = null;
    await expect(restoreBackup(dest.db, bad, OTHER, C)).rejects.toBeDefined();
    expect(await dest.db.count('staff')).toBe(1);

    const keys = await restoreBackup(dest.db, parseBackup(text), OTHER, C);
    expect(await dest.db.count('staff')).toBe(0);
    expect(await (await Session.open(dest.db, keys, C)).listStaff()).toEqual([]);
  });
});

describe('migração do banco v3 para v4', () => {
  it('mantém encomenda, contato e entrada de sync; staff nasce vazio', async () => {
    const name = `staff-mig-${++n}`;
    const { header, keys } = await createVault(PIN);
    const raw = await openDB(name, 3, {
      upgrade(db) {
        db.createObjectStore('meta');
        db.createObjectStore('packages', { keyPath: 'id' });
        db.createObjectStore('signatures', { keyPath: 'id' });
        db.createObjectStore('contacts', { keyPath: 'id' });
        db.createObjectStore('sync');
      },
    });
    await raw.put('meta', header, 'vault');
    const pid = '00000000-0000-4000-8000-0000000000b1';
    const pkg = createPackage({ code: 'ML1', carrier: 'mercado_livre', block: 'A', unit: '101', recipientName: 'Maria' }, 'Ana', new Date(), pid);
    await raw.put('packages', { id: pid, ...(await encryptJson(keys.data, pkg, pkgContext(pid))) });
    const cid = '00000000-0000-4000-8000-0000000000c1';
    const contact = { id: cid, block: 'A', unit: '101', entries: [{ phone: '11987654321' }], updatedAt: new Date().toISOString() };
    await raw.put('contacts', { id: cid, ...(await encryptJson(keys.data, contact, contactContext(cid))) });
    await raw.put('sync', { rev: 3, dirty: true, gen: 1 }, 'abc123');
    const before = { p: await raw.getAll('packages'), c: await raw.getAll('contacts'), s: await raw.getAll('sync'), m: await raw.getAll('meta') };
    raw.close();

    const db = await openDatabase(name);
    expect(db.version).toBe(DB_VERSION);
    expect(await db.getAll('packages')).toEqual(before.p);
    expect(await db.getAll('contacts')).toEqual(before.c);
    expect(await db.getAll('sync')).toEqual(before.s);
    expect(await db.getAll('meta')).toEqual(before.m);
    expect(await db.count('staff')).toBe(0);
    const s = await Session.open(db, keys, C);
    expect(s.get(pid)?.code).toBe('ML1');
    expect(await s.listContacts()).toHaveLength(1);
    expect(await s.listStaff()).toEqual([]);
  });
});
