import { describe, expect, it } from 'vitest';
import { changeUnit, createPackage, markClosed, markDelivered } from '../src/domain/packages';
import {
  applyBoxNames,
  cacheLimitDays,
  formatUnitSituation,
  MAX_BOX_BYTES,
  MAX_ITEMS,
  projectUnit,
  shortName,
  type ProjectedItem,
} from '../src/domain/unit-projection';
import type { PackageRecord } from '../src/domain/types';

const now = new Date('2026-12-22T12:07:00Z');
const min = (n: number) => new Date(now.getTime() - n * 60_000);
const day = (n: number) => min(n * 1440);
const pid = (id: string) => `p-${id}`;
const M = (d: Date) => Math.floor(d.getTime() / 60_000);
const U = { block: 'A', unit: '101' };

function mk(id: string, at: Date, name = 'Ana Souza Lima', unit = '101', code = 'SEGREDO-ABCD1234') {
  return createPackage({ code, carrier: 'correios', block: 'A', unit, recipientName: name }, 'Porteiro Zé', at, id);
}
const proj = (pk: PackageRecord[], names = true, retention = 180) =>
  projectUnit(pk, U, now, retention, { names, pid });

describe('shortName', () => {
  it('abrevia', () => {
    expect(shortName('Ana Souza Lima')).toBe('Ana L.');
    expect(shortName('ana')).toBe('Ana');
    expect(shortName('')).toBe('');
    expect(shortName('   ')).toBe('');
  });
  it('símbolos e emoji saem de dentro do termo; as letras ficam', () => {
    expect(shortName('Ana😀 Souza')).toBe('Ana S.');
    expect(shortName('😀 Ana')).toBe('Ana');
    expect(shortName('Ana *** Souza')).toBe('Ana S.');
    expect(shortName('😀😀 ###')).toBe('');
    expect(shortName("D'Ávila Costa")).toBe("D'ávila C.");
    expect(shortName('José da Silva')).toBe('José S.');
  });
  it('só letras e uma inicial, nunca mais de 16 caracteres', () => {
    for (const n of ['Ana Souza Lima', 'Maximiliano-Bartolomeu Silva', 'x', 'Zé', 'Æ Ø', 'JOÃO PEDRO']) {
      const r = shortName(n);
      expect(Array.from(r).length).toBeLessThanOrEqual(16);
      expect(r).toMatch(/^[\p{L}\p{M}'-]*( \p{L}\.)?$/u);
    }
  });
  it('descarta números, @ e CPF', () => {
    expect(shortName('123.456.789-00')).toBe('');
    expect(shortName('ana@x.com')).toBe('');
    expect(shortName('Ana 12345 Souza')).toBe('Ana S.');
    expect(shortName('cpf 12345678900 Maria')).toBe('Cpf M.');
  });
  it('remove controle e formatação Unicode e respeita o teto', () => {
    expect(shortName('A\u200bna\u0007 Souza')).toBe('Ana S.');
    expect(shortName('Maximiliano-Bartolomeu Silva')).toBe('Maximiliano S.');
    expect(shortName('Maximiliano-Bartolomeu Silva').length).toBeLessThanOrEqual(16);
    expect(Array.from(shortName('Ççççççççççççççççç Zzz')).length).toBeLessThanOrEqual(16);
  });
});

describe('projectUnit', () => {
  it('nome só depois da janela de 15 min, antes vai nomePendente', () => {
    const novo = proj([mk('1', min(2))]).items[0]!;
    expect(novo.nome).toBeUndefined();
    expect(novo.nomePendente).toBe(true);
    // Chegou 12:03 (janela 12:00 ainda não passou 15 min); chegou 11:50 -> janela 12:00 vale.
    const velho = proj([mk('2', min(23))]).items[0]!;
    expect(velho.nome).toBe('Ana L.');
    expect(velho.nomePendente).toBeUndefined();
  });
  it('na baixa o nome entra mesmo dentro da janela', () => {
    const p = markDelivered(mk('1', min(5)), 'Beto Dias', 'sig', 'Porteiro Zé', min(1));
    expect(proj([p]).items[0]!.nome).toBe('Ana L.');
  });
  it('cancelado sai sem nome e sem marcador', () => {
    const p = markClosed(mk('1', day(1)), 'cancelado', 'lançado por engano', 'Porteiro Zé', min(1));
    const it = proj([p]).items[0]!;
    expect(it.st).toBe('cancelado');
    expect(it.nome).toBeUndefined();
    expect(it.nomePendente).toBeUndefined();
  });
  it('names:false não leva nome nem marcador', () => {
    const it = proj([mk('1', day(1))], false).items[0]!;
    expect(it.nome).toBeUndefined();
    expect(it.nomePendente).toBeUndefined();
  });
  it('nome e nomePendente nunca juntos', () => {
    const items = proj([mk('1', min(2)), mk('2', day(1)), mk('3', min(30), '')]).items;
    for (const i of items) expect(i.nome !== undefined && i.nomePendente !== undefined).toBe(false);
    expect(items.find((i: ProjectedItem) => i.p === 'p-3')!.nomePendente).toBeUndefined();
  });
  it('apto corrigido: o antigo só recebe { p, at }, o novo vem completo', () => {
    const moved = changeUnit(mk('1', day(1), 'Ana Souza', '101'), 'A', '202', 'Porteiro Zé', min(3));
    const a = proj([moved]);
    expect(a.items).toEqual([]);
    expect(a.gone).toEqual([{ p: 'p-1', at: M(min(3)) }]);
    const b = projectUnit([moved], { block: 'A', unit: '202' }, now, 180, { names: true, pid });
    expect(b.items).toHaveLength(1);
    expect(b.items[0]!.nome).toBe('Ana S.');
    expect(b.gone).toEqual([]);
  });
  it('só o apto pedido, baixadas só até 60 dias e fim do código com 4 caracteres', () => {
    const old = markDelivered(mk('1', day(100)), 'X Y', 's', 'P', day(70));
    const recent = markDelivered(mk('2', day(10)), 'X Y', 's', 'P', day(5));
    const other = mk('3', day(1), 'Outra Pessoa', '999');
    const r = proj([old, recent, other, mk('4', day(1))]);
    expect(r.items.map((i) => i.p).sort()).toEqual(['p-2', 'p-4']);
    expect(r.items.every((i) => i.end === '1234')).toBe(true);
    expect(r.overflow).toBe(false);
    expect(r.asOf).toBe(M(now));
    expect(Number.isInteger(r.items[0]!.rcv)).toBe(true);
  });
  it('final do código: min(4, n/2) caracteres e nada com 4 ou menos', () => {
    const esperado = ['', '', '', '', 'F', 'EF', 'EFG', 'EFGH'].map((e, i) => ({ n: i + 1, e }));
    // n = 1..8 sobre "ABCDEFGH"
    for (const { n, e } of esperado) {
      const code = 'ABCDEFGH'.slice(0, n);
      const it = proj([mk('1', day(1), 'Ana', '101', code)]).items[0]!;
      const want = n <= 4 ? undefined : 'ABCDEFGH'.slice(0, n).slice(-Math.min(4, Math.floor(n / 2)));
      expect(it.end).toBe(want);
      if (it.end) expect(code.length).toBeGreaterThan(it.end.length);
      void e;
    }
    expect(proj([mk('1', day(1), 'Ana', '101', 'ABCDEFGH')]).items[0]!.end).toBe('EFGH');
    expect(proj([mk('1', day(1), 'Ana', '101', 'ABCDE')]).items[0]!.end).toBe('DE');
  });
  it('data inválida não derruba: chegada ruim pula o item, baixa ruim fica sem cls', () => {
    const ruim = { ...mk('1', day(1)), receivedAt: 'lixo' };
    const d = markDelivered(mk('2', day(1)), 'X Y', 's', 'P', min(1));
    const semBaixa = { ...d, deliveredAt: 'lixo' };
    const r = proj([ruim, semBaixa]);
    expect(r.items.map((i) => i.p)).toEqual(['p-2']);
    expect(r.items[0]!.cls).toBeUndefined();
  });
  it('gone duplicado fica uma vez, com o at mais recente', () => {
    const a = changeUnit(mk('1', day(2), 'Ana', '101'), 'A', '202', 'P', min(30));
    const volta = changeUnit(a, 'A', '101', 'P', min(20));
    const de = changeUnit(volta, 'A', '303', 'P', min(5));
    const r = proj([de]);
    expect(r.gone).toEqual([{ p: 'p-1', at: M(min(5)) }]);
  });
  it('overflow quando só pendentes e gone já passam de 16 KiB', () => {
    const pend = Array.from({ length: 119 }, (_, i) => mk(`q${i}`, day(1), 'Maximiliano Bartolomeu', '101', 'ABCDEFGHIJKLMNOP'));
    const gones = Array.from({ length: 400 }, (_, i) => changeUnit(mk(`g${i}-${'x'.repeat(30)}`, day(1)), 'A', '202', 'P', min(3)));
    const r = proj([...pend, ...gones].map((p, i) => (i < 119 ? p : { ...p, block: 'A', unit: '202' })));
    expect(r.overflow).toBe(true);
    expect(r.items.filter((i) => i.st === 'aguardando')).toHaveLength(119);
  });
  it('teto de retenção de 90 dias', () => {
    expect(cacheLimitDays(180)).toBe(90);
    expect(cacheLimitDays(30)).toBe(30);
    expect(proj([], true, 365).retentionDays).toBe(90);
  });
  it('corta por itens e por tamanho, nunca as pendentes', () => {
    const pend = Array.from({ length: 10 }, (_, i) => mk(`pend${i}`, day(1)));
    const closed = Array.from({ length: 200 }, (_, i) =>
      markDelivered(mk(`c${i}`, day(30)), 'X Y', 's', 'P', min(i + 1)),
    );
    const r = proj([...pend, ...closed]);
    expect(r.items.length).toBeLessThanOrEqual(MAX_ITEMS);
    expect(r.items.length).toBe(MAX_ITEMS);
    expect(r.items.filter((i) => i.st === 'aguardando')).toHaveLength(10);
    expect(new TextEncoder().encode(JSON.stringify(r)).length).toBeLessThanOrEqual(MAX_BOX_BYTES);
    // Muitas pendentes com código e nome longos: pendentes permanecem mesmo que passe do limite? Só as baixadas saem.
    const many = Array.from({ length: 119 }, (_, i) => mk(`q${i}`, day(1), 'Maximiliano Bartolomeu'));
    const r2 = proj([...many, ...closed.slice(0, 50)]);
    expect(r2.items.filter((i) => i.st === 'aguardando')).toHaveLength(119);
    expect(r2.items.length).toBeLessThanOrEqual(MAX_ITEMS);
  });
  it('nunca leva dado proibido', () => {
    const p = markDelivered(mk('1', day(1), 'Ana Souza Lima'), 'Retirador Secreto', 'assinatura-id', 'Porteiro Zé', min(1));
    const p2 = markClosed(mk('2', day(1), 'Nome Cancelado'), 'devolvido', 'motivo-confidencial', 'Porteiro Zé', min(1));
    const moved = changeUnit(mk('3', day(1)), 'A', '202', 'Porteiro Zé', min(3));
    const json = JSON.stringify(proj([p, p2, moved, mk('4', day(1))]));
    for (const proibido of [
      'pickedUpBy', 'closedReason', 'signature', 'Retirador', 'Secreto', 'assinatura-id', 'motivo-confidencial',
      'Porteiro', 'Zé', 'SEGREDO-ABCD1234', 'SEGREDO', 'Souza', 'Lima', 'Cancelado', '"by"', 'events', 'phone', 'telefone',
    ]) {
      expect(json).not.toContain(proibido);
    }
    const campos = new Set(proj([p, p2, mk('4', day(1))]).items.flatMap((i) => Object.keys(i)));
    expect([...campos].every((c) => ['p', 'st', 'rcv', 'cls', 'car', 'end', 'nome'].includes(c))).toBe(true);
  });
});

describe('geração aleatória (seed fixa)', () => {
  // Mulberry32: sem dependência nova.
  function rng(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const word = (r: () => number, len: number, alpha: string) =>
    Array.from({ length: len }, () => alpha[Math.floor(r() * alpha.length)]).join('');
  it('nomes, códigos, motivos e porteiros nunca aparecem no JSON nem no texto', () => {
    const r = rng(20261222);
    for (let round = 0; round < 40; round++) {
      const pk: PackageRecord[] = [];
      const secrets: string[] = [];
      for (let i = 0; i < 12; i++) {
        const sobrenome = `Zq${word(r, 9, 'xkwvjq')}`;
        const nome = `Nm${word(r, 5, 'bcdfg')} ${sobrenome}`;
        const code = `KD${word(r, 12 + Math.floor(r() * 6), 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789')}`;
        const porteiro = `Pt${word(r, 8, 'hlmnr')}`;
        const retirou = `Rt${word(r, 8, 'ptsz')} Sec${word(r, 6, 'ptsz')}`;
        const motivo = `Mt${word(r, 14, 'aeiou')}`;
        secrets.push(sobrenome, porteiro, retirou, motivo, code.slice(0, 6));
        const base = createPackage({ code, carrier: 'outra', block: 'A', unit: '101', recipientName: nome }, porteiro, day(1 + Math.floor(r() * 30)), `id${round}-${i}-${word(r, 6, 'abcdef')}`);
        const k = Math.floor(r() * 4);
        if (k === 1) pk.push(markDelivered(base, retirou, `sig-${motivo}`, porteiro, min(1)));
        else if (k === 2) pk.push(markClosed(base, 'devolvido', motivo, porteiro, min(1)));
        else if (k === 3) pk.push(markClosed(base, 'cancelado', motivo, porteiro, min(1)));
        else pk.push(base);
      }
      const json = JSON.stringify(proj(pk)) + formatUnitSituation(proj(pk), U, now);
      for (const x of secrets) expect(json).not.toContain(x);
      const semId = JSON.stringify(projectUnit(pk, U, now, 180, { names: true, pid: () => 'x' }));
      for (const x of pk.map((p) => p.id)) expect(semId).not.toContain(x);
    }
  });
  it('devolvido leva nome abreviado, mas não o motivo', () => {
    const p = markClosed(mk('1', day(1), 'Ana Souza Lima'), 'devolvido', 'motivo-secreto', 'Porteiro Zé', min(1));
    const it = proj([p]).items[0]!;
    expect(it.st).toBe('devolvido');
    expect(it.nome).toBe('Ana L.');
    expect(JSON.stringify(it)).not.toContain('motivo-secreto');
  });
});

describe('applyBoxNames', () => {
  const t0 = 29_000_000;
  const cache = { asOf: t0, names: new Map([['a', 'Ana S.'], ['b', 'Beto D.']]) };
  it('caixa mais nova sem nome apaga', () => {
    const r = applyBoxNames(cache, { asOf: t0 + 15, names: true, items: [{ p: 'a' }, { p: 'b', nome: 'Beto D.' }] });
    expect([...r.names]).toEqual([['b', 'Beto D.']]);
    expect(r.asOf).toBe(t0 + 15);
  });
  it('caixa mais antiga é ignorada', () => {
    expect(applyBoxNames(cache, { asOf: t0 - 15, names: true, items: [{ p: 'a' }] })).toBe(cache);
  });
  it('asOf igual é aplicado (maior ou igual) e é idempotente', () => {
    const box = { asOf: t0, names: true, items: [{ p: 'a', nome: 'Ana T.' }] };
    const r = applyBoxNames(cache, box);
    expect([...r.names]).toEqual([['a', 'Ana T.']]);
    expect(applyBoxNames(r, box)).toEqual(r);
  });
  it('asOf que não é inteiro finito devolve o cache', () => {
    for (const bad of [NaN, Infinity, 1.5, -Infinity]) {
      expect(applyBoxNames(cache, { asOf: bad, names: true, items: [] })).toBe(cache);
    }
    expect(applyBoxNames(cache, { asOf: '2026' as unknown as number, names: true, items: [] })).toBe(cache);
  });
  it('names:false apaga todos', () => {
    expect(applyBoxNames(cache, { asOf: t0 + 15, names: false, items: [{ p: 'a', nome: 'X' }] }).names.size).toBe(0);
  });
  it('gone e itens que saíram da caixa perdem o nome', () => {
    const r = applyBoxNames(cache, { asOf: t0 + 1, names: true, items: [{ p: 'b', nome: 'Beto D.' }], gone: [{ p: 'a' }] });
    expect([...r.names.keys()]).toEqual(['b']);
    const r2 = applyBoxNames(cache, { asOf: t0 + 1, names: true, items: [] });
    expect(r2.names.size).toBe(0);
  });
  it('chaves como __proto__ são só chaves', () => {
    const r = applyBoxNames(cache, { asOf: t0 + 1, names: true, items: [{ p: '__proto__', nome: 'Ana S.' }] });
    expect(r.names.get('__proto__')).toBe('Ana S.');
    expect(({} as Record<string, unknown>).nome).toBeUndefined();
  });
});

describe('formatUnitSituation', () => {
  it('não leva nome, código nem quem retirou', () => {
    const p = markDelivered(mk('1', day(3)), 'Retirador Secreto', 's', 'Porteiro Zé', day(1));
    const text = formatUnitSituation(proj([p, mk('2', day(2)), mk('3', day(1))]), U, now);
    expect(text).toContain('Bl. A · Apto 101');
    expect(text).toContain('2 encomendas');
    expect(text).toMatch(/Retiradas: 1 nos últimos 7 dias \(a última em \d\d\/\d\d\)\./);
    for (const x of ['Ana', 'Souza', 'Lima', 'SEGREDO', 'ABCD', '1234', 'Retirador', 'Porteiro']) expect(text).not.toContain(x);
  });
  it('sem nada aguardando', () => {
    expect(formatUnitSituation(proj([]), U, now)).toContain('Nada aguardando retirada');
  });
});
