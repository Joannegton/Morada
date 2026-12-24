import { UserError } from '../errors.ts';
import { normalizeBlock, normalizeUnit, unitKey } from './packages.ts';

// unitKey vive em packages.ts (usa normalizeBlock/normalizeUnit, separador "|" que
// não sobrevive à normalização, então "1"+"01" e "10"+"1" não colidem).
export { unitKey };

/** Limite do texto colado antes de qualquer processamento. */
const MAX_INPUT = 40;

/**
 * Normaliza telefone brasileiro colado de qualquer lugar. Devolve só dígitos
 * (DDD + número, 10 ou 11) ou null se inválido.
 *
 * Aceita espaços, parênteses, traço e ponto, e os prefixos "+55", "55" e "0" (tronco).
 * NÃO aceita código de operadora ("0 21 ..."): fica com 13+ dígitos e é rejeitado.
 * Prefixo "55" só é removido quando o total tem 12/13 dígitos (ou vem com "+"),
 * então "55 99876-5432" (DDD 55, RS, 11 dígitos) continua sendo o número inteiro.
 * Celular: 11 dígitos com 9 depois do DDD. Fixo: 10 dígitos, primeiro dígito do
 * número entre 2 e 5.
 */
export function normalizePhoneBR(input: string): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT) return null;
  let s = input.trim();
  const plus = s.startsWith('+');
  if (plus) s = s.slice(1);
  if (!/^[\d\s().-]*$/.test(s)) return null;
  let d = s.replace(/\D/g, '');

  if (plus) {
    if (!d.startsWith('55') || (d.length !== 12 && d.length !== 13)) return null;
    d = d.slice(2);
  } else if (d.startsWith('0')) {
    d = d.slice(1);
    if (d.length !== 10 && d.length !== 11) return null;
  } else if ((d.length === 12 || d.length === 13) && d.startsWith('55')) {
    d = d.slice(2);
  }

  if (d.length !== 10 && d.length !== 11) return null;
  if (!/^[1-9][1-9]/.test(d)) return null; // DDD 11-99, segundo dígito não zero
  const number = d.slice(2);
  if (/^(\d)\1+$/.test(number)) return null;
  if (d.length === 11) return number[0] === '9' ? d : null;
  return /^[2-5]/.test(number) ? d : null;
}

/** "11987654321" -> "(11) 98765-4321"; "1134567890" -> "(11) 3456-7890". */
export function formatPhoneBR(phone: string): string {
  const d = requirePhone(phone);
  const cut = d.length - 4;
  return `(${d.slice(0, 2)}) ${d.slice(2, cut)}-${d.slice(cut)}`;
}

function requirePhone(phone: string): string {
  if (normalizePhoneBR(phone) !== phone) throw new UserError('Telefone inválido.');
  return phone;
}

/** Chegada não precisa de horário; retirada exige o momento da retirada. */
export type NoticeOpts = { kind: 'arrival' } | { kind: 'pickup'; when: Date; /** Fuso fixo (servidor em UTC); sem ele vale o do processo. */ timeZone?: string } | { kind: 'text'; text: string };

const two = (n: number) => String(n).padStart(2, '0');

function zonedAt(d: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('pt-BR', { timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.day}/${parts.month} às ${parts.hour}:${parts.minute}`;
}

/**
 * Texto do aviso: sem nome (de quem retirou ou da etiqueta) e sem código de rastreio.
 * Retirada leva a data/hora (`when`, obrigatório): "retirada(s) em dd/mm às hh:mm".
 */
export function noticeText(
  count: number,
  block: string,
  unit: string,
  opts: NoticeOpts = { kind: 'arrival' },
): string {
  if (opts.kind === 'text') return opts.text; // texto pronto (ex.: situação do apto), montado sem nome
  if (!Number.isInteger(count) || count < 1) throw new UserError('Quantidade de encomendas inválida.');
  const u = normalizeUnit(unit);
  if (!u) throw new UserError('Informe o apartamento.');
  const b = normalizeBlock(block);
  const where = b ? `Bl. ${b} · Apto ${u}` : `Apto ${u}`;
  const what = count === 1 ? '1 encomenda' : `${count} encomendas`;
  if (opts.kind === 'arrival') return `Há ${what} na portaria para o ${where}.`;
  const done = count === 1 ? 'retirada' : 'retiradas';
  const w = opts.when;
  const at = opts.timeZone ? zonedAt(w, opts.timeZone) : `${two(w.getDate())}/${two(w.getMonth() + 1)} às ${two(w.getHours())}:${two(w.getMinutes())}`;
  return `Portaria: ${what} do ${where} ${done} em ${at}.`;
}

/** Link do WhatsApp. `phone` deve ser o já normalizado (só dígitos, sem 55). */
export function whatsappUrl(text: string, phone?: string): string {
  let encoded: string;
  try {
    encoded = encodeURIComponent(text);
  } catch {
    throw new UserError('Texto do aviso inválido.'); // ex.: surrogate solto
  }
  const q = `?text=${encoded}`;
  if (phone === undefined) return `https://wa.me/${q}`;
  return `https://wa.me/55${requirePhone(phone)}${q}`;
}
