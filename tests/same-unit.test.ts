import { describe, expect, it } from 'vitest';
import { isRecentReceipt, SAME_UNIT_WINDOW_MS } from '../src/domain/same-unit';

describe('isRecentReceipt', () => {
  it('mostra dentro de 2 minutos', () => {
    expect(isRecentReceipt(1000, 1000)).toBe(true);
    expect(isRecentReceipt(1000, 1000 + SAME_UNIT_WINDOW_MS - 1)).toBe(true);
  });
  it('não mostra a partir de 2 minutos', () => {
    expect(isRecentReceipt(1000, 1000 + SAME_UNIT_WINDOW_MS)).toBe(false);
  });
  it('não mostra se o relógio voltou', () => {
    expect(isRecentReceipt(1000, 999)).toBe(false);
  });
});
