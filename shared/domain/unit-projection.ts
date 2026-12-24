import { cleanText, normalizeBlock, normalizeUnit, sameUnit, unitLabel } from './packages.ts';
import { CARRIER_LABEL, type Carrier, type PackageRecord, type PackageStatus } from './types.ts';

/**
 * Projeção mínima de um apartamento (docs/historico/area-morador.md, 2.2).
 * Só estes campos podem sair da portaria: nunca quem retirou, assinatura, motivo, porteiro,
 * trilha de eventos, telefones, código inteiro nem nome completo.
 */
export interface ProjectedItem {
  /** Identificador opaco da encomenda (HMAC, calculado fora do domínio). */
  p: string;
  st: PackageStatus;
  /** Chegada e baixa: inteiros, em minutos desde o epoch UTC. */
  rcv: number;
  cls?: number;
  car: Carrier;
  /**
   * Final do código: min(4, metade do tamanho) caracteres; ausente quando o código tem 4 ou menos,
   * para um código curto nunca sair inteiro.
   */
  end?: string;
  /** Nome abreviado da etiqueta ("Ana S."). */
  nome?: string;
  /** Há nome, mas a janela de correção ainda não venceu. */
  nomePendente?: true;
}

/** Item que saiu deste apto (apto corrigido): só id e momento. */
export interface GoneItem {
  p: string;
  /** Minutos desde o epoch UTC. */
  at: number;
}

export interface UnitProjection {
  label: string;
  /** Minutos desde o epoch UTC. */
  asOf: number;
  /** min(retenção, 90): teto do cache do morador. */
  retentionDays: number;
  names: boolean;
  items: ProjectedItem[];
  gone: GoneItem[];
  /**
   * `true` quando só as pendentes e o `gone` já passam de 16 KiB (nenhuma baixada sobrou e ainda assim não cabe).
   * Pendentes nunca são cortadas; quem publica (ID-068) decide o que fazer, por exemplo dividir ou recusar.
   */
  overflow: boolean;
}

export interface ProjectOpts {
  names: boolean;
  /** Id opaco da encomenda (HMAC fora do domínio). Obrigatório: o id real nunca sai. */
  pid: (packageId: string) => string;
}

export const NAME_WINDOW_MS = 15 * 60_000;
export const CLOSED_WINDOW_DAYS = 60;
export const MAX_ITEMS = 120;
export const MAX_BOX_BYTES = 16 * 1024;
export const GONE_DAYS = 90;
export const CACHE_MAX_DAYS = 90;
export const SHORT_NAME_MAX = 16;
const FIRST_TERM_MAX = 12;
const DAY = 86_400_000;

/** Teto de retenção do cache do morador. */
export function cacheLimitDays(retentionDays: number): number {
  return Math.min(retentionDays, CACHE_MAX_DAYS);
}

