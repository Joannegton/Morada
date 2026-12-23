import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptBytes, encryptBytes, encryptJson, openVault, WrongPinError, type VaultHeaderV2 } from '../src/crypto/vault';
import { createBackupKey, openBackupKey, type BackupKeyHeader } from '../src/crypto/backup-key';
import {
  BACKUP_TOO_BIG_MESSAGE,
  countUnsentChanges,
  exportBackup,
  InvalidBackupError,
  manifestMaxBytes,
  MAX_BACKUP_BYTES,
  MAX_BACKUP_RECORDS,
  MAX_PACKAGE_CIPHERTEXT_BYTES,
  MAX_SIGNATURE_CIPHERTEXT_BYTES,
  parseBackup,
  restoreBackup,
} from '../src/db/backup';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { OLD_BACKUP_WARNING, shortPinBackupWarning, unsentChangesWarning } from '../src/domain/restore-warning';
import { UserError, VaultChangedError } from '../src/errors';
import { exportV3, legacyBackupText } from './helpers/backup-fixtures';
import { createV1Database, V1_PIN } from './helpers/v1-fixture';

const C = passthroughCoordinator;
const PIN = '482915';
const DEST_PIN = 'Lua cheia 7301!';
let n = 0;
const freshDb = () => openDatabase(`bk3-${++n}`);
const input = (code: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit: '302', recipientName: 'Maria' });
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

afterEach(() => vi.restoreAllMocks());

async function source() {
  const db = await freshDb();
  const s = await Session.open(db, await initializeVaultV2(db, PIN, C), C);
  await s.setOperator('Ana');
  const p = await s.receive(input('BK1'));
  await s.deliver([p.id], 'João', new Uint8Array([137, 80, 78, 71, 9, 9]));
  await s.saveContact('', '101', [{ phone: '11987654321' }]);
  return { db, s, p };
}

async function destination() {
  const db = await freshDb();
  const s = await Session.open(db, await initializeVaultV2(db, DEST_PIN, C), C);
  await s.setOperator('Bia');
  const p = await s.receive(input('DEST1'));
  return { db, p, header: (await readVaultHeader(db))! };
}

async function expectIntact(d: Awaited<ReturnType<typeof destination>>) {
  expect(await readVaultHeader(d.db)).toEqual(d.header);
  const s = await Session.open(d.db, await openVault(DEST_PIN, (await readVaultHeader(d.db))!), C);
  expect(s.get(d.p.id)?.code).toBe('DEST1');
}

