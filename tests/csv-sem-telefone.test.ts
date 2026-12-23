import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { passthroughCoordinator } from '../src/db/coordination';
import { openDatabase } from '../src/db/database';
import { Session, initializeVault } from '../src/db/session';
import { toCsv } from '../src/domain/csv';
import { formatPhoneBR } from '../src/domain/phone';

describe('planilha CSV e telefones (LGPD)', () => {
  it('não tem coluna nem valor de telefone mesmo com contatos cadastrados', async () => {
    const db = await openDatabase('csv-sem-telefone');
    const key = await initializeVault(db, 'Girassol azul 42!', passthroughCoordinator);
    const s = await Session.open(db, key, passthroughCoordinator);
    await s.setOperator('Ana');
    await s.receive({ code: 'ML1', carrier: 'mercado_livre', block: 'A', unit: '302', recipientName: 'Maria' });
    await s.saveContact('A', '302', [{ phone: '11987654321', label: 'Dona Rosa' }, { phone: '1134567890' }]);

    const csv = toCsv(s.list());
    const header = csv.split(/\r?\n/).find((l) => l.length > 0) ?? '';
    expect(header.toLowerCase()).not.toMatch(/telefone|fone|celular|whatsapp|contato/);
    for (const phone of ['11987654321', '1134567890', '987654321', '34567890', '98765-4321', '3456-7890']) {
      expect(csv).not.toContain(phone);
    }
    expect(csv).not.toContain(formatPhoneBR('11987654321'));
    expect(csv).not.toContain(formatPhoneBR('1134567890'));
    expect(csv).not.toContain('Dona Rosa');
  });
});
