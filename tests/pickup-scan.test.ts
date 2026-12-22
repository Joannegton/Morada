import { describe, expect, it } from 'vitest';
import { decidePickupScan, type PickupScanState } from '../src/domain/pickup-scan';

const st = (target: PickupScanState['target'], extra: Partial<PickupScanState> = {}): PickupScanState => ({
  target,
  name: '',
  hasSignature: false,
  checkedCount: 0,
  ...extra,
});
const withName = { name: 'José' };

const p302 = { id: 'p1', block: 'A', unit: '302' };
const p405 = { id: 'p2', block: 'B', unit: '405' };

describe('decidePickupScan', () => {
  it('etiqueta que não está aguardando mantém o aviso de hoje', () => {
    expect(decidePickupScan(st(null), undefined)).toEqual({ kind: 'not-pending' });
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, withName), undefined)).toEqual({ kind: 'not-pending' });
  });

  it('sem apto aberto, abre o apto da etiqueta', () => {
    expect(decidePickupScan(st(null), p302)).toEqual({ kind: 'open', block: 'A', unit: '302' });
  });

  it('etiqueta do apto aberto confere o pacote, com ou sem nome/assinatura', () => {
    const target = { block: 'A', unit: '302' };
    expect(decidePickupScan(st(target), p302)).toEqual({ kind: 'confirm', id: 'p1' });
    expect(decidePickupScan(st(target, withName), p302)).toEqual({ kind: 'confirm', id: 'p1' });
  });

  it('compara o apto sem diferenciar maiúsculas do bloco', () => {
    expect(decidePickupScan(st({ block: 'a', unit: '302' }, withName), p302)).toEqual({ kind: 'confirm', id: 'p1' });
  });

  it('outro apto com nome ou assinatura só avisa', () => {
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, withName), p405)).toEqual({
      kind: 'other-unit',
      block: 'B',
      unit: '405',
    });
  });

  it('outro apto sem nada preenchido troca de apto', () => {
    expect(decidePickupScan(st({ block: 'A', unit: '302' }), p405)).toEqual({
      kind: 'open',
      block: 'B',
      unit: '405',
    });
  });

  it('mesmo número em outro bloco é outro apto', () => {
    const other = { id: 'p3', block: 'B', unit: '302' };
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, withName), other).kind).toBe('other-unit');
  });

  it('apto sem bloco é diferente do mesmo número com bloco', () => {
    const semBloco = { id: 'p4', block: '', unit: '302' };
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, withName), semBloco).kind).toBe('other-unit');
    expect(decidePickupScan(st({ block: '', unit: '302' }, withName), p302).kind).toBe('other-unit');
    expect(decidePickupScan(st({ block: '', unit: '302' }, withName), semBloco)).toEqual({ kind: 'confirm', id: 'p4' });
  });

  it('só a assinatura (sem nome) já impede a troca de apto', () => {
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, { hasSignature: true }), p405).kind).toBe('other-unit');
  });

  it('nome só com espaços não conta', () => {
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, { name: '   ' }), p405).kind).toBe('open');
  });

  it('com conferência feita avisa em vez de trocar', () => {
    expect(decidePickupScan(st({ block: 'A', unit: '302' }, { checkedCount: 1 }), p405).kind).toBe('other-unit');
  });
});
