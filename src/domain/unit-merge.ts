import { UnitRevokedLimitError } from '../errors';
import { isGen, isRecord, isU32, onlyKeys, parseRevoked, REVOKED_MAX, UNIT_GEN_REVOKED_MAX, type RevokedEntry, type UnitCard, type UnitMember } from './unit-wire';

/**
 * Registro sincronizado `unit-gen` e regras do cartão (docs/area-morador.md, 2.3, A1, N2c).
 * O merge é comutativo, associativo, idempotente e monotônico, e fechado no domínio válido: a saída nunca tem
 * mais de 800 revogações. Saída sempre canônica (`revoked` ordenada por `pkh`).
 */

export interface UnitNames {
  on: boolean;
  /** Contador que só sobe: só um aparelho com `units_admin` o incrementa. */
  n: number;
}

export interface UnitGenRecord {
  gen: number;
  /** Só entradas com `on >= prunedBefore`. No máximo 800 (400 quando gravada por `addRevoked`). */
  revoked: RevokedEntry[];
  /** Minutos. Revogações com `on` menor foram esquecidas (só depois de 2 anos). Só sobe, no merge pelo máximo. */
  prunedBefore: number;
  names: UnitNames;
}

/**
 * `unit-gen` estrito. Entradas abaixo de `prunedBefore` são descartadas; passar de 800 depois disso é recusado.
 * `nowMin`: na geração, `on` até agora + 1 dia.
 */
export function parseUnitGen(raw: unknown, nowMin: number | null = null): UnitGenRecord | null {
  if (!isRecord(raw) || !onlyKeys(raw, ['gen', 'revoked', 'prunedBefore', 'names'])) return null;
  if (!isGen(raw.gen) || !isU32(raw.prunedBefore)) return null;
  const all = parseRevoked(raw.revoked, UNIT_GEN_REVOKED_MAX, nowMin);
  if (all === null) return null;
  const revoked = all.filter((e) => e.on >= (raw.prunedBefore as number));
  if (revoked.length > UNIT_GEN_REVOKED_MAX) return null;
  const n = raw.names;
  if (!isRecord(n) || !onlyKeys(n, ['on', 'n']) || typeof n.on !== 'boolean' || !isU32(n.n)) return null;
  return { gen: raw.gen, revoked: sortRevoked(revoked), prunedBefore: raw.prunedBefore, names: { on: n.on, n: n.n } };
}

const byPkh = (a: RevokedEntry, b: RevokedEntry) => (a.pkh < b.pkh ? -1 : a.pkh > b.pkh ? 1 : 0);
const sortRevoked = (l: readonly RevokedEntry[]): RevokedEntry[] => l.map((e) => ({ pkh: e.pkh, on: e.on })).sort(byPkh);

/**
 * União por `pkh`; no mesmo `pkh` fica o `on` mais recente. O máximo (e não o mínimo) mantém o merge associativo
 * com a poda: o que foi esquecido num passo só volta com um `on` que a poda final também aplicaria.
 * Sem teto (use `capRevoked`).
 */
export function mergeRevoked(a: readonly RevokedEntry[], b: readonly RevokedEntry[]): RevokedEntry[] {
  const m = new Map<string, number>();
  for (const e of [...a, ...b]) {
    const cur = m.get(e.pkh);
    if (cur === undefined || e.on > cur) m.set(e.pkh, e.on);
  }
  return sortRevoked([...m].map(([pkh, on]) => ({ pkh, on })));
}

const TWO_YEARS_MIN = 2 * 365 * 24 * 60;

/**
 * Regra do merge. Aplica `prunedBefore` e, se passar de 400, sobe o corte até caber, mas **nunca acima de
 * `maxOn - 2 anos`** (`maxOn` = maior `on` da união): nenhuma revogação com menos de 2 anos é esquecida por causa de 400.
 * Se mesmo assim passar de 800 (só com mais de 800 revogações em menos de 2 anos), sobe o corte até 800: é o limite
 * que o parse aceita, para o merge continuar fechado. Determinístico, depende só do conjunto e de `prunedBefore`.
 */
