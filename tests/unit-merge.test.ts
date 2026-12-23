import { describe, expect, it } from 'vitest';
import {
  activeMembers,
  cardAfterRevoking,
  mergeNames,
  mergeRevoked,
  mergeUnitGen,
  parseUnitGen,
  addRevoked,
  capRevoked,
  cardIsCurrent,
  type UnitGenRecord,
} from '../src/domain/unit-merge';
import { UnitRevokedLimitError } from '../src/errors';
import { MIN_MINUTES, packRevoked, padFrame, parseUnitBox, parseUnitCard, unpackRevoked, unpadFrame, type RevokedEntry, type UnitCard } from '../src/domain/unit-wire';

const hex = (i: number) => (i + 1).toString(16).padStart(32, '0');
const BASE = MIN_MINUTES + 1000;

// PRNG determinístico (mulberry32)
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function random(r: () => number): UnitGenRecord {
  const n = Math.floor(r() * 6);
  const revoked: RevokedEntry[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < n; i++) {
    const k = Math.floor(r() * 8);
    if (!seen.has(k)) {
      seen.add(k);
      revoked.push({ pkh: hex(k), on: BASE + Math.floor(r() * 5) });
    }
  }
  const prunedBefore = r() < 0.3 ? BASE + Math.floor(r() * 4) : 0;
  return { gen: 1 + Math.floor(r() * 4), revoked, prunedBefore, names: { on: r() < 0.5, n: Math.floor(r() * 3) } };
}

const norm = (x: UnitGenRecord) => parseUnitGen(x)!;

