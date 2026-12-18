import { describe, expect, it } from 'vitest';
import { parseSettings } from '../src/domain/settings';
import { DEFAULT_SETTINGS } from '../src/domain/types';
import { UserError } from '../src/errors';

describe('parseSettings', () => {
  it('aceita ajustes válidos e normaliza textos', () => {
    const s = parseSettings({ retentionDays: 30, autoLockMinutes: 10, lastBlock: 'a-1', lastOperator: '  Ana  ' }, 'strict');
    expect(s).toEqual({ retentionDays: 30, autoLockMinutes: 10, lastBlock: 'A1', lastOperator: 'Ana' });
  });

  it('campos ausentes viram padrão e desconhecidos são descartados', () => {
    const s = parseSettings({ retentionDays: 90, foo: 'bar' }, 'strict');
    expect(s).toEqual({ ...DEFAULT_SETTINGS, retentionDays: 90 });
    expect(s).not.toHaveProperty('foo');
  });

  it.each([
    ['não objeto', 'x'],
    ['nulo', null],
    ['lista', []],
    ['retenção zero', { retentionDays: 0 }],
    ['retenção acima da faixa', { retentionDays: 3651 }],
    ['retenção fracionada', { retentionDays: 1.5 }],
    ['retenção texto', { retentionDays: '30' }],
    ['bloqueio 61', { autoLockMinutes: 61 }],
    ['bloqueio negativo', { autoLockMinutes: -1 }],
    ['bloco número', { lastBlock: 1 }],
    ['operador número', { lastOperator: 5 }],
  ])('estrito lança UserError: %s', (_nome, raw) => {
    expect(() => parseSettings(raw, 'strict')).toThrow(UserError);
  });

  it('tolerante troca só o campo ruim pelo padrão', () => {
    const s = parseSettings({ retentionDays: -1, autoLockMinutes: 15, lastBlock: 7 }, 'lenient');
    expect(s).toEqual({ ...DEFAULT_SETTINGS, autoLockMinutes: 15 });
    expect(parseSettings(null, 'lenient')).toEqual(DEFAULT_SETTINGS);
  });

  it('aceita os limites das faixas', () => {
    expect(parseSettings({ retentionDays: 1, autoLockMinutes: 60 }, 'strict')).toMatchObject({ retentionDays: 1, autoLockMinutes: 60 });
    expect(parseSettings({ retentionDays: 3650, autoLockMinutes: 1 }, 'strict')).toMatchObject({ retentionDays: 3650, autoLockMinutes: 1 });
  });
});