export function capRevoked(list: readonly RevokedEntry[], prunedBefore: number): { revoked: RevokedEntry[]; prunedBefore: number } {
  const kept = list.filter((e) => e.on >= prunedBefore);
  if (kept.length <= REVOKED_MAX) return { revoked: sortRevoked(kept), prunedBefore };
  const newest = [...kept].sort((x, y) => y.on - x.on);
  // Os dois limites saem do conjunto inteiro (nunca um do resultado do outro): é o que mantém o merge associativo.
  const limit400 = Math.min(newest[REVOKED_MAX]!.on + 1, newest[0]!.on - TWO_YEARS_MIN);
  const limit800 = newest.length > UNIT_GEN_REVOKED_MAX ? newest[UNIT_GEN_REVOKED_MAX]!.on + 1 : 0;
  const cut = Math.max(prunedBefore, limit400, limit800);
  return { revoked: sortRevoked(kept.filter((e) => e.on >= cut)), prunedBefore: cut };
}

/** Maior `n`; no empate vence `on:false` (privacidade). */
export function mergeNames(a: UnitNames, b: UnitNames): UnitNames {
  if (a.n !== b.n) return a.n > b.n ? { ...a } : { ...b };
  return { on: a.on && b.on, n: a.n };
}

export function mergeUnitGen(a: UnitGenRecord, b: UnitGenRecord): UnitGenRecord {
  const capped = capRevoked(mergeRevoked(a.revoked, b.revoked), Math.max(a.prunedBefore, b.prunedBefore));
  return { gen: Math.max(a.gen, b.gen), ...capped, names: mergeNames(a.names, b.names) };
}

/**
 * Lado de quem grava (`addRevoked`, `cardAfterRevoking`): teto de 400, e só se esquecem entradas com mais de 2 anos.
 * Com 400 revogações em menos de 2 anos, lança `UnitRevokedLimitError`: a revogação nunca é esquecida antes disso.
 */
export function limitRevoked(list: readonly RevokedEntry[], prunedBefore: number, nowMin: number): { revoked: RevokedEntry[]; prunedBefore: number } {
  let cut = prunedBefore;
  let kept = list.filter((e) => e.on >= cut);
  if (kept.length > REVOKED_MAX) {
    const newest = [...kept].sort((x, y) => y.on - x.on);
    const thr = newest[REVOKED_MAX]!.on + 1;
    if (thr > nowMin - TWO_YEARS_MIN) throw new UnitRevokedLimitError();
    cut = Math.max(cut, thr);
    kept = kept.filter((e) => e.on >= cut);
  }
  return { revoked: sortRevoked(kept), prunedBefore: cut };
}

export function addRevoked(rec: UnitGenRecord, entries: readonly RevokedEntry[], nowMin: number): UnitGenRecord {
  return { ...rec, ...limitRevoked(mergeRevoked(rec.revoked, entries), rec.prunedBefore, nowMin) };
}

/** Todo `pkh` de `needle` está em `hay`. */
export const revokedCovers = (hay: readonly RevokedEntry[], needle: readonly RevokedEntry[]): boolean => {
  const set = new Set(hay.map((e) => e.pkh));
  return needle.every((e) => set.has(e.pkh));
};

/**
 * Regra 3 de 2.3: o cartão que veio do servidor só serve para girar ou publicar se tem `gen` >= ao `unit-gen`
 * sincronizado e `revoked` que contém o dele (só as entradas com `on >= prunedBefore`). Rollback dá false.
 */
export function cardIsCurrent(card: Pick<UnitCard, 'gen' | 'revoked'>, unitGen: UnitGenRecord | null): boolean {
  if (unitGen === null) return true;
  return card.gen >= unitGen.gen && revokedCovers(card.revoked, unitGen.revoked.filter((e) => e.on >= unitGen.prunedBefore));
}

/** Membros que podem receber K_u: em `members` e fora de `revoked` (A1). Devolve o membro completo. */
export function activeMembers(card: Pick<UnitCard, 'members' | 'revoked'>): UnitMember[] {
  const out = new Set(card.revoked.map((e) => e.pkh));
  return card.members.filter((m) => !out.has(m.pkh));
}

/**
 * Próximo cartão (geração `gen+1`): copia `revoked` e acrescenta os removidos, que também saem de `members`.
 * `UnitRevokedLimitError` se passar de 400 revogações com menos de 2 anos.
 */
export function cardAfterRevoking(card: UnitCard, memberIds: readonly string[], nowMin: number, nextKu: string): UnitCard {
  const gone = card.members.filter((m) => memberIds.includes(m.id));
  const { revoked } = limitRevoked(mergeRevoked(card.revoked, gone.map((m) => ({ pkh: m.pkh, on: nowMin }))), 0, nowMin);
  return { ...card, gen: card.gen + 1, ku: nextKu, members: card.members.filter((m) => !memberIds.includes(m.id)), revoked };
}
