import { describe, expect, it } from 'vitest';
import { toCsv } from '../shared/domain/csv.ts';
import { formatPhoneBR } from '../shared/domain/phone.ts';
import type { PackageRecord } from '../shared/domain/types.ts';

describe('planilha CSV e telefones (LGPD)', () => {
  it('não tem coluna nem valor de telefone, mesmo se o registro trouxer telefone em campo livre', () => {
    const rec = {
      id: 'p1', code: 'ML1', carrier: 'mercado_livre', block: 'A', unit: '302', recipientName: 'Maria',
      status: 'pending', receivedAt: '2026-12-01T12:00:00.000Z', receivedBy: 'Ana', events: [],
      // campos que não existem no tipo: um telefone que vazasse por engano não pode sair na planilha
      phone: '11987654321', contacts: [{ phone: '1134567890', label: 'Dona Rosa' }],
    } as unknown as PackageRecord;
    const csv = toCsv([rec], 'America/Sao_Paulo');
    const header = csv.split(/\r?\n/).find((l) => l.length > 0) ?? '';
    expect(header.toLowerCase()).not.toMatch(/telefone|fone|celular|whatsapp|contato/);
    for (const phone of ['11987654321', '1134567890', '987654321', '34567890', '98765-4321', '3456-7890', formatPhoneBR('11987654321'), formatPhoneBR('1134567890'), 'Dona Rosa']) {
      expect(csv).not.toContain(phone);
    }
  });
});