describe('backup v3: formato e round-trip', () => {
  it('round-trip pela sessão (pede o PIN): restaura com cofre v2 novo e dados legíveis', async () => {
    const { s, p } = await source();
    const text = await (await s.backup(PIN)).text();
    const file = JSON.parse(text);
    expect(file.version).toBe(3);
    expect(Object.keys(file).sort()).toEqual(
      ['format', 'version', 'createdAt', 'backupKey', 'manifest', 'settings', 'packages', 'signatures', 'contacts'].sort(),
    );
    expect(text).not.toContain('11987654321');
    expect(text).not.toContain('Maria');

    const d = await destination();
    const keys = await restoreBackup(d.db, parseBackup(text), PIN, C);
    const r = await Session.open(d.db, keys, C);
    expect(r.get(p.id)?.code).toBe('BK1');
    expect(r.list()).toHaveLength(1);
    expect(await r.listContacts()).toHaveLength(1);
    expect(r.settings.lastOperator).toBe('Ana');
    expect(new Uint8Array(await (await r.loadSignature(r.get(p.id)!.signatureId!)).arrayBuffer())).toEqual(
      new Uint8Array([137, 80, 78, 71, 9, 9]),
    );
  });

  it('backup recusa PIN errado', async () => {
    const { s } = await source();
    await expect(s.backup('111222')).rejects.toBeInstanceOf(WrongPinError);
  });

  it('o arquivo não contém M nem nada derivado de M (keyId, verificador, embrulho do cofre)', async () => {
    // captura os bytes aleatórios de 32 bytes sorteados na criação do cofre: um deles é M
    const original = crypto.getRandomValues.bind(crypto);
    const sorted: Uint8Array[] = [];
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((a: Uint8Array<ArrayBuffer>) => {
      const out = original(a);
      if (a.length === 32) sorted.push(new Uint8Array(a));
      return out;
    }) as typeof crypto.getRandomValues);
    const db = await freshDb();
    const s = await Session.open(db, await initializeVaultV2(db, PIN, C), C);
    spy.mockRestore();
    expect(sorted).toHaveLength(1);
    const m = sorted[0]!;
    await s.setOperator('Ana');
    const p = await s.receive(input('NM1'));
    await s.deliver([p.id], 'João', new Uint8Array([1, 2, 3]));

    const header = (await readVaultHeader(db)) as VaultHeaderV2;
    const text = await (await s.backup(PIN)).text();
    const probes: Record<string, Uint8Array> = {
      M: m,
      keyId: header.keyId,
      salt: header.salt,
      wrapped: new Uint8Array(header.wrapped.data),
      verifier: new Uint8Array(header.verifier.data),
      verifierIv: header.verifier.iv,
    };
    for (const [name, bytes] of Object.entries(probes)) {
      expect(text, name).not.toContain(b64(bytes));
      expect(text, name).not.toContain(hex(bytes));
      expect(text, name).not.toContain(encodeURIComponent(b64(bytes)));
    }
    const file = JSON.parse(text);
    expect(file.vault).toBeUndefined();
    expect(file.backupKey.keyId).toBeUndefined();
    // os registros não abrem com a chave de dados do aparelho
    const keys = await openVault(PIN, header);
    const rec = file.packages[0];
    const raw = Uint8Array.from(atob(rec.data), (c) => c.charCodeAt(0));
    await expect(
      crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(atob(rec.iv), (c) => c.charCodeAt(0)), additionalData: new TextEncoder().encode(`pkg:${rec.id}`) }, keys.data, raw),
    ).rejects.toBeDefined();
  });

  it('cada arquivo tem BK e salt próprios; salt diferente do cofre', async () => {
    const { db } = await source();
    const a = JSON.parse(await (await exportV3(db, PIN)).text());
    const b = JSON.parse(await (await exportV3(db, PIN)).text());
    expect(a.backupKey.salt).not.toBe(b.backupKey.salt);
    expect(a.backupKey.wrapped.data).not.toBe(b.backupKey.wrapped.data);
    expect(a.backupKey.iterations).toBe(600_000);
    expect(a.packages[0].data).not.toBe(b.packages[0].data);
    expect(a.backupKey.salt).not.toBe(b64(((await readVaultHeader(db)) as VaultHeaderV2).salt));
  });

  it('restauração gera M novo (keyId diferente do de origem e do destino)', async () => {
    const { db } = await source();
    const origin = (await readVaultHeader(db)) as VaultHeaderV2;
    const d = await destination();
    await restoreBackup(d.db, parseBackup(await (await exportV3(db, PIN)).text()), PIN, C);
    const now = (await readVaultHeader(d.db)) as VaultHeaderV2;
    expect(now.version).toBe(2);
    expect(now.keyId).not.toEqual(origin.keyId);
    expect(now.keyId).not.toEqual((d.header as VaultHeaderV2).keyId);
  });

  it('exportar recusa se houver registro corrompido', async () => {
    const { db, s } = await source();
    await db.put('packages', { id: 'bad', iv: new Uint8Array(12), data: new ArrayBuffer(32) });
    await expect(s.backup(PIN)).rejects.toBeInstanceOf(UserError);
    await expect(s.backup(PIN)).rejects.toThrow('Reparar');
  });
});

describe('backup v1 e v2 (fixtures) continuam restaurando, com M novo', () => {
  it('v1', async () => {
    const name = `bk3-${++n}`;
    await createV1Database(name, { packages: 2, contacts: 1 });
    const db = await openDatabase(name);
    const text = await legacyBackupText(db);
    expect(parseBackup(text).header.version).toBe(1);
    const d = await destination();
    const r = await Session.open(d.db, await restoreBackup(d.db, parseBackup(text), V1_PIN, C), C);
    expect(r.list()).toHaveLength(2);
    expect(await r.listContacts()).toHaveLength(1);
    expect(((await readVaultHeader(d.db)) as VaultHeaderV2).version).toBe(2);
  });

  it('v2 (código do ID-030): M de origem não é reaproveitado', async () => {
    const { db, p } = await source();
    const origin = (await readVaultHeader(db)) as VaultHeaderV2;
    const text = await legacyBackupText(db);
    const parsed = parseBackup(text);
    expect(parsed.header.version).toBe(2);
    const d = await destination();
    const keys = await restoreBackup(d.db, parsed, PIN, C);
    const r = await Session.open(d.db, keys, C);
    expect(r.get(p.id)?.code).toBe('BK1');
    expect(await r.listContacts()).toHaveLength(1);
    const now = (await readVaultHeader(d.db)) as VaultHeaderV2;
    expect(now.keyId).not.toEqual(origin.keyId);
  });
});

