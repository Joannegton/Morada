import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openVault } from '../src/crypto/vault';
import { openDatabase, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { initializeVault, Session } from '../src/db/session';
import { LIMITS } from '../src/domain/packages';
import { UserError } from '../src/errors';

let n = 0;
const PIN = '482915';
const input = (code: string, unit: string) => ({ code, carrier: 'mercado_livre' as const, block: '', unit, recipientName: 'Maria' });
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);

const reopen = async (db: Db) => Session.open(db, await openVault(PIN, (await readVaultHeader(db))!));

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const db = await openDatabase(`close-many-${++n}`);
  const session = await Session.open(db, await initializeVault(db, PIN));
  await session.setOperator('Ana');
  const a = await session.receive(input('AAA1', '101'));
  const b = await session.receive(input('BBB2', '102'));
  const c = await session.receive(input('CCC3', '103'));
  return { db, session, ids: [a.id, b.id, c.id] };
}

describe('Session.closeMany', () => {
  it('devolve todas numa vez, com evento de porteiro, data e motivo', async () => {
    const { session, ids } = await setup();
    await session.closeMany(ids, 'devolvido', 'Parada há semanas');
    for (const id of ids) {
      const p = session.list().find((x) => x.id === id)!;
      expect(p.status).toBe('devolvido');
      const ev = p.events.at(-1)!;
      expect(ev).toMatchObject({ action: 'devolvido', by: 'Ana', detail: 'Parada há semanas' });
      expect(Number.isNaN(Date.parse(ev.at))).toBe(false);
    }
  });

  it('falha no meio da gravação: nenhuma fica devolvida', async () => {
    const { db, session, ids } = await setup();
    const original = IDBObjectStore.prototype.put;
    let calls = 0;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'packages' && ++calls === 2) throw new Error('falha simulada');
      return original.apply(this, args as Parameters<typeof original>);
    });
    await expect(session.closeMany(ids, 'devolvido', 'x')).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();
    expect(session.list().every((p) => p.status === 'aguardando')).toBe(true);
    const reopened = await reopen(db);
    expect(reopened.list().every((p) => p.status === 'aguardando')).toBe(true);
  });

  it('pacote entregue por outra aba: recusa o lote inteiro com mensagem clara', async () => {
    const { db, session, ids } = await setup();
    const other = await reopen(db);
    await other.setOperator('Beto');
    await other.deliver([ids[1]!], 'João', PNG);
    await expect(session.closeMany(ids, 'devolvido', 'x')).rejects.toThrow(/BBB2.*já foi baixada/);
    expect(session.list().filter((p) => p.status === 'devolvido')).toHaveLength(0);
    expect((await other.refresh(), other.list().filter((p) => p.status === 'aguardando'))).toHaveLength(2);
  });

  it('valida motivo e seleção', async () => {
    const { session, ids } = await setup();
    await expect(session.closeMany([], 'devolvido', 'x')).rejects.toBeInstanceOf(UserError);
    await expect(session.closeMany(ids, 'devolvido', '   ')).rejects.toThrow('Informe o motivo.');
    await expect(session.closeMany(ids, 'devolvido', 'a'.repeat(LIMITS.batchReason + 1))).rejects.toThrow(/até 80/);
    await session.closeMany(ids, 'devolvido', 'a'.repeat(LIMITS.batchReason));
  });

  it('chamadas simultâneas (clique duplo): a segunda é recusada e só um evento é gravado', async () => {
    const { session, ids } = await setup();
    const results = await Promise.allSettled([session.closeMany(ids, 'devolvido', 'x'), session.closeMany(ids, 'devolvido', 'x')]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    for (const p of session.list()) expect(p.events.filter((e) => e.action === 'devolvido')).toHaveLength(1);
  });
});
