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
});
