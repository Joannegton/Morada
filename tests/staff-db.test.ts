import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { ADMIN_ONLY_TEXT } from '../src/db/vault-admin';
import { addAdminLock, addLock, closeAdmin, createLockedVault, createSharedLockVault, openAdminLock, promoteFromShared, revokeAdmin } from '../src/crypto/locks';
import { readLockout } from '../src/db/database';
import { attemptPin } from '../src/db/pin';
import { readStoredHeader, sealVaultEpoch, useMarkerStorage, VAULT_EPOCH_KEY } from '../src/db/vault-header';
import { encryptJson as sealJson } from '../src/crypto/vault';

const C = passthroughCoordinator;

// Poucas iterações aqui (o cabeçalho continua dizendo 600 mil) e uma contagem de derivações para provar "sem PBKDF2".
const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
let derivations = 0;
beforeAll(() => {
  crypto.subtle.deriveKey = ((algorithm: Pbkdf2Params, ...rest: unknown[]) => {
    if (algorithm.name === 'PBKDF2') derivations++;
    return (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)(algorithm.name === 'PBKDF2' ? { ...algorithm, iterations: 1000 } : algorithm, ...rest);
  }) as typeof crypto.subtle.deriveKey;
});
afterAll(() => {
  crypto.subtle.deriveKey = originalDeriveKey;
});
const PIN = 'Girassol azul 42!';
const OTHER = 'Lua cheia 7301!';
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

const stamp0 = '2026-01-01T00:00:00.000Z';
const person = (name: string, number: number, role: 'sindico' | 'subsindico' | 'porteiro' = 'porteiro', username?: string) => ({ name, role, number, ...(username !== undefined && { username }) });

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
    await s.changePin(PIN, 'Cafe com leite 15!');
    const again = await Session.open(db, await openKeys(db, 'Cafe com leite 15!'), C);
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
    const before = derivations;
    for (let i = 0; i < 201; i++) {
      const m = await s.saveStaff(person('Temp', 1 + (i % 99)));
      await s.removeStaff(m.id);
    }
    expect(derivations).toBe(before); // nenhum PBKDF2 por ciclo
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
    const r = await again.changePin(PIN, 'Cafe com leite 15!');
    expect(r).toEqual({ droppedContacts: 0, droppedStaff: 1 });
    expect(await db.count('staff')).toBe(2);
    const final = await Session.open(db, await openKeys(db, 'Cafe com leite 15!'), C);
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


