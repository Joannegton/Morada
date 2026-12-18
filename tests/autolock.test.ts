import { describe, expect, it } from 'vitest';
import { shouldLockAfterBackground, shouldLockForInactivity } from '../src/domain/autolock';

describe('shouldLockAfterBackground', () => {
  it('não bloqueia com 29 s', () => expect(shouldLockAfterBackground(1000, 1000 + 29_000)).toBe(false));
  it('não bloqueia com exatamente 30 s', () => expect(shouldLockAfterBackground(1000, 1000 + 30_000)).toBe(false));
  it('bloqueia com 31 s', () => expect(shouldLockAfterBackground(1000, 1000 + 31_000)).toBe(true));
  it('não bloqueia sem horário guardado', () => expect(shouldLockAfterBackground(null, 999_999)).toBe(false));
});

describe('relógio atrasado', () => {
  it('bloqueia se now < hiddenAt', () => expect(shouldLockAfterBackground(10_000, 5_000)).toBe(true));
  it('bloqueia se now < lastActivity', () => expect(shouldLockForInactivity(10_000, 5_000, 5)).toBe(true));
});

describe('shouldLockForInactivity', () => {
  it('respeita o limite em minutos', () => {
    expect(shouldLockForInactivity(0, 5 * 60_000, 5)).toBe(false);
    expect(shouldLockForInactivity(0, 5 * 60_000 + 1, 5)).toBe(true);
  });
});
