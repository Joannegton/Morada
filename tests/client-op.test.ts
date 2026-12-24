import { describe, expect, it } from 'vitest';
import { createOpTracker, opKey } from '../src/domain/client-op';

describe('createOpTracker', () => {
  const seq = () => {
    let n = 0;
    return () => `op-${++n}`;
  };

  it('o mesmo conteúdo reaproveita o clientOpId (retry); conteúdo novo sai com id novo', () => {
    const t = createOpTracker(seq());
    const a = t.idFor(opKey('ABC', 'correios', 'A', '302', ''));
    expect(t.idFor(opKey('ABC', 'correios', 'A', '302', ''))).toBe(a);
    expect(t.idFor(opKey('ABC', 'correios', 'A', '303', ''))).not.toBe(a);
  });

  it('done() encerra a operação: a próxima, mesmo igual, é outra', () => {
    const t = createOpTracker(seq());
    const a = t.idFor('k');
    t.done();
    expect(t.idFor('k')).not.toBe(a);
  });

  it('payloadFor guarda os bytes da MESMA operação (retry) e refaz com chave nova (tinta nova)', async () => {
    const t = createOpTracker(seq());
    let made = 0;
    const make = async () => new Uint8Array([++made]);
    const a = await t.payloadFor('k|1', make);
    const id = t.idFor('k|1');
    expect(await t.payloadFor('k|1', make)).toBe(a);
    expect(made).toBe(1);
    const b = await t.payloadFor('k|2', make);
    expect(b).not.toBe(a);
    expect(t.idFor('k|2')).not.toBe(id);
    t.done();
    await t.payloadFor('k|2', make);
    expect(made).toBe(3);
  });

  it('opKey não confunde campos vizinhos nem listas', () => {
    expect(opKey('ab', 'c')).not.toBe(opKey('a', 'bc'));
    expect(opKey(['a', 'b'], 'c')).not.toBe(opKey(['a'], 'b', 'c'));
  });

  it('usa crypto.randomUUID por padrão', () => {
    const t = createOpTracker();
    expect(t.idFor('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