// ---------- ID-058b: guardas da equipe no cofre v4 com várias fechaduras ----------
describe('equipe: guardas de administração e fechaduras', () => {
  const ADMIN = 'Ponte de vidro 4829!'; // 12+ caracteres
  const ADMIN2 = 'Sol de inverno 7301!';
  const COMMON = 'Lua cheia 7301!';
  const SHARED = 'Cafe com leite 15!';
  const NOW = () => 1_000_000;
  const stamp = '2026-01-01T00:00:00.000Z';

  async function putPerson(db: Awaited<ReturnType<typeof openDatabase>>, dataKey: CryptoKey, name: string, role: string, number: number, username?: string, active = true) {
    const id = crypto.randomUUID();
    const rec = { id, name, role, number, active, updatedAt: stamp, ...(username && { username }) };
    await db.put('staff', { id, ...(await sealJson(dataKey, rec, staffContext(id))) });
    return id;
  }

  /** Locks: 1 síndica (admin), 2 subsíndico (admin), 7 porteiro (comum); extra 20 = fechadura órfã; zero = a 0 comum. */
  async function v4(opts: { zero?: boolean; orphan?: boolean } = {}) {
    useMarkerStorage(undefined);
    const db = await openDatabase(`staff-${++n}`);
    let header;
    let keys;
    if (opts.zero) {
      const base = await createSharedLockVault(SHARED);
      const a0 = await openAdminLock(base.header, 0, SHARED);
      try {
        header = await promoteFromShared(base.header, a0, SHARED, { number: 1, pin: ADMIN }, { newPin: 'Chuva 519374!' });
      } finally {
        closeAdmin(a0);
      }
      keys = base.keys;
    } else {
      ({ header, keys } = await createLockedVault(1, ADMIN));
    }
    header = await addAdminLock(header, 1, ADMIN, 2, ADMIN2);
    const adm = await openAdminLock(header, 1, ADMIN);
    try {
      header = await addLock(header, adm, 7, COMMON);
      if (opts.orphan) header = await addLock(header, adm, 20, 'Chuva 903517!');
    } finally {
      closeAdmin(adm);
    }
    await db.put('meta', header, 'vault');
    await db.put('meta', await sealVaultEpoch(keys.data, header), VAULT_EPOCH_KEY);
    const ana = await putPerson(db, keys.data, 'Ana Souza', 'sindico', 1, 'ana');
    await putPerson(db, keys.data, 'Caio Reis', 'subsindico', 2, 'caio');
    const beto = await putPerson(db, keys.data, 'Beto Lima', 'porteiro', 7, 'beto');
    await putPerson(db, keys.data, 'Dani Sem Pin', 'porteiro', 8);
    const open = async (lock: number, pin: string) => {
      const r = await attemptPin(db, pin, NOW, C, { lock });
      if (!r.ok) throw new Error('deveria abrir');
      return Session.open(db, r.key, C);
    };
    return { db, open, ana, beto, header };
  }

  it('fechadura comum recusa saveStaff e removeStaff sem derivar e sem contar tentativa', async () => {
    const { db, open, ana } = await v4();
    const porter = await open(7, COMMON);
    const before = derivations;
    await expect(porter.saveStaff(person('Novo', 30))).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(porter.saveStaff(person('Ana Souza', 1, 'sindico', 'ana'), ana)).rejects.toThrow(ADMIN_ONLY_TEXT);
    await expect(porter.removeStaff(ana)).rejects.toThrow(ADMIN_ONLY_TEXT);
    expect(derivations).toBe(before);
    expect((await readLockout(db)).failures).toBe(0);
    expect((await porter.listStaff()).length).toBe(4);
  });

  it('o cabeçalho gravado vale a cada chamada: administrador rebaixado depois de aberto é recusado', async () => {
    const { db, open } = await v4();
    const s2 = await open(2, ADMIN2);
    await expect(s2.saveStaff(person('Novo', 30))).resolves.toBeDefined();
    const h = (await readStoredHeader(db)) as never;
    const adm = await openAdminLock(h, 1, ADMIN);
    const next = await revokeAdmin(h, adm, 2);
    closeAdmin(adm);
    await db.put('meta', next, 'vault');
    // Recusa de um jeito ou de outro (permissão pelo gravado, ou "mudou em outra janela"); nunca grava.
    await expect(s2.saveStaff(person('Outro', 31))).rejects.toThrow(new RegExp(`${ADMIN_ONLY_TEXT}|outra janela`));
    expect((await db.getAll('staff')).length).toBe(5); // 4 do cenário + a 'Novo' de antes; nada gravado
  });

  it('quem tem fechadura não muda nome, número, papel nem usuário; remover pede a senha do administrador', async () => {
    const { open, beto } = await v4();
    const admin = await open(1, ADMIN);
    await expect(admin.saveStaff(person('Beto Silva', 7, 'porteiro', 'beto'), beto)).rejects.toThrow(/nome/);
    await expect(admin.saveStaff(person('Beto Lima', 9, 'porteiro', 'beto'), beto)).rejects.toThrow(/número/);
    await expect(admin.saveStaff(person('Beto Lima', 7, 'subsindico', 'beto'), beto)).rejects.toThrow(/papel/);
    await expect(admin.saveStaff({ ...person('Beto Lima', 7), username: 'outro' }, beto)).rejects.toThrow(/usuário/);
    await expect(admin.saveStaff({ ...person('BETO  lima', 7), username: 'Beto' }, beto)).resolves.toMatchObject({ username: 'beto' });
    await expect(admin.removeStaff(beto)).rejects.toThrow(/só sai com a sua senha/);
    expect((await admin.listStaff()).some((p) => p.id === beto)).toBe(true);
  });

  it('pessoa sem fechadura edita e remove; número com fechadura órfã é recusado em pessoa nova', async () => {
    const { open } = await v4({ orphan: true });
    const admin = await open(1, ADMIN);
    const dani = (await admin.listStaff()).find((p) => p.name === 'Dani Sem Pin')!;
    await expect(admin.saveStaff({ ...person('Dani Nova', 8), username: 'dani' }, dani.id)).resolves.toMatchObject({ username: 'dani' });
    await expect(admin.saveStaff(person('Eva', 20))).rejects.toThrow(/sem dono/);
    await expect(admin.saveStaff(person('Dani Nova', 20), dani.id)).rejects.toThrow(/sem dono/);
    await expect(admin.saveStaff(person('Eva', 21))).resolves.toBeDefined();
    await admin.removeStaff(dani.id);
    expect((await admin.listStaff()).some((p) => p.id === dani.id)).toBe(false);
  });

  it('usuário único entre ativos e formato inválido recusado', async () => {
    const { open } = await v4();
    const admin = await open(1, ADMIN);
    await expect(admin.saveStaff({ ...person('Eva', 30), username: 'ANA' })).rejects.toThrow(/esse usuário/);
    await expect(admin.saveStaff({ ...person('Eva', 30), username: 'Pórtaria' })).rejects.toThrow(/reservado/);
    await expect(admin.saveStaff({ ...person('Eva', 30), username: 'a' })).rejects.toBeInstanceOf(UserError);
    await expect(admin.saveStaff({ ...person('Eva', 30), username: '' })).resolves.not.toHaveProperty('username');
  });

  it('cabeçalho rebaixado para v2 por baixo de uma sessão v4: recusa e nada é gravado', async () => {
    const { db, open } = await v4();
    const admin = await open(1, ADMIN);
    const other = await openDatabase(`staff-${++n}`);
    await initializeVaultV2(other, PIN, C);
    await db.put('meta', (await readStoredHeader(other))!, 'vault');
    await expect(admin.saveStaff(person('Novo', 30))).rejects.toBeInstanceOf(Error);
    expect((await db.getAll('staff')).length).toBe(4);
  });

  it('remover registro existente porém ilegível, com fechaduras no cabeçalho, é recusado', async () => {
    const { db, open } = await v4();
    const admin = await open(1, ADMIN);
    const id = '00000000-0000-4000-8000-0000000000bb';
    await db.put('staff', { id, iv: new Uint8Array(12).fill(7), data: new Uint8Array(40).fill(9).buffer });
    await expect(admin.removeStaff(id)).rejects.toThrow('Registro ilegível. Chame o síndico.');
    expect(await db.get('staff', id)).toBeDefined();
  });

  it('usuário repetido entre ativas no cofre é recusado pela conferência de backup', async () => {
    const src = await setupV2(OTHER);
    const keys = await openKeys(src.db, OTHER);
    for (const [i, name] of ['Ana', 'Beto'].entries()) {
      const id = `00000000-0000-4000-8000-00000000010${i}`;
      const rec = { id, name, role: 'porteiro', number: i + 1, active: true, updatedAt: stamp0, username: 'repetido' };
      await src.db.put('staff', { id, ...(await sealJson(keys.data, rec, staffContext(id))) });
    }
    // A mesma conferência (`assertStaffList`) vale ao exportar e ao restaurar: o arquivo nem chega a existir.
    await expect(exportV3(src.db, OTHER)).rejects.toThrow(/corrompidos/);
  });

  it('sessão da fechadura 0 com PINs pessoais: operador recusado e lista sem quem tem PIN', async () => {
    const { open } = await v4({ zero: true });
    const shared = await open(0, 'Chuva 519374!');
    expect(shared.lockNumber).toBe(0);
    await expect(shared.setOperator('Beto Lima')).rejects.toThrow('Beto Lima tem PIN próprio.');
    await expect(shared.setOperator('  ana   SOUZA')).rejects.toThrow(/PIN próprio/);
    await shared.setOperator('Dani Sem Pin'); // sem fechadura
    await shared.setOperator('Visitante');
    expect(shared.operator).toBe('Visitante');
    const names = (await shared.operatorChoices()).filter((p) => p.active).map((p) => p.name);
    expect(names).toEqual(['Dani Sem Pin']);
  });

  it('sessão de pessoa e cofre só com a 0 mantêm o comportamento (operatorChoices completo)', async () => {
    const { s } = await setup();
    await s.saveStaff(person('Ana Souza', 1, 'sindico'));
    await s.setOperator('Ana Souza');
    expect((await s.operatorChoices()).map((p) => p.name)).toEqual(['Ana Souza']);
  });
});

describe('equipe e backup com usuário', () => {
  it('o usuário vai no backup (cifrado) e backup antigo sem usuário restaura', async () => {
    const src = await setupV2(OTHER);
    await src.s.saveStaff({ ...person('Ana', 1), username: 'Ana.Silva' });
    await src.s.saveStaff(person('Beto', 2));
    const text = await (await exportV3(src.db, OTHER)).text();
    expect(text).not.toContain('ana.silva');
    const dest = await setupV2();
    const keys = await restoreBackup(dest.db, parseBackup(text), OTHER, C);
    const list = await (await Session.open(dest.db, keys, C)).listStaff();
    expect(list.find((p) => p.name === 'Ana')?.username).toBe('ana.silva');
    expect(list.find((p) => p.name === 'Beto')).not.toHaveProperty('username');
  });
});
