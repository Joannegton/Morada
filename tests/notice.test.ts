import { describe, expect, it } from 'vitest';
import { noticeLinks } from '../src/domain/notice';

describe('noticeLinks', () => {
  it('sem telefone: link sem número para escolher o contato', () => {
    const n = noticeLinks(1, 'A', '302', []);
    expect(n.text).toBe('Há 1 encomenda na portaria para o Bl. A · Apto 302.');
    expect(n.links).toHaveLength(1);
    expect(n.links[0]!.label).toBe('WhatsApp (escolher contato)');
    expect(n.links[0]!.href).toBe(
      'https://wa.me/?text=H%C3%A1%201%20encomenda%20na%20portaria%20para%20o%20Bl.%20A%20%C2%B7%20Apto%20302.',
    );
  });

  it('1 telefone sem rótulo: usa o número formatado', () => {
    const n = noticeLinks(1, 'A', '302', [{ phone: '11987654321' }]);
    expect(n.links).toHaveLength(1);
    expect(n.links[0]!.label).toBe('WhatsApp · (11) 98765-4321');
    expect(n.links[0]!.href.startsWith('https://wa.me/5511987654321?text=')).toBe(true);
  });

  it('2 telefones: um link por entrada, rótulo quando existe', () => {
    const n = noticeLinks(2, '', '12', [{ phone: '11987654321', label: 'Ana' }, { phone: '1134567890' }]);
    expect(n.text).toBe('Há 2 encomendas na portaria para o Apto 12.');
    expect(n.links.map((l) => l.label)).toEqual(['WhatsApp · Ana', 'WhatsApp · (11) 3456-7890']);
    expect(n.links[1]!.href.startsWith('https://wa.me/551134567890?text=')).toBe(true);
    expect(new Set(n.links.map((l) => l.key)).size).toBe(2);
  });

  it('rótulo vazio: usa o número formatado', () => {
    const n = noticeLinks(1, 'A', '302', [{ phone: '11987654321', label: '' }]);
    expect(n.links[0]!.label).toBe('WhatsApp · (11) 98765-4321');
  });

  it('sem telefone: a chave do link é "any"', () => {
    expect(noticeLinks(1, 'A', '302', []).links[0]!.key).toBe('any');
  });

  it('nunca inclui telefone no texto', () => {
    const n = noticeLinks(1, 'A', '302', [{ phone: '11987654321', label: 'Ana' }]);
    expect(n.text).not.toMatch(/\d{8}|Ana/);
  });

  describe('retirada', () => {
    const when = new Date(2026, 11, 5, 9, 7);

    it('texto no singular e no plural, com bloco e data/hora', () => {
      expect(noticeLinks(1, 'A', '302', [], { kind: 'pickup', when }).text).toBe(
        'Portaria: 1 encomenda do Bl. A · Apto 302 retirada em 05/12 às 09:07.',
      );
      expect(noticeLinks(3, '', '12', [], { kind: 'pickup', when }).text).toBe(
        'Portaria: 3 encomendas do Apto 12 retiradas em 05/12 às 09:07.',
      );
    });

    it('sem telefone abre o WhatsApp para escolher o contato; com telefone, um link por entrada', () => {
      const sem = noticeLinks(1, 'A', '302', [], { kind: 'pickup', when });
      expect(sem.links[0]!.href.startsWith('https://wa.me/?text=Portaria')).toBe(true);
      const com = noticeLinks(1, 'A', '302', [{ phone: '11987654321', label: 'Ana' }], { kind: 'pickup', when });
      expect(com.links[0]!.href.startsWith('https://wa.me/5511987654321?text=')).toBe(true);
    });

    it('não leva nome, telefone nem código de rastreio', () => {
      const n = noticeLinks(1, 'A', '302', [{ phone: '11987654321', label: 'Ana' }], { kind: 'pickup', when });
      expect(n.text).not.toMatch(/Ana|\d{8}|BR123/);
    });

    it('formato exato do texto, ancorado', () => {
      const re = /^Portaria: \d+ encomendas? do .* retiradas? em \d{2}\/\d{2} às \d{2}:\d{2}\.$/;
      for (const c of [1, 2, 10]) expect(noticeLinks(c, 'B', '5', [], { kind: 'pickup', when }).text).toMatch(re);
    });

    it('2 telefones: dois links wa.me com o mesmo texto', () => {
      const n = noticeLinks(2, 'A', '302', [{ phone: '11987654321', label: 'Ana' }, { phone: '1134567890' }], { kind: 'pickup', when });
      expect(n.links).toHaveLength(2);
      expect(n.links[0]!.href.startsWith('https://wa.me/5511987654321?text=')).toBe(true);
      expect(n.links[1]!.href.startsWith('https://wa.me/551134567890?text=')).toBe(true);
      for (const l of n.links) expect(decodeURIComponent(l.href.split('?text=')[1]!)).toBe(n.text);
    });

    it('o aviso de chegada segue igual por padrão', () => {
      expect(noticeLinks(1, 'A', '302', [], { kind: 'arrival' }).text).toBe('Há 1 encomenda na portaria para o Bl. A · Apto 302.');
    });
  });
});
