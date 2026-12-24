/**
 * Link de convite do morador: `<endereço do app>#convite=<código>`. O código vai no fragmento (que o navegador nunca envia ao servidor)
 * e é apagado da barra de endereço assim que o app abre. Puro: quem chama traz o `hash` e o endereço.
 */

const CODE_RE = /^[A-Za-z0-9_-]{22}$/;
const PREFIX = '#convite=';

export interface InviteFragment {
  /** O fragmento é de convite (mesmo com o código malformado). */
  found: boolean;
  /** Código de 22 caracteres base64url, ou null se ausente ou malformado. */
  code: string | null;
}

/** Lê `#convite=...`. Qualquer outro fragmento (ou nenhum) dá `found: false`. */
export function readInviteFragment(hash: string): InviteFragment {
  if (!hash.startsWith(PREFIX)) return { found: false, code: null };
  const raw = hash.slice(PREFIX.length);
  return { found: true, code: CODE_RE.test(raw) ? raw : null };
}

/** Endereço sem o fragmento (o que fica na barra depois de apagar o código). */
export function withoutFragment(pathname: string, search: string): string {
  return `${pathname}${search}`;
}

/** Link que a administração manda ao morador. `base` é o endereço do app sem fragmento. */
export function inviteLink(base: string, code: string): string {
  return `${base.split('#')[0]}${PREFIX}${code}`;
}

/** Mensagem pronta para o WhatsApp. */
export function inviteMessage(link: string, hours: number): string {
  return `Convite para acompanhar as encomendas do seu apartamento: ${link} (vale por ${hours} h, uso único).`;
}
