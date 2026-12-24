import { describe, expect, it } from 'vitest';
import { parseSettings } from '../shared/domain/settings.ts';
import { isOutsideList, isUnitInList, MAX_UNIT_LIST_TEXT, MAX_UNITS, parseUnitList } from '../shared/domain/unit-list.ts';
import { UserError } from '../shared/errors.ts';

describe('parseUnitList', () => {
  it('aceita bloco com hífen, espaço, barra e sem bloco', () => {
    const r = parseUnitList('A-101\nb 202\nC/303\n0404\na . 5');
    expect(r.keys).toEqual(['A|101', 'B|202', 'C|303', '|404', 'A|5']);
    expect(r.ignoredCount).toBe(0);
  });

  it('pula linhas vazias e CRLF; deduplica após normalizar', () => {
    const r = parseUnitList('\r\n101\r\n\r\n  0101 \n101\nA-101\na 101\n');
    expect(r.keys).toEqual(['|101', 'A|101']);
    expect(r.ignored).toEqual([]);
  });

  it('bloco vazio é diferente de bloco preenchido', () => {
    const r = parseUnitList('101\nA-101');
    expect(isUnitInList(r.keys, '', '101')).toBe(true);
    expect(isUnitInList(r.keys, 'A', '101')).toBe(true);
    expect(isUnitInList(r.keys, 'B', '101')).toBe(false);
    expect(isUnitInList(parseUnitList('A-101').keys, '', '101')).toBe(false);
  });

  it('informa linhas inválidas com número e prévia limpa', () => {
    const r = parseUnitList('101\n###\nJoão Silva 12\nA-1-2\n102\n12345678901\n');
    expect(r.keys).toEqual(['|101', '|102']);
    expect(r.ignored.map((i) => i.line)).toEqual([2, 3, 4, 6]);
    expect(r.ignoredCount).toBe(4);
  });

  it('caracteres bidi e de controle invalidam a linha e não vão para a prévia', () => {
    const r = parseUnitList('1\u202e01\nA\u200f-5\n\u0007\n7\u0000');
    expect(r.keys).toEqual([]);
    expect(r.ignoredCount).toBe(4);
    for (const i of r.ignored) expect(i.text).not.toMatch(/[\u202e\u200f\u0000\u0007]/);
  });

  it('limita as linhas ignoradas mostradas, mas conta todas', () => {
    const r = parseUnitList(Array.from({ length: 100 }, () => '!!').join('\n'));
    expect(r.ignored).toHaveLength(30);
    expect(r.ignoredCount).toBe(100);
  });

  it('aceita exatamente 2.000 e recusa 2.001', () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).join('\n');
    expect(parseUnitList(mk(MAX_UNITS)).keys).toHaveLength(MAX_UNITS);
    expect(() => parseUnitList(mk(MAX_UNITS + 1))).toThrow(UserError);
  });

  it('recusa texto grande antes de processar', () => {
    expect(() => parseUnitList('1\n'.repeat(MAX_UNIT_LIST_TEXT))).toThrow(UserError);
  });
});

describe('Settings.unitList', () => {
  it('backup antigo sem o campo continua válido nos dois modos', () => {
    for (const mode of ['strict', 'lenient'] as const) {
      expect(parseSettings({ retentionDays: 30 }, mode)).not.toHaveProperty('unitList');
    }
  });

  it('normaliza e deduplica, nunca devolve o texto original', () => {
    const s = parseSettings({ unitList: ['a-1|0101', 'A1|101', '|7'] }, 'strict');
    expect(s.unitList).toEqual(['A1|101', '|7']);
  });

  it('lista vazia fica de fora', () => {
    expect(parseSettings({ unitList: [] }, 'strict')).not.toHaveProperty('unitList');
  });

  it.each([
    ['não é lista', 'A|1'],
    ['item não texto', [5]],
    ['sem separador', ['101']],
    ['apto vazio', ['A|']],
    ['texto gigante', ['A|' + '1'.repeat(5000)]],
    ['lista gigante', Array.from({ length: 2001 }, (_, i) => `|${i + 1}`)],
  ])('estrito lança UserError: %s', (_n, unitList) => {
    expect(() => parseSettings({ unitList }, 'strict')).toThrow(UserError);
  });

  it('leniente descarta o campo malicioso e mantém o resto', () => {
    const s = parseSettings({ retentionDays: 90, unitList: Array(10 ** 5).fill('|1') }, 'lenient');
    expect(s).not.toHaveProperty('unitList');
    expect(s.retentionDays).toBe(90);
  });
});

describe('isUnitInList', () => {
  it('compara normalizado: zeros à esquerda e bloco minúsculo', () => {
    const list = ['A|302', '|10'];
    expect(isUnitInList(list, 'A', '0302')).toBe(true);
    expect(isUnitInList(list, 'a', '302')).toBe(true);
    expect(isUnitInList(list, 'A', '3020')).toBe(false);
    expect(isUnitInList(list, '', '010')).toBe(true);
    expect(isUnitInList(list, 'a', '10')).toBe(false);
  });
});

describe('isOutsideList', () => {
  const list = parseUnitList('A-101\n202').keys;
  it('sem lista (nula ou vazia) nunca está fora', () => {
    expect(isOutsideList(null, 'A', '999')).toBe(false);
    expect(isOutsideList(undefined, 'A', '999')).toBe(false);
    expect(isOutsideList([], 'A', '999')).toBe(false);
  });
  it('com bloco e sem bloco', () => {
    expect(isOutsideList(list, 'A', '101')).toBe(false);
    expect(isOutsideList(list, '', '202')).toBe(false);
    expect(isOutsideList(list, 'B', '101')).toBe(true);
    expect(isOutsideList(list, '', '101')).toBe(true);
    expect(isOutsideList(list, 'A', '202')).toBe(true);
  });
  it('zeros à esquerda e minúsculas', () => {
    expect(isOutsideList(list, 'a', '0101')).toBe(false);
    expect(isOutsideList(list, '', '00202')).toBe(false);
    expect(isOutsideList(list, 'a', '0999')).toBe(true);
  });
});
