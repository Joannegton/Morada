import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptBytes, openVault, WrongPinError } from '../src/crypto/vault';
import { openDatabase, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { DuplicatePackageError, Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { createBackupKey } from '../src/crypto/backup-key';
import { exportBackup, parseBackup, restoreBackup } from '../src/db/backup';
import { sigContext } from '../src/db/contexts';
import { UserError } from '../src/errors';

let n = 0;
const freshDb = () => openDatabase(`conc-${++n}`);
const PIN = '482915';
const NEW_PIN = 'Lua cheia 7301!';
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
const input = (code: string) => ({
  code,
  carrier: 'mercado_livre' as const,
  block: '',
  unit: '302',
  recipientName: 'Maria',
});

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const db = await freshDb();
  const session = await Session.open(db, await initializeVaultV2(db, PIN));
  await session.setOperator('Ana');
  return { db, session };
}

const reopen = async (db: Db, pin: string) => Session.open(db, await openVault(pin, (await readVaultHeader(db))!));

async function bytesOf(blob: Blob): Promise<number[]> {
  return [...new Uint8Array(await blob.arrayBuffer())];
}

/** Tudo no banco decifra com o PIN dado (encomendas, ajustes e assinaturas). */
async function expectAllReadable(db: Db, pin: string) {
  const key = await openVault(pin, (await readVaultHeader(db))!);
  const s = await Session.open(db, key);
  for (const sig of await db.getAll('signatures')) await decryptBytes(key.data, sig, sigContext(sig.id));
  return s;
}

/** Faz a nésima chamada (a partir de agora) a um método de IDBObjectStore lançar erro. */
function failNth(method: 'put' | 'delete', nth: number, only?: string) {
  const original = IDBObjectStore.prototype[method] as (...a: unknown[]) => IDBRequest;
  let calls = 0;
  return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    if ((!only || this.name === only) && ++calls === nth) throw new Error('falha simulada');
    return original.apply(this, args);
  } as never);
}

describe('troca de PIN com gravações concorrentes', () => {
  async function checkAfterSwap(db: Db, session: Session, id: string) {
    const reopened = await expectAllReadable(db, NEW_PIN);
    expect(reopened.get(id)?.status).toBe('entregue');
    const sigId = reopened.get(id)!.signatureId!;
    expect(await bytesOf(await reopened.loadSignature(sigId))).toEqual([...PNG]);
    await expect(openVault(PIN, (await readVaultHeader(db))!)).rejects.toBeInstanceOf(WrongPinError);
    expect(await bytesOf(await session.loadSignature(sigId))).toEqual([...PNG]);
  }

  it('changePin e deliver juntos', async () => {
    const { db, session } = await setup();
    const p = await session.receive(input('A1'));
    await Promise.all([session.changePin(PIN, NEW_PIN), session.deliver([p.id], 'João', PNG)]);
    await checkAfterSwap(db, session, p.id);
  });

  it('deliver e changePin juntos (ordem inversa)', async () => {
    const { db, session } = await setup();
    const p = await session.receive(input('A1'));
    await Promise.all([session.deliver([p.id], 'João', PNG), session.changePin(PIN, NEW_PIN)]);
    await checkAfterSwap(db, session, p.id);
  });

  it('M local novo: deliver disparado no meio da leitura das assinaturas', async () => {
    const { db, session } = await setup();
    const first = await session.receive(input('A1'));
    await session.deliver([first.id], 'João', PNG);
    const second = await session.receive(input('A2'));

    const original = IDBObjectStore.prototype.getAll;
    let pending: Promise<void> | undefined;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore, ...args) {
      pending = session.deliver([second.id], 'Maria', PNG);
      return original.apply(this, args as Parameters<typeof original>);
    });
    await session.renewLocalMaster(PIN); // a troca de PIN não recifra; a recifragem é a do M local novo
    expect(spy).toHaveBeenCalled();
    await pending;

    const reopened = await expectAllReadable(db, PIN);
    expect(reopened.get(first.id)?.status).toBe('entregue');
    expect(reopened.get(second.id)?.status).toBe('entregue');
    expect(reopened.get(second.id)?.events.at(-1)?.action).toBe('entregue');
    expect(await db.count('signatures')).toBe(2);
    expect(await bytesOf(await reopened.loadSignature(reopened.get(second.id)!.signatureId!))).toEqual([...PNG]);
  });

  it('receive depois de changePin grava com a chave nova', async () => {
    const { db, session } = await setup();
    const [, rec] = await Promise.all([session.changePin(PIN, NEW_PIN), session.receive(input('B1'))]);
    const reopened = await expectAllReadable(db, NEW_PIN);
    expect(reopened.get(rec.id)?.code).toBe('B1');
    await expect(openVault(PIN, (await readVaultHeader(db))!)).rejects.toBeInstanceOf(WrongPinError);
  });
});