describe('merge de unit-gen', () => {
  it('é comutativo, associativo, idempotente e monotônico (incluindo names)', () => {
    const r = rng(42);
    for (let i = 0; i < 300; i++) {
      const a = norm(random(r));
      const b = norm(random(r));
      const c = norm(random(r));
      expect(mergeUnitGen(a, b)).toEqual(mergeUnitGen(b, a));
      expect(mergeUnitGen(mergeUnitGen(a, b), c)).toEqual(mergeUnitGen(a, mergeUnitGen(b, c)));
      expect(mergeUnitGen(a, a)).toEqual(a);
      const m = mergeUnitGen(a, b);
      expect(m.gen).toBe(Math.max(a.gen, b.gen));
      for (const e of [...a.revoked, ...b.revoked]) if (e.on >= m.prunedBefore) expect(m.revoked.some((x) => x.pkh === e.pkh)).toBe(true);
      expect(m.prunedBefore).toBe(Math.max(a.prunedBefore, b.prunedBefore));
      expect(m.names.n).toBe(Math.max(a.names.n, b.names.n));
      expect(mergeUnitGen(m, a)).toEqual(m);
    }
  });

  it('pega a maior gen e une revoked', () => {
    const a: UnitGenRecord = { gen: 3, revoked: [{ pkh: hex(1), on: BASE }], prunedBefore: 0, names: { on: true, n: 0 } };
    const b: UnitGenRecord = { gen: 5, revoked: [{ pkh: hex(2), on: BASE }], prunedBefore: 0, names: { on: true, n: 0 } };
    const m = mergeUnitGen(a, b);
    expect(m.gen).toBe(5);
    expect(m.revoked.map((e) => e.pkh)).toEqual([hex(1), hex(2)]);
  });

  it('N2c: maior n vence; no empate vence on:false', () => {
    expect(mergeNames({ on: true, n: 1 }, { on: false, n: 2 })).toEqual({ on: false, n: 2 });
    expect(mergeNames({ on: false, n: 1 }, { on: true, n: 2 })).toEqual({ on: true, n: 2 });
    expect(mergeNames({ on: true, n: 2 }, { on: false, n: 2 })).toEqual({ on: false, n: 2 });
    expect(mergeNames({ on: false, n: 2 }, { on: true, n: 2 })).toEqual({ on: false, n: 2 });
  });

  it('mesmo pkh com datas diferentes mantém a mais recente', () => {
    expect(mergeRevoked([{ pkh: hex(1), on: BASE + 5 }], [{ pkh: hex(1), on: BASE }])).toEqual([{ pkh: hex(1), on: BASE + 5 }]);
  });

  const many = (from: number, n: number, on: (i: number) => number): UnitGenRecord =>
    parseUnitGen({ gen: 1, revoked: Array.from({ length: n }, (_, i) => ({ pkh: hex(from + i), on: on(i) })), prunedBefore: 0, names: { on: true, n: 0 } })!;

  it('união de dois registros cheios (recentes) continua válida e não esquece nada', () => {
    const a = many(0, 400, (i) => BASE + i);
    const b = many(1000, 400, (i) => BASE + 400 + i);
    const m = mergeUnitGen(a, b);
    expect(m.revoked).toHaveLength(800);
    // o corte não passa de maxOn - 2 anos, então nada recente some
    expect(m.prunedBefore).toBeLessThanOrEqual(BASE + 799 - 2 * 365 * 24 * 60);
    expect(parseUnitGen(m)).toEqual(m);
    expect(mergeUnitGen(b, a)).toEqual(m);
    expect(mergeUnitGen(m, a)).toEqual(m);
  });

  it('acima de 800 recentes o merge sobe o corte até 800 (fechado, determinístico)', () => {
    const a = many(0, 400, (i) => BASE + i);
    const b = many(1000, 400, (i) => BASE + 400 + i);
    const c = many(2000, 400, (i) => BASE + 800 + i);
    const m = mergeUnitGen(mergeUnitGen(a, b), c);
    expect(m.revoked).toHaveLength(800);
    expect(m.prunedBefore).toBe(BASE + 400);
    expect(parseUnitGen(m)).toEqual(m);
    expect(mergeUnitGen(a, mergeUnitGen(c, b))).toEqual(m);
  });

  it('concorrente: 399 + 1 em cada aparelho não esquece revogação de 364 dias', () => {
    const now = BASE + 400 * 24 * 60;
    const common = Array.from({ length: 399 }, (_, i) => ({ pkh: hex(i), on: now - 364 * 24 * 60 - (i % 3) }));
    const mk = (extra: RevokedEntry) => parseUnitGen({ gen: 2, revoked: [...common, extra], prunedBefore: 0, names: { on: true, n: 0 } })!;
    const a = mk({ pkh: hex(900), on: now - 10 });
    const b = mk({ pkh: hex(901), on: now - 20 });
    const m = mergeUnitGen(a, b);
    expect(m.revoked).toHaveLength(401);
    expect(m.prunedBefore).toBeLessThanOrEqual(now - 10 - 2 * 365 * 24 * 60);
    expect(parseUnitGen(m)).toEqual(m);
    // o cartão (400) não cobre 401: quem grava recebe o erro de domínio
    expect(() => addRevoked(m, [], now)).toThrow(UnitRevokedLimitError);
  });

  it('entradas > 2 anos mais velhas que o maior on: a ordem do merge não muda o resultado', () => {
    const YEAR3 = 3 * 365 * 24 * 60;
    const mk = (revoked: RevokedEntry[], prunedBefore: number) => parseUnitGen({ gen: 1, revoked, prunedBefore, names: { on: true, n: 0 } })!;
    const a = mk(Array.from({ length: 300 }, (_, i) => ({ pkh: hex(i), on: BASE })), 0);
    const b = mk(Array.from({ length: 150 }, (_, i) => ({ pkh: hex(1000 + i), on: BASE + YEAR3 })), 0);
    const c = mk([], BASE + 10);
    const x = mergeUnitGen(mergeUnitGen(a, b), c);
    const y = mergeUnitGen(a, mergeUnitGen(b, c));
    expect(x).toEqual(y);
    expect(x.revoked).toHaveLength(150);
    expect(x.prunedBefore).toBe(BASE + 10);
    expect(y.prunedBefore).toBe(BASE + 10);
  });

  it('fuzz com empates: só esquece o que tem mais de 2 anos antes do maior on; propriedades mantidas', () => {
    const r = rng(99);
    const Q = 91 * 24 * 60; // trimestre
    const rec = () => {
      const n = 150 + Math.floor(r() * 450);
      const k = Math.floor(r() * 5000);
      const revoked = Array.from({ length: n }, (_, i) => ({ pkh: hex(k + i), on: BASE + Math.floor(r() * 18) * Q }));
      return parseUnitGen({ gen: 1, revoked, prunedBefore: 0, names: { on: true, n: 0 } })!;
    };
    for (let i = 0; i < 40; i++) {
      const a = rec();
      const b = rec();
      const c = rec();
      const ab = mergeUnitGen(a, b);
      expect(ab).toEqual(mergeUnitGen(b, a));
      expect(mergeUnitGen(ab, c)).toEqual(mergeUnitGen(a, mergeUnitGen(b, c)));
      expect(mergeUnitGen(ab, ab)).toEqual(ab);
      for (const m of [ab, mergeUnitGen(ab, c)]) {
        const inputs = m === ab ? [a, b] : [a, b, c];
        expect(m.revoked.length).toBeLessThanOrEqual(800);
        expect(parseUnitGen(m)).toEqual(m);
        const all = new Map<string, number>();
        for (const x of inputs) for (const e of x.revoked) all.set(e.pkh, Math.max(all.get(e.pkh) ?? 0, e.on));
        const maxOn = Math.max(...all.values());
        const recent = [...all].filter(([, on]) => on > maxOn - 2 * 365 * 24 * 60);
        if (recent.length <= 800) {
          const have = new Set(m.revoked.map((e) => e.pkh));
          for (const [pkh] of recent) expect(have.has(pkh)).toBe(true);
        }
      }
    }
  });

  it('merge com muitos itens (todos recentes): comutativo, associativo, idempotente e sempre parseável', () => {
    const r = rng(7);
    const big = () => {
      const k = Math.floor(r() * 1000);
      return many(k, 150 + Math.floor(r() * 250), () => BASE + Math.floor(r() * 300));
    };
    for (let i = 0; i < 30; i++) {
      const a = big();
      const b = big();
      const c = big();
      expect(mergeUnitGen(a, b)).toEqual(mergeUnitGen(b, a));
      expect(mergeUnitGen(mergeUnitGen(a, b), c)).toEqual(mergeUnitGen(a, mergeUnitGen(b, c)));
      expect(mergeUnitGen(a, a)).toEqual(a);
      const m = mergeUnitGen(mergeUnitGen(a, b), c);
      expect(m.revoked.length).toBeLessThanOrEqual(800);
      expect(parseUnitGen(m)).toEqual(m);
    }
  });

  it('PoC: podado num aparelho e merge no outro converge', () => {
    const now = BASE + 3 * 365 * 24 * 60;
    const old = Array.from({ length: 401 }, (_, i) => ({ pkh: hex(i), on: BASE + i }));
    const full = { gen: 2, revoked: old.slice(0, 400), prunedBefore: 0, names: { on: true, n: 0 } };
    const deviceA = addRevoked(full, [old[400]!, { pkh: hex(900), on: now }], now);
    expect(deviceA.revoked).toHaveLength(400);
    expect(deviceA.prunedBefore).toBeGreaterThan(0);
    const deviceB = full; // não podado
    const mAB = mergeUnitGen(deviceA, deviceB);
    const mBA = mergeUnitGen(deviceB, deviceA);
    expect(mAB).toEqual(mBA);
    expect(mAB).toEqual(deviceA);
    expect(parseUnitGen(mAB)).toEqual(mAB);
    // cartão podado com os mesmos 400 cobre o unit-gen mesclado
    expect(cardIsCurrent({ gen: 3, revoked: deviceA.revoked }, mAB)).toBe(true);
    // e o unit-gen não podado do outro aparelho, depois do merge, também
    expect(cardIsCurrent({ gen: 3, revoked: deviceA.revoked }, mergeUnitGen(deviceB, deviceA))).toBe(true);
  });

  it('400 revogações em menos de 2 anos: erro de domínio, nada é esquecido', () => {
    const now = BASE + 1000;
    const rec = many(0, 400, (i) => now - 100 - i);
    expect(() => addRevoked(rec, [{ pkh: hex(999), on: now }], now)).toThrow(UnitRevokedLimitError);
    expect(() => addRevoked(rec, [{ pkh: hex(999), on: now }], now)).toThrow(/Limite de celulares removidos/);
    expect(capRevoked(rec.revoked, 0).revoked).toHaveLength(400);
    // mesmo pkh de novo não conta
    expect(addRevoked(rec, [{ pkh: hex(0), on: now }], now).revoked).toHaveLength(400);
  });

  it('com entradas antigas (> 2 anos), a poda abre espaço', () => {
    const now = BASE + 3 * 365 * 24 * 60;
    const rec = many(0, 400, (i) => BASE + i);
    const next = addRevoked(rec, [{ pkh: hex(999), on: now }], now);
    expect(next.revoked).toHaveLength(400);
    expect(next.revoked.some((e) => e.pkh === hex(999))).toBe(true);
    expect(next.prunedBefore).toBe(BASE + 1);
  });

  it('cardAfterRevoking com 400 recentes lança o erro de domínio', () => {
    const now = BASE + 1000;
    const revoked = Array.from({ length: 400 }, (_, i) => ({ pkh: hex(100 + i), on: now - 10 - i }));
    const c: UnitCard = {
      v: 1, label: 'A|101', tag: hex(0), gen: 1, ku: 'A'.repeat(43), names: true, revoked,
      members: [{ id: '99999999-aaaa-4bbb-8ccc-dddddddddd01', pkh: hex(1), since: BASE, by: '99999999-aaaa-4bbb-8ccc-dddddddddd09' }],
    };
    expect(() => cardAfterRevoking(c, [c.members[0]!.id], now, 'E'.repeat(43))).toThrow(UnitRevokedLimitError);
  });

  it('unpackRevoked: 400 ok, 401 e comprimento torto recusados; on > u32 recusado', () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => ({ pkh: hex(i), on: BASE + i }));
    expect(unpackRevoked(packRevoked(list(400)))).toEqual(list(400));
    expect(unpackRevoked(packRevoked(list(401)))).toBeNull();
    expect(unpackRevoked(packRevoked(list(2)).slice(0, -2))).toBeNull();
    expect(unpackRevoked('AAAA')).toBeNull();
    expect(unpackRevoked(5)).toBeNull();
    expect(parseUnitGen({ gen: 1, revoked: [{ pkh: hex(1), on: 2 ** 32 + 30_000_000 }], prunedBefore: 0, names: { on: true, n: 0 } })).toBeNull();
  });

  it('na geração, `on` aceita no máximo agora + 1 dia', () => {
    const c = { v: 1, label: 'A|101', tag: hex(0), gen: 1, ku: 'A'.repeat(43), names: true, members: [], revoked: [{ pkh: hex(1), on: BASE + 5000 }] };
    expect(parseUnitCard(c)).not.toBeNull();
    expect(parseUnitCard(c, BASE)).toBeNull();
    expect(parseUnitCard(c, BASE + 5000)).not.toBeNull();
  });

  it('parse estrito do unit-gen', () => {
    const ok = { gen: 1, revoked: [], prunedBefore: 0, names: { on: true, n: 0 } };
    expect(parseUnitGen(ok)).not.toBeNull();
    expect(parseUnitGen({ ...ok, x: 1 })).toBeNull();
    expect(parseUnitGen({ ...ok, gen: 0 })).toBeNull();
    expect(parseUnitGen({ ...ok, prunedBefore: -1 })).toBeNull();
    expect(parseUnitGen({ ...ok, revoked: [{ pkh: hex(1), on: BASE + 5000 }] }, BASE)).toBeNull();
    expect(parseUnitGen({ ...ok, revoked: [{ pkh: hex(1), on: BASE + 5000 }] }, BASE + 5000)).not.toBeNull();
    expect(parseUnitCard({ v: 1, label: 'A|101', tag: hex(0), gen: 0, ku: 'A'.repeat(43), names: true, members: [], revoked: [] })).toBeNull();
    expect(parseUnitBox({ v: 1, label: 'A|101', gen: 0, asOf: BASE, retentionDays: 60, names: true, items: [], gone: [] }, BASE)).toBeNull();
    expect(parseUnitGen({ ...ok, names: { on: 'sim', n: 0 } })).toBeNull();
    expect(parseUnitGen({ ...ok, revoked: [{ pkh: 'xx', on: BASE }] })).toBeNull();
    expect(parseUnitGen({ ...ok, revoked: [{ pkh: hex(1), on: BASE }, { pkh: hex(1), on: BASE }] })).toBeNull();
  });
});

