import type { ContactEntry } from './contacts';
import { formatPhoneBR, noticeText, whatsappUrl } from './phone';

export interface NoticeLink {
  /** Chave estável para a lista (telefone, ou "any" sem telefone). */
  key: string;
  label: string;
  href: string;
}

export interface Notice {
  text: string;
  links: NoticeLink[];
}

/**
 * Texto do aviso e links do WhatsApp de um apartamento.
 * Sem telefone cadastrado: um link sem número (o porteiro escolhe o contato no WhatsApp).
 * Com telefone: um link por entrada (rótulo ou telefone formatado).
 */
export function noticeLinks(count: number, block: string, unit: string, entries: readonly ContactEntry[]): Notice {
  const text = noticeText(count, block, unit);
  if (entries.length === 0) {
    return { text, links: [{ key: 'any', label: 'WhatsApp (escolher contato)', href: whatsappUrl(text) }] };
  }
  return {
    text,
    links: entries.map((e) => ({
      key: e.phone,
      label: `WhatsApp · ${e.label ?? formatPhoneBR(e.phone)}`,
      href: whatsappUrl(text, e.phone),
    })),
  };
}