describe('falha no meio da recifragem (M local novo)', () => {
  async function scenario(deliveries: number, failAt: number) {
    const { db, session } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < deliveries; i++) {
      const p = await session.receive(input(`C${i}`));
      await session.deliver([p.id], 'João', PNG);
      ids.push(p.id);
    }
    if (deliveries === 0) ids.push((await session.receive(input('C0'))).id);
    const before = session.list();
    failNth('put', failAt + 2); // +2: a conferência do PIN grava o bloqueio duas vezes antes da recifragem
    await expect(session.renewLocalMaster(PIN)).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();

    await openVault(PIN, (await readVaultHeader(db))!);
    const reopened = await expectAllReadable(db, PIN);
    expect(reopened.list()).toEqual(before);
    expect(session.list()).toEqual(before);
    for (const id of ids) {
      const sig = session.get(id)?.signatureId;
      if (sig) expect(await bytesOf(await session.loadSignature(sig))).toEqual([...PNG]);
    }
    const next = await session.receive(input('POS'));
    expect((await expectAllReadable(db, PIN)).get(next.id)?.code).toBe('POS');
  }

  it('na 3ª gravação', () => scenario(1, 3));
  it('na última gravação (2 entregues, 2 assinaturas)', () => scenario(2, 6));
});

describe('fila de escrita', () => {
  it('não trava depois de uma gravação que falha', async () => {
    const { session } = await setup();
    const failed = session.deliver([], 'João', PNG);
    const ok = session.receive(input('D1'));
    await expect(failed).rejects.toBeInstanceOf(UserError);
    expect((await ok).code).toBe('D1');
  });

  it('dois receive com o mesmo código: um grava, outro é duplicidade', async () => {
    const { db, session } = await setup();
    const results = await Promise.allSettled([session.receive(input('E1')), session.receive(input('E1'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(DuplicatePackageError);
    expect(await db.count('packages')).toBe(1);
  });

  it('entrega em lote é atômica: falha na 2ª encomenda não persiste nada', async () => {
    const { db, session } = await setup();
    const a = await session.receive(input('F1'));
    const b = await session.receive(input('F2'));
    failNth('put', 2, 'packages');
    await expect(session.deliver([a.id, b.id], 'João', PNG)).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();
    expect(await db.count('signatures')).toBe(0);
    expect(session.get(a.id)?.status).toBe('aguardando');
    expect(session.get(b.id)?.status).toBe('aguardando');
    const reopened = await reopen(db, PIN);
    expect(reopened.get(a.id)?.status).toBe('aguardando');
    expect(reopened.get(b.id)?.status).toBe('aguardando');
  });

  it('purgeExpired é atômico: falha no 2º delete não muda nada', async () => {
    const { db, session } = await setup();
    const ids: string[] = [];
    for (const code of ['G1', 'G2']) {
      const p = await session.receive(input(code));
      await session.deliver([p.id], 'João', PNG);
      ids.push(p.id);
    }
    const before = session.list();
    failNth('delete', 2);
    const later = new Date(Date.now() + 400 * 86_400_000);
    await expect(session.purgeExpired(later)).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();
    expect(session.list()).toEqual(before);
    expect(await db.count('packages')).toBe(2);
    expect(await db.count('signatures')).toBe(2);
    expect(await session.purgeExpired(later)).toBe(2);
    expect(await db.count('packages')).toBe(0);
  });

  it('close e deliver da mesma encomenda: o domínio recusa o segundo, sem sobrescrever', async () => {
    const { db, session } = await setup();
    const p = await session.receive(input('H1'));
    const [d, c] = await Promise.allSettled([session.deliver([p.id], 'João', PNG), session.close(p.id, 'devolvido', 'recusou')]);
    expect(d.status).toBe('fulfilled');
    expect(c.status).toBe('rejected');
    expect((c as PromiseRejectedResult).reason).toBeInstanceOf(UserError);
    expect((await reopen(db, PIN)).get(p.id)?.status).toBe('entregue');

    const q = await session.receive(input('H2'));
    const [c2, d2] = await Promise.allSettled([session.close(q.id, 'devolvido', 'recusou'), session.deliver([q.id], 'João', PNG)]);
    expect(c2.status).toBe('fulfilled');
    expect(d2.status).toBe('rejected');
    expect(await db.count('signatures')).toBe(1);
    expect((await reopen(db, PIN)).get(q.id)?.status).toBe('devolvido');
  });
});

describe('exportBackup durante changePin', () => {
  async function restoresConsistently(db: Db, blob: Blob) {
    const backup = parseBackup(await blob.text());
    const dest = await freshDb();
    let usedPin = PIN;
    try {
      await restoreBackup(dest, backup, PIN);
    } catch (e) {
      expect(e).toBeInstanceOf(WrongPinError);
      usedPin = NEW_PIN;
      await restoreBackup(dest, backup, NEW_PIN); // falha se algum registro estiver em outra chave
    }
    const s = await expectAllReadable(dest, usedPin);
    expect(s.list().every((p) => p.status === 'entregue')).toBe(true);
    expect(s.list()).toHaveLength(2);
    return db;
  }

  async function seeded() {
    const { db, session } = await setup();
    for (const code of ['I1', 'I2']) {
      const p = await session.receive(input(code));
      await session.deliver([p.id], 'João', PNG);
    }
    return { db, session };
  }

  it('disparado junto com a troca', async () => {
    const { db, session } = await seeded();
    const key = (await openVault(PIN, (await readVaultHeader(db))!)).data; // a troca de PIN não muda M: a chave segue valendo
    const [, blob] = await Promise.all([session.changePin(PIN, NEW_PIN), exportBackup(db, key, await createBackupKey(PIN))]);
    await restoresConsistently(db, blob);
  });

  it('disparado no meio da recifragem (M local novo)', async () => {
    const { db, session } = await seeded();
    const original = IDBObjectStore.prototype.getAll;
    const key = (await openVault(PIN, (await readVaultHeader(db))!)).data;
    const bkKey = await createBackupKey(PIN);
    let pending: Promise<Blob> | undefined;
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore, ...args) {
      vi.restoreAllMocks();
      pending = exportBackup(db, key, bkKey);
      return original.apply(this, args as Parameters<typeof original>);
    });
    await session.renewLocalMaster(PIN);
    await restoresConsistently(db, await pending!);
  });
});

describe('encerramento da sessão', () => {
  const countAll = async (db: Db) =>
    (await db.count('packages')) + (await db.count('signatures')) + (await db.count('meta'));

  it('receive disparado antes de wipe() não deixa registro órfão', async () => {
    const { db, session } = await setup();
    const pending = session.receive(input('W1'));
    const wiped = session.wipe();
    await Promise.all([pending, wiped]);
    expect(await countAll(db)).toBe(0);
  });

  it('tarefa enfileirada depois de dispose() rejeita e não grava', async () => {
    const { db, session } = await setup();
    session.dispose();
    await expect(session.receive(input('X1'))).rejects.toThrow('Sessão encerrada.');
    expect(await db.count('packages')).toBe(0);
  });

  it('recifragem que já entrou na seção crítica termina mesmo com dispose()', async () => {
    const { db, session } = await setup();
    const p = await session.receive(input('Y1'));
    const original = IDBObjectStore.prototype.getAll;
    let late!: Promise<unknown>;
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore, ...args) {
      session.dispose(); // já dentro da seção crítica, lendo os dados para recifrar
      late = session.receive(input('Y2')).catch((e: unknown) => e);
      return original.apply(this, args as Parameters<typeof original>);
    });
    await session.renewLocalMaster(PIN);
    expect(((await late) as Error).message).toBe('Sessão encerrada.');
    const reopened = await expectAllReadable(db, PIN);
    expect(reopened.list().map((x) => x.id)).toEqual([p.id]);
  });

  it('dispose() durante a derivação da chave nova: changePin rejeita e o banco segue com o PIN antigo', async () => {
    const { db, session } = await setup();
    const p = await session.receive(input('Y3'));
    const swap = session.changePin(PIN, NEW_PIN).catch((e: unknown) => e); // PBKDF2 antes de entrar na trava
    session.dispose();
    expect(((await swap) as Error).message).toBe('Sessão encerrada.');
    const reopened = await expectAllReadable(db, PIN);
    expect(reopened.list().map((x) => x.id)).toEqual([p.id]);
  });
});

