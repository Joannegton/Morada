import { describe, expect, it } from 'vitest';
import { remainingSeconds, WIPE_CONFIRM_DELAY_MS } from '../src/domain/countdown';

describe('remainingSeconds', () => {
  it('arredonda para cima', () => {
    expect(remainingSeconds(59_001, 0)).toBe(60);
    expect(remainingSeconds(1, 0)).toBe(1);
  });
  it('no instante exato e depois dele vale 0', () => {
    expect(remainingSeconds(5_000, 5_000)).toBe(0);
    expect(remainingSeconds(5_000, 9_000)).toBe(0);
  });
  it('espera de apagar é 60 s', () => {
    expect(WIPE_CONFIRM_DELAY_MS).toBe(60_000);
  });
});
