// Arquivo isolado: troca `process.env.TZ`. O Vitest roda cada arquivo no seu próprio worker (isolate), e o afterAll restaura.
import { afterAll, describe, expect, it } from 'vitest';
import { monthlyReport } from '../src/domain/monthly-report';
import type { PackageRecord } from '../src/domain/types';

const H = 3_600_000;
const TZ0 = process.env.TZ;
afterAll(() => {
  if (TZ0 === undefined) delete process.env.TZ;
  else process.env.TZ = TZ0;
});

function pkg(at: Date): PackageRecord {
  return {
    id: String(at.getTime()), code: 'X', carrier: 'correios', block: 'A', unit: '1', recipientName: 'N',
    status: 'aguardando', receivedAt: at.toISOString(), receivedBy: 'Ana',
    events: [{ at: at.toISOString(), by: 'Ana', action: 'recebido' }],
  };
}

describe('horário de verão (America/New_York)', () => {
  it('o TZ foi aplicado: novembro/2026 tem 30 dias + 1 h; março/2026 tem 31 dias - 1 h', () => {
    process.env.TZ = 'America/New_York';
    const nov = new Date(2026, 11, 1).getTime() - new Date(2026, 10, 1).getTime();
    const mar = new Date(2026, 3, 1).getTime() - new Date(2026, 2, 1).getTime();
    expect(nov).toBe(30 * 24 * H + H);
    expect(mar).toBe(31 * 24 * H - H);
  });

  it('bordas do mês valem no relógio local nas transições (8/3 e 1/11)', () => {
    process.env.TZ = 'America/New_York';
    for (const [ano, mes] of [[2026, 3], [2026, 11]] as const) {
      const next = new Date(ano, mes, 1, 0, 0);
      const lastMin = new Date(new Date(ano, mes, 0, 23, 59).getTime());
      const antes = new Date(next.getTime() - 60_000);
      expect(antes.getTime()).toBe(lastMin.getTime());
      const list = [pkg(antes), pkg(next)];
      const agora = next.getTime() + 24 * H;
      expect(monthlyReport(list, ano, mes, agora).received).toBe(1);
      expect(monthlyReport(list, ano, mes + 1, agora).received).toBe(1);
    }
    // 1/11/2026 02:30 local existe duas vezes? não: a repetição é 01:00-02:00; 00:00 de 1/11 ainda é EDT
    const dia1 = new Date(2026, 10, 1, 0, 0);
    expect(dia1.getTimezoneOffset()).toBe(240);
    expect(new Date(2026, 10, 2, 0, 0).getTimezoneOffset()).toBe(300);
  });
});