describe('falhas de gravação não alteram o estado em memória', () => {
  it('setOperator com falha mantém o operador', async () => {
    const { session } = await setup();
    failNth('put', 1, 'meta');
    await expect(session.setOperator('Bia')).rejects.toThrow('falha simulada');
    expect(session.operator).toBe('Ana');
  });

  it('receive com falha nos ajustes não grava a encomenda nem no banco nem no mapa', async () => {
    const { db, session } = await setup();
    failNth('put', 1, 'meta');
    await expect(session.receive({ ...input('Z1'), block: 'B' })).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();
    expect(await db.count('packages')).toBe(0);
    expect(session.list()).toHaveLength(0);
    expect(session.settings.lastBlock).not.toBe('B');
  });

  it('receive grava encomenda e último bloco juntos, com um único aviso', async () => {
    const { db, session } = await setup();
    const listener = vi.fn();
    session.subscribe(listener);
    await session.receive({ ...input('Z2'), block: 'B' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect((await reopen(db, PIN)).settings.lastBlock).toBe('B');
  });

  it('listener que lança não faz receive rejeitar', async () => {
    const { db, session } = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    session.subscribe(() => {
      throw new Error('ouvinte quebrado');
    });
    const rec = await session.receive(input('L1'));
    expect(rec.code).toBe('L1');
    expect(await db.count('packages')).toBe(1);
  });
});
