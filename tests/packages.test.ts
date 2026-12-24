import { describe, expect, it } from 'vitest';
import {
  changeUnit,
  createPackage,
  formatPendingNotice,
  groupPendingByUnit,
  isExpired,
  markClosed,
  markDelivered,
  normalizeUnit,
  sameUnit,
} from '../shared/domain/packages.ts';
import { csvCell, toCsv } from '../shared/domain/csv.ts';

const now = new Date('2026-11-27T10:00:00Z');
const base = { code: 'ABC123', carrier: 'outra' as const, block: 'a', unit: '0302', recipientName: '  Maria\n Silva ' };

describe('regras de encomenda', () => {
  it('normaliza apartamento, bloco e nome', () => {
    const p = createPackage(base, 'Ana', now, 'id1');
    expect(p).toMatchObject({ unit: '302', block: 'A', recipientName: 'Maria Silva', status: 'aguardando' });
    expect(p.events).toHaveLength(1);
    expect(normalizeUnit(' 12-b ')).toBe('12B');
  });

  it('exige apartamento', () => {
    expect(() => createPackage({ ...base, unit: ' ' }, 'Ana', now, 'id1')).toThrow('apartamento');
  });

  it('entrega registra quem retirou e não permite baixar duas vezes', () => {
    const p = createPackage(base, 'Ana', now, 'id1');
    const d = markDelivered(p, 'João', 'sig1', 'Ana', now);
    expect(d).toMatchObject({ status: 'entregue', pickedUpBy: 'João', signatureId: 'sig1', deliveredBy: 'Ana' });
    expect(d.events.map((e) => e.action)).toEqual(['recebido', 'entregue']);
    expect(() => markDelivered(d, 'João', 'sig2', 'Ana', now)).toThrow();
    expect(() => markClosed(d, 'cancelado', 'erro', 'Ana', now)).toThrow();
  });

  it('cancelamento exige motivo e correção de apto fica na trilha', () => {
    const p = createPackage(base, 'Ana', now, 'id1');
    expect(() => markClosed(p, 'cancelado', '  ', 'Ana', now)).toThrow('motivo');
    const moved = changeUnit(p, 'B', '101', 'Ana', now);
    expect(moved).toMatchObject({ block: 'B', unit: '101' });
    expect(moved.events.at(-1)?.detail).toContain('Apto 101');
  });

  it('retenção só remove registros baixados e antigos', () => {
    const p = createPackage(base, 'Ana', new Date('2026-01-01'), 'id1');
    expect(isExpired(p, 30, now)).toBe(false);
    const d = markDelivered(p, 'João', 's', 'Ana', new Date('2026-01-02'));
    expect(isExpired(d, 30, now)).toBe(true);
    expect(isExpired(d, 365, now)).toBe(false);
  });

  it('aviso do grupo não expõe nomes nem códigos', () => {
    const a = createPackage(base, 'Ana', now, 'id1');
    const b = createPackage({ ...base, code: 'X2', unit: '101', block: '' }, 'Ana', now, 'id2');
    const text = formatPendingNotice(groupPendingByUnit([a, b, a]), now);
    expect(text).toContain('Apto 101: 1 encomenda');
    expect(text).toContain('Bl. A · Apto 302: 2 encomendas');
    expect(text).not.toContain('Maria');
    expect(text).not.toContain('ABC123');
  });
});

describe('CSV', () => {
  it('neutraliza fórmulas (CSV injection)', () => {
    expect(csvCell('=CMD()')).toBe("'=CMD()");
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell('diz "oi"')).toBe('"diz ""oi"""');
  });

  it('gera cabeçalho com BOM', () => {
    const csv = toCsv([createPackage({ ...base, recipientName: '=1+1' }, 'Ana', now, 'id1')]);
    expect(csv.startsWith('﻿Código;')).toBe(true);
    expect(csv).toContain("'=1+1");
  });
});

describe('sameUnit', () => {
  it('compara depois de normalizar', () => {
    expect(sameUnit({ block: 'a', unit: '0102' }, { block: 'A', unit: '102' })).toBe(true);
    expect(sameUnit({ block: 'A', unit: '102' }, { block: 'B', unit: '102' })).toBe(false);
    expect(sameUnit({ block: '', unit: '102' }, { block: 'A', unit: '102' })).toBe(false);
  });
});
