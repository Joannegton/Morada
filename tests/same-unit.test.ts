import { describe, expect, it } from 'vitest';
import { canUndoReceipt, isRecentReceipt, SAME_UNIT_WINDOW_MS, UNDO_WINDOW_MS } from '../src/domain/same-unit';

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

describe('canUndoReceipt', () => {
  it('oferece por 10 segundos', () => {
    expect(UNDO_WINDOW_MS).toBe(10_000);
    expect(canUndoReceipt(1000, 1000)).toBe(true);
    expect(canUndoReceipt(1000, 1000 + 9_999)).toBe(true);
  });
  it('some a partir de 10 segundos', () => {
    expect(canUndoReceipt(1000, 1000 + 10_000)).toBe(false);
  });
  it('não oferece se o relógio voltou', () => {
    expect(canUndoReceipt(1000, 999)).toBe(false);
  });
});