const NOT_LETTER = /[^\p{L}\p{M}'-]/gu;
const STARTS_LETTER = /^\p{L}/u;

/**
 * "Ana Souza Lima" -> "Ana L."; "ana" -> "Ana"; sem letras -> "".
 * Termos com número, "@" ou símbolos são descartados antes. Teto de 16 caracteres.
 */
export function shortName(raw: string): string {
  // Termo com número ou "@" é descartado inteiro (CPF, e-mail). Nos demais, símbolos e emoji saem e ficam as letras.
  const terms = cleanText(String(raw ?? ''), 80)
    .split(' ')
    .filter((t) => !/[\p{N}@]/u.test(t))
    .map((t) => t.replace(NOT_LETTER, ''))
    .filter((t) => STARTS_LETTER.test(t));
  if (terms.length === 0) return '';
  const cap = (s: string) => {
    const [first = '', ...rest] = Array.from(s);
    return first.toLocaleUpperCase('pt-BR') + rest.join('').toLocaleLowerCase('pt-BR');
  };
  const first = cap(Array.from(terms[0]!).slice(0, FIRST_TERM_MAX).join('').replace(/['-]+$/, ''));
  let out = first;
  if (terms.length > 1) {
    const last = Array.from(terms[terms.length - 1]!)[0]!.toLocaleUpperCase('pt-BR');
    out = `${first} ${last}.`;
  }
  return Array.from(out).slice(0, SHORT_NAME_MAX).join('');
}

/**
 * Minutos desde o epoch, ou null se a data é inválida. Escolha: projeção nunca lança por data ruim.
 * Chegada inválida pula o item; baixa inválida deixa o item sem `cls`.
 */
function toMinute(iso: string | undefined): number | null {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? Math.floor(t / 60_000) : null;
}

function endOf(code: string): string | undefined {
  const clean = code.replace(/[^A-Za-z0-9\-_.]/g, '');
  if (clean.length <= 4) return undefined;
  return clean.slice(-Math.min(4, Math.floor(clean.length / 2)));
}

/** O nome só entra na primeira janela fixa de 15 min que começa 15 min ou mais depois da chegada, ou na baixa. */
function nameVisible(p: PackageRecord, now: Date): boolean {
  if (p.status !== 'aguardando') return true;
  const windowStart = Math.floor(now.getTime() / NAME_WINDOW_MS) * NAME_WINDOW_MS;
  return windowStart >= Date.parse(p.receivedAt) + NAME_WINDOW_MS;
}

function projectItem(p: PackageRecord, now: Date, o: ProjectOpts): ProjectedItem | null {
  const rcv = toMinute(p.receivedAt);
  if (rcv === null) return null;
  const item: ProjectedItem = { p: o.pid(p.id), st: p.status, rcv, car: p.carrier };
  const end = endOf(p.code);
  if (end) item.end = end;
  const cls = p.status !== 'aguardando' ? toMinute(p.deliveredAt) : null;
  if (cls !== null) item.cls = cls;
  // Cancelado nunca leva nome (em geral foi registro errado).
  if (o.names && p.status !== 'cancelado') {
    const nome = shortName(p.recipientName);
    if (nome) {
      if (nameVisible(p, now)) item.nome = nome;
      else item.nomePendente = true;
    }
  }
  return item;
}

function goneFor(all: readonly PackageRecord[], unit: { block: string; unit: string }, now: Date, pid: (id: string) => string): GoneItem[] {
  const prefix = `${unitLabel(unit)} → `;
  const latest = new Map<string, number>();
  for (const p of all) {
    if (sameUnit(p, unit)) continue;
    for (const e of p.events) {
      if (e.action !== 'apto_alterado' || !e.detail?.startsWith(prefix)) continue;
      const at = toMinute(e.at);
      if (at === null || now.getTime() - at * 60_000 > GONE_DAYS * DAY) continue;
      const id = pid(p.id);
      // Mesmo item corrigido mais de uma vez para fora deste apto: fica o momento mais recente.
      if (at > (latest.get(id) ?? -Infinity)) latest.set(id, at);
    }
  }
  return [...latest].map(([p, at]) => ({ p, at })).sort((a, b) => b.at - a.at || a.p.localeCompare(b.p));
}

const sizeOf = (x: unknown): number => new TextEncoder().encode(JSON.stringify(x)).length;

/**
 * Projeção de um apartamento: pendentes + baixadas nos últimos 60 dias, até 120 itens,
 * cortada para caber em 16 KiB (pendentes nunca saem; saem primeiro as baixadas mais antigas).
 */
export function projectUnit(
  packages: readonly PackageRecord[],
  unit: { block: string; unit: string },
  now: Date,
  retentionDays: number,
  opts: ProjectOpts,
): UnitProjection {
  const block = normalizeBlock(unit.block);
  const apt = normalizeUnit(unit.unit);
  const here = packages.filter((p) => sameUnit(p, { block, unit: apt }));
  const pending = here.filter((p) => p.status === 'aguardando');
  const closed = here
    .filter((p) => {
      if (p.status === 'aguardando') return false;
      // Baixa com data ruim vale pela chegada; sem nenhuma data válida, fica de fora.
      const d = Date.parse(p.deliveredAt ?? '');
      const at = Number.isFinite(d) ? d : Date.parse(p.receivedAt);
      return now.getTime() - at <= CLOSED_WINDOW_DAYS * DAY;
    })
    .sort((a, b) => (b.deliveredAt ?? b.receivedAt).localeCompare(a.deliveredAt ?? a.receivedAt));

  const byRcv = (a: ProjectedItem, b: ProjectedItem) => b.rcv - a.rcv || a.p.localeCompare(b.p);
  const keep = (x: ProjectedItem | null): x is ProjectedItem => x !== null;
  const pendItems = pending.map((p) => projectItem(p, now, opts)).filter(keep).sort(byRcv);
  // `closed` está da baixa mais recente para a mais antiga; cortar do fim tira as mais antigas.
  let closedItems = closed
    .slice(0, Math.max(0, MAX_ITEMS - pendItems.length))
    .map((p) => projectItem(p, now, opts))
    .filter(keep);
  const gone = goneFor(packages, { block, unit: apt }, now, opts.pid);

  const box = (overflow: boolean): UnitProjection => ({
    label: `${block}|${apt}`,
    asOf: Math.floor(now.getTime() / 60_000),
    retentionDays: cacheLimitDays(retentionDays),
    names: opts.names,
    items: [...pendItems, ...[...closedItems].sort(byRcv)],
    gone,
    overflow,
  });
  let result = box(false);
  while (closedItems.length > 0 && sizeOf(result) > MAX_BOX_BYTES) {
    closedItems = closedItems.slice(0, -1);
    result = box(false);
  }
  if (sizeOf(result) > MAX_BOX_BYTES) result = box(true);
  return result;
}

/** Cache de nomes do celular do morador: nome por item, da caixa de maior `asOf` (minutos desde o epoch). */
export interface NameCache {
  asOf: number;
  names: ReadonlyMap<string, string>;
}

/**
 * O nome vem da caixa de maior `asOf` e a ausência apaga (cancelamento, correção).
 * - `asOf` da caixa (ou do cache) que não é inteiro finito: devolve o cache sem mudança.
 * - Caixa mais antiga: ignorada. `asOf` igual: aplicada (a regra do doc é "maior ou igual"), e é idempotente.
 * - `names: false`: apaga todos.
 * - Fica só o nome dos itens presentes na caixa; o que saiu de `items` ou está em `gone` é apagado.
 */
export function applyBoxNames(
  cache: NameCache,
  box: { asOf: number; names: boolean; items: readonly Pick<ProjectedItem, 'p' | 'nome'>[]; gone?: readonly { p: string }[] },
): NameCache {
  if (!Number.isSafeInteger(box.asOf) || !Number.isSafeInteger(cache.asOf)) return cache;
  if (box.asOf < cache.asOf) return cache;
  const names = new Map<string, string>();
  if (box.names) for (const it of box.items) if (it.nome) names.set(it.p, it.nome);
  for (const g of box.gone ?? []) names.delete(g.p);
  return { asOf: box.asOf, names };
}

const two = (n: number) => String(n).padStart(2, '0');
const MIN = 60_000;
const dm = (d: Date) => `${two(d.getDate())}/${two(d.getMonth() + 1)}`;

/**
 * Texto curto da situação do apto, para copiar ou mandar por WhatsApp (pode acabar num grupo).
 * Sai só da projeção e nunca leva nome, código nem quem retirou.
 */
export function formatUnitSituation(
  proj: Pick<UnitProjection, 'items'>,
  unit: { block: string; unit: string },
  now: Date,
): string {
  const where = unitLabel({ block: normalizeBlock(unit.block), unit: normalizeUnit(unit.unit) });
  const head = `Situação do ${where} em ${dm(now)} às ${two(now.getHours())}:${two(now.getMinutes())}.`;
  const waiting = proj.items.filter((i) => i.st === 'aguardando');
  const lines = [head];
  if (waiting.length === 0) {
    lines.push('Nada aguardando retirada na portaria.');
  } else {
    const count = new Map<Carrier, number>();
    for (const i of waiting) count.set(i.car, (count.get(i.car) ?? 0) + 1);
    const by = [...count].map(([c, n]) => `${n} ${CARRIER_LABEL[c]}`).join(', ');
    const oldest = new Date(Math.min(...waiting.map((i) => i.rcv)) * MIN);
    const what = waiting.length === 1 ? '1 encomenda' : `${waiting.length} encomendas`;
    lines.push(`Na portaria: ${what} (${by}). A mais antiga chegou em ${dm(oldest)}.`);
  }
  const week = proj.items.filter(
    (i) => i.st === 'entregue' && i.cls !== undefined && now.getTime() - i.cls * MIN <= 7 * DAY,
  );
  if (week.length > 0) {
    const last = new Date(Math.max(...week.map((i) => i.cls!)) * MIN);
    lines.push(`Retiradas: ${week.length} nos últimos 7 dias (a última em ${dm(last)}).`);
  }
  return lines.join('\n');
}