describe('cartão: revogação', () => {
  const card: UnitCard = {
    v: 1,
    label: 'A|101',
    tag: hex(0),
    gen: 1,
    ku: 'A'.repeat(43),
    names: true,
    members: [
      { id: '99999999-aaaa-4bbb-8ccc-dddddddddd01', pkh: hex(1), since: BASE, by: '99999999-aaaa-4bbb-8ccc-dddddddddd09' },
      { id: '99999999-aaaa-4bbb-8ccc-dddddddddd02', pkh: hex(2), since: BASE, by: '99999999-aaaa-4bbb-8ccc-dddddddddd09' },
    ],
    revoked: [],
  };

  it('só cresce e tira dos membros ativos', () => {
    const next = cardAfterRevoking(card, [card.members[0]!.id], BASE + 10, 'E'.repeat(43));
    expect(next.gen).toBe(2);
    expect(next.revoked).toEqual([{ pkh: hex(1), on: BASE + 10 }]);
    expect(activeMembers(next).map((m) => m.pkh)).toEqual([hex(2)]);
    expect(parseUnitCard(next)).not.toBeNull();
    const next2 = cardAfterRevoking(next, [card.members[1]!.id], BASE + 20, 'I'.repeat(43));
    expect(next2.revoked.map((e) => e.pkh)).toEqual([hex(1), hex(2)]);
  });

  it('membro em members e em revoked não é ativo', () => {
    const c = { ...card, revoked: [{ pkh: hex(1), on: BASE }] };
    expect(activeMembers(c).map((m) => m.pkh)).toEqual([hex(2)]);
  });
});

