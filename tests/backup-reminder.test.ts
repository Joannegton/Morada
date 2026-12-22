import { describe, expect, it } from 'vitest';
import { needsBackupReminder } from '../src/domain/backupReminder';

const now = new Date('2026-06-15T12:00:00Z');
const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();

describe('needsBackupReminder', () => {
  it('lembra após mais de 7 dias', () => expect(needsBackupReminder(ago(8), true, now)).toBe(true));
  it('não lembra com 7 dias ou menos', () => {
    expect(needsBackupReminder(ago(7), true, now)).toBe(false);
    expect(needsBackupReminder(ago(1), false, now)).toBe(false);
  });
  it('nunca fez e há encomenda: lembra', () => expect(needsBackupReminder(undefined, true, now)).toBe(true));
  it('nunca fez e não há encomenda: não lembra', () => expect(needsBackupReminder(undefined, false, now)).toBe(false));
  it('relógio voltou (backup no futuro): lembra', () => expect(needsBackupReminder(ago(-3), true, now)).toBe(true));
  it('data ilegível: lembra', () => expect(needsBackupReminder('lixo', false, now)).toBe(true));
});