describe('backup v3: adulteração não apaga nada', () => {
  async function make() {
    const { db } = await source();
    return JSON.parse(await (await exportV3(db, PIN)).text()) as Record<string, any>;
  }
  const flip = (text: string, at = 0) => {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    bytes[at]! ^= 1;
    return btoa(String.fromCharCode(...bytes));
  };
  async function expectRejected(file: unknown) {
    const d = await destination();
    let err: unknown;
    try {
      await restoreBackup(d.db, parseBackup(JSON.stringify(file)), PIN, C);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UserError);
    await expectIntact(d);
  }

  const cases: [string, (f: Record<string, any>) => void][] = [
    ['byte do registro', (f) => (f.packages[0].data = flip(f.packages[0].data))],
    ['último byte (tag) do registro', (f) => (f.packages[0].data = flip(f.packages[0].data, 20))],
    ['IV do registro', (f) => (f.packages[0].iv = flip(f.packages[0].iv))],
    ['id do registro (AAD)', (f) => (f.packages[0].id = 'outro-id')],
    ['assinatura', (f) => (f.signatures[0].data = flip(f.signatures[0].data))],
    ['ajustes', (f) => (f.settings.data = flip(f.settings.data))],
    ['contato', (f) => (f.contacts[0].data = flip(f.contacts[0].data))],
    ['embrulho da BK', (f) => (f.backupKey.wrapped.data = flip(f.backupKey.wrapped.data))],
    ['IV do embrulho', (f) => (f.backupKey.wrapped.iv = flip(f.backupKey.wrapped.iv))],
    ['salt', (f) => (f.backupKey.salt = flip(f.backupKey.salt))],
    ['manifest', (f) => (f.manifest.data = flip(f.manifest.data))],
    ['IV do manifest', (f) => (f.manifest.iv = flip(f.manifest.iv))],
    ['data de criação', (f) => (f.createdAt = '2020-01-01T00:00:00.000Z')],
    ['registro removido', (f) => f.packages.pop()],
    ['assinatura removida', (f) => f.signatures.pop()],
    ['contato removido', (f) => f.contacts.pop()],
    ['ajustes removidos', (f) => (f.settings = null)],
    ['registro duplicado', (f) => f.packages.push(f.packages[0])],
    ['registros trocados de lugar entre tipos', (f) => ([f.packages[0], f.signatures[0]] = [f.signatures[0], f.packages[0]])],
    ['campo extra no topo', (f) => (f.extra = 1)],
    ['campo extra na chave de backup', (f) => (f.backupKey.keyId = 'AAAA')],
    ['campo extra no registro', (f) => (f.packages[0].extra = 1)],
    ['cofre v2 embutido', (f) => (f.vault = { version: 2 })],
    ['iterações menores', (f) => (f.backupKey.iterations = 100_000)],
    ['iterações maiores', (f) => (f.backupKey.iterations = 600_001)],
    ['salt curto', (f) => (f.backupKey.salt = btoa('x'.repeat(8)))],
    ['embrulho curto', (f) => (f.backupKey.wrapped.data = btoa('x'.repeat(40)))],
    ['embrulho longo', (f) => (f.backupKey.wrapped.data = btoa('x'.repeat(60)))],
    ['IV curto', (f) => (f.packages[0].iv = btoa('x'.repeat(8)))],
    ['base64 não canônico', (f) => (f.packages[0].iv = f.packages[0].iv.replace(/.(=*)$/, (_m: string, eq: string) => `B${eq}`))],
    ['manifest ausente', (f) => delete f.manifest],
    ['contatos como objeto', (f) => (f.contacts = {})],
  ];

  it.each(cases)('recusa: %s', async (_name, mutate) => {
    const f = await make();
    mutate(f);
    await expectRejected(f);
  });

  it('PIN errado: WrongPinError e destino intacto', async () => {
    const f = await make();
    const d = await destination();
    await expect(restoreBackup(d.db, parseBackup(JSON.stringify(f)), '111222', C)).rejects.toBeInstanceOf(WrongPinError);
    await expectIntact(d);
  });

  // ---- forjar registros autênticos (com a BK do arquivo) para isolar cada defesa ----
  const unb64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
  const bkOf = (f: Record<string, any>) => openBackupKey(PIN, parseBackup(JSON.stringify(f)).header as BackupKeyHeader);
  const seal = async (bk: CryptoKey, id: string, plain: Uint8Array<ArrayBuffer>, context: string) => {
    const blob = await encryptBytes(bk, plain, context);
    return { id, iv: b64(blob.iv), data: b64(new Uint8Array(blob.data)) };
  };
  const plainOf = async (bk: CryptoKey, rec: { iv: string; data: string }, context: string) =>
    decryptBytes(bk, { iv: unb64(rec.iv), data: unb64(rec.data).buffer }, context);
  /** Refaz o manifest do arquivo (ids de cada lista) com a BK: o arquivo fica coerente e só a defesa isolada pode recusar. */
  const resignFile = async (f: Record<string, any>, bk: CryptoKey) => {
    const ids = (l: { id: string }[]) => l.map((r) => r.id).sort();
    const blob = await encryptJson(
      bk,
      { createdAt: f.createdAt, settings: f.settings !== null, packages: ids(f.packages), signatures: ids(f.signatures), contacts: ids(f.contacts), ...(f.staff ? { staff: ids(f.staff) } : {}) },
      'backup:v3:manifest',
    );
    f.manifest = { iv: b64(blob.iv), data: b64(new Uint8Array(blob.data)) };
  };
  async function expectRejectedWith(file: unknown, text: string | undefined, error: new (...a: never[]) => unknown = InvalidBackupError) {
    const d = await destination();
    const err = await restoreBackup(d.db, parseBackup(JSON.stringify(file)), PIN, C).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(error);
    if (text) expect((err as Error).message).toContain(text);
    await expectIntact(d);
  }

  it('registro autêntico acrescentado SEM atualizar o manifest: só o manifest detecta', async () => {
    const f = await make();
    const bk = await bkOf(f);
    const plain = JSON.parse(new TextDecoder().decode(await plainOf(bk, f.packages[0], `backup:v3:pkg:${f.packages[0].id}`)));
    const id = 'extra-pkg';
    f.packages.push(await seal(bk, id, new TextEncoder().encode(JSON.stringify({ ...plain, id })) as Uint8Array<ArrayBuffer>, `backup:v3:pkg:${id}`));
    // com o manifest refeito o acréscimo seria aceito (é um registro autêntico e válido): prova de que a recusa vem do manifest
    const sane = structuredClone(f);
    await resignFile(sane, bk);
    const d = await destination();
    await restoreBackup(d.db, parseBackup(JSON.stringify(sane)), PIN, C);
    expect(await d.db.count('packages')).toBe(2);
    await expectRejectedWith(f, 'lista corrompida');
  });

  it('assinatura no lugar do contato, mesmo id e manifest coerente: falha só pela AAD', async () => {
    const f = await make();
    const bk = await bkOf(f);
    const id = f.contacts[0].id;
    f.contacts[0] = await seal(bk, id, new Uint8Array([137, 80, 78, 71]), `backup:v3:sig:${id}`);
    await resignFile(f, bk);
    await expectRejectedWith(f, 'contato corrompido');
  });

  it('registro sem o prefixo backup:v3: no AAD falha', async () => {
    const f = await make();
    const bk = await bkOf(f);
    const id = f.packages[0].id;
    f.packages[0] = await seal(bk, id, await plainOf(bk, f.packages[0], `backup:v3:pkg:${id}`), `pkg:${id}`);
    await expectRejectedWith(f, 'encomenda corrompida');
  });

  it('embrulho de M de um cofre v2 como backupKey: WrongPinError', async () => {
    const f = await make();
    const header = (await readVaultHeader(await source().then((x) => x.db))) as VaultHeaderV2;
    f.backupKey = {
      salt: b64(header.salt),
      iterations: header.iterations,
      wrapped: { iv: b64(header.wrapped.iv), data: b64(new Uint8Array(header.wrapped.data)) },
    };
    await expectRejectedWith(f, undefined, WrongPinError);
  });

  it('ajustes de v3 com id diferente de "settings" são recusados', async () => {
    const f = await make();
    f.settings.id = 'outro';
    expect(() => parseBackup(JSON.stringify(f))).toThrow('ajustes');
  });

  describe('limites de tamanho (antes de decodificar)', () => {
    const big = (bytes: number) => 'A'.repeat(Math.ceil(bytes / 3) * 4 + 8);

    it('manifest: 200 + 70 por registro; no limite passa o parse, acima recusa por tamanho', async () => {
      const f = await make();
      const total = f.packages.length + f.signatures.length + f.contacts.length;
      const max = manifestMaxBytes(total);
      expect(max).toBe(200 + 70 * total);
      const at = { ...f, manifest: { iv: f.manifest.iv, data: btoa('x'.repeat(max)) } };
      expect(parseBackup(JSON.stringify(at)).manifest).not.toBeNull();
      const over = { ...f, manifest: { iv: f.manifest.iv, data: btoa('x'.repeat(max + 1)) } };
      expect(() => parseBackup(JSON.stringify(over))).toThrow(InvalidBackupError);
      expect(() => parseBackup(JSON.stringify({ ...f, manifest: { iv: f.manifest.iv, data: big(max) } }))).toThrow('tamanho');
    });

    it('a conta do manifest só vale depois de validar os arrays', async () => {
      const f = await make();
      expect(() => parseBackup(JSON.stringify({ ...f, packages: {}, manifest: { iv: f.manifest.iv, data: big(1e6) } }))).toThrow('listas');
    });

    it('encomenda (64 KiB) e assinatura (512 KiB) por registro', async () => {
      const f = await make();
      const rec = (r: Record<string, string>, data: string) => ({ ...r, data });
      expect(parseBackup(JSON.stringify({ ...f, packages: [rec(f.packages[0], btoa('x'.repeat(MAX_PACKAGE_CIPHERTEXT_BYTES)))] }))).toBeDefined();
      expect(() => parseBackup(JSON.stringify({ ...f, packages: [rec(f.packages[0], btoa('x'.repeat(MAX_PACKAGE_CIPHERTEXT_BYTES + 1)))] }))).toThrow('tamanho');
      expect(() => parseBackup(JSON.stringify({ ...f, packages: [rec(f.packages[0], big(MAX_PACKAGE_CIPHERTEXT_BYTES))] }))).toThrow('tamanho');
      expect(parseBackup(JSON.stringify({ ...f, signatures: [rec(f.signatures[0], btoa('x'.repeat(MAX_SIGNATURE_CIPHERTEXT_BYTES)))] }))).toBeDefined();
      expect(() => parseBackup(JSON.stringify({ ...f, signatures: [rec(f.signatures[0], btoa('x'.repeat(MAX_SIGNATURE_CIPHERTEXT_BYTES + 1)))] }))).toThrow('tamanho');
    });

    it('teto de contagem: 100 mil encomendas/assinaturas', async () => {
      const f = await make();
      const many = Array.from({ length: MAX_BACKUP_RECORDS + 1 }, (_, i) => ({ id: `r${i}`, iv: f.packages[0].iv, data: f.packages[0].data }));
      expect(() => parseBackup(JSON.stringify({ ...f, packages: many }))).toThrow('registros demais');
      expect(() => parseBackup(JSON.stringify({ ...f, signatures: many }))).toThrow('registros demais');
    });

    it('embrulho, salt e IV continuam com tamanho fixo', async () => {
      const f = await make();
      expect(() => parseBackup(JSON.stringify({ ...f, backupKey: { ...f.backupKey, wrapped: { ...f.backupKey.wrapped, data: 'A'.repeat(200) } } }))).toThrow('tamanho');
      expect(() => parseBackup(JSON.stringify({ ...f, packages: [{ ...f.packages[0], iv: 'A'.repeat(100) }] }))).toThrow('tamanho');
    });
  });

  it('export grande demais: mensagem própria (limite de restauração)', async () => {
    const { db } = await source();
    const err = await exportV3(db, PIN, { maxBytes: 1000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe('Backup grande demais para restaurar. Apague encomendas antigas.');
    expect((err as Error).message).toBe(BACKUP_TOO_BIG_MESSAGE);
    await expect(exportV3(db, PIN, { maxBytes: MAX_BACKUP_BYTES })).resolves.toBeInstanceOf(Blob);
  });

  it('export com o cofre trocado entre a conferência do PIN e a trava: VaultChangedError', async () => {
    const { db, s } = await source();
    const expected = (await readVaultHeader(db))!;
    await s.changePin(PIN, DEST_PIN);
    const keys = await openVault(DEST_PIN, (await readVaultHeader(db))!);
    await expect(exportBackup(db, keys.data, await createBackupKey(DEST_PIN), { expected })).rejects.toBeInstanceOf(VaultChangedError);
  });

  it('versão 4 pede atualização do app', async () => {
    const f = await make();
    expect(() => parseBackup(JSON.stringify({ ...f, version: 4 }))).toThrow('atualize o app');
  });
});

describe('restauração limpa a sincronização', () => {
  async function withSync(db: Db, dirty: number, clean = 1) {
    await db.put('meta', { id: 'sync-config', iv: new Uint8Array(12), data: new ArrayBuffer(16) }, 'sync-config');
    for (let i = 0; i < dirty; i++) await db.put('sync', { rev: i, dirty: true }, `d${i}`);
    for (let i = 0; i < clean; i++) await db.put('sync', { rev: i, dirty: false }, `c${i}`);
  }

  it('apaga `sync` e `sync-config` e deixa o aparelho sem sincronização', async () => {
    const { db } = await source();
    const text = await (await exportV3(db, PIN)).text();
    const d = await destination();
    await withSync(d.db, 2);
    await restoreBackup(d.db, parseBackup(text), PIN, C);
    expect(await d.db.count('sync')).toBe(0);
    expect(await d.db.get('meta', 'sync-config')).toBeUndefined();
  });

  it('adulteração não limpa a sincronização', async () => {
    const { db } = await source();
    const f = JSON.parse(await (await exportV3(db, PIN)).text());
    f.packages.pop();
    const d = await destination();
    await withSync(d.db, 1);
    await expect(restoreBackup(d.db, parseBackup(JSON.stringify(f)), PIN, C)).rejects.toBeInstanceOf(InvalidBackupError);
    expect(await d.db.count('sync')).toBe(2);
    expect(await d.db.get('meta', 'sync-config')).toBeDefined();
  });

  it('backups v1 e v2 também limpam', async () => {
    const { db } = await source();
    const d = await destination();
    await withSync(d.db, 1);
    await restoreBackup(d.db, parseBackup(await legacyBackupText(db)), PIN, C);
    expect(await d.db.count('sync')).toBe(0);
    expect(await d.db.get('meta', 'sync-config')).toBeUndefined();
  });

  it('aviso: conta só os `dirty`; sem sync (zero) não aparece', async () => {
    const d = await destination();
    expect(await countUnsentChanges(d.db)).toBe(0);
    expect(unsentChangesWarning(0)).toBeNull();
    await withSync(d.db, 3, 2);
    expect(await countUnsentChanges(d.db)).toBe(3);
    expect(unsentChangesWarning(3)).toBe(
      'A sincronização será desligada neste aparelho. 3 mudanças ainda não enviadas serão perdidas.',
    );
    expect(unsentChangesWarning(1)).toContain('1 mudança ainda não enviada será perdida.');
    expect(unsentChangesWarning(-1)).toBeNull();
  });
});

describe('avisos de texto', () => {
  it('PIN curto no backup: só abaixo de 8 dígitos, sem bloquear', () => {
    expect(shortPinBackupWarning('')).toBeNull();
    expect(shortPinBackupWarning('482915')).toBe(
      'Senha curta: quem pegar o arquivo pode descobri-la em minutos. Use 8 caracteres ou mais.',
    );
    expect(shortPinBackupWarning('4829157')).not.toBeNull();
    expect(shortPinBackupWarning('48291573')).toBeNull();
    expect(shortPinBackupWarning('482915739104')).toBeNull();
  });

  it('backup antigo: texto fixo', () => {
    expect(OLD_BACKUP_WARNING).toBe('Backup antigo: não dá para conferir se está completo. Depois de restaurar, gere um backup novo.');
  });
});