describe('parse estrito', () => {
  const now = BASE + 100;
  const p = 'AAAAAAAAAAAAAAAAAAAAAA';
  const item = { p, st: 'aguardando', rcv: BASE, car: 'correios' };
  const box = { v: 1, label: 'A|101', gen: 1, asOf: BASE, retentionDays: 60, names: true, items: [item], gone: [] };

  it('caixa válida e variações inválidas', () => {
    expect(parseUnitBox(box, now)).not.toBeNull();
    expect(parseUnitBox({ ...box, extra: 1 }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, pickedUpBy: 'x' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, st: 'perdido' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, car: 'dhl' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, rcv: now + 24 * 60 + 1 }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, rcv: '2026-01-01T00:00:00.000Z' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, rcv: 5 }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, end: 'ABCDE' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, nome: 'Ana S.', nomePendente: true }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, nome: 'A'.repeat(17) }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [{ ...item, nome: 'Ana\u202e S.' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, names: false, items: [{ ...item, nome: 'Ana S.' }] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, names: 'sim' }, now)).toBeNull();
    expect(parseUnitBox({ ...box, asOf: now + 24 * 60 + 1 }, now)).toBeNull();
    expect(parseUnitBox({ ...box, items: [item, item] }, now)).toBeNull();
    expect(parseUnitBox({ ...box, gone: [{ p, at: BASE }] }, now)).not.toBeNull();
    expect(parseUnitBox({ ...box, gone: [{ p, at: BASE, x: 1 }] }, now)).toBeNull();
  });

  it('enchimento: só zeros depois dos dados', () => {
    const f = padFrame(new Uint8Array([1, 2, 3]), 16)!;
    expect(unpadFrame(f)).toEqual(new Uint8Array([1, 2, 3]));
    f[10] = 1;
    expect(unpadFrame(f)).toBeNull();
    expect(padFrame(new Uint8Array(13), 16)).toBeNull();
  });
});
