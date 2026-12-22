import { foldText, parseBlockUnit, periodStart, type HistoryFilter } from '../../src/domain/history-filter';
import { normalizeUnit } from '../../src/domain/packages';
import type { PackageRecord } from '../../src/domain/types';

/** Implementação ingênua e independente do filtro do Histórico (sem índice), usada como oráculo nos testes. */
export function filterHistoryOracle(packages: PackageRecord[], filter: HistoryFilter, now: Date = new Date()): PackageRecord[] {
  const since = periodStart(filter.period ?? 'tudo', now);
  const q = foldText(filter.query);
  const qUnit = normalizeUnit(q);
  const qBlockUnit = parseBlockUnit(q);
  const kept = packages.filter((p) => {
    if (since !== null && !(Date.parse(p.receivedAt) >= since)) return false;
    if (filter.status && p.status !== filter.status) return false;
    if (filter.block && p.block !== filter.block) return false;
    if (!q) return true;
    if (qBlockUnit && p.block === qBlockUnit.block && p.unit === qBlockUnit.unit) return true;
    return (
      foldText(p.code).includes(q) ||
      (qUnit !== '' && p.unit === qUnit) ||
      foldText(p.recipientName).includes(q) ||
      foldText(p.pickedUpBy ?? '').includes(q)
    );
  });
  // Data inválida conta como a mais antiga; empate desempata por id.
  const time = (p: PackageRecord): number => {
    const t = Date.parse(p.receivedAt);
    return Number.isNaN(t) ? -Infinity : t;
  };
  return kept.sort((a, b) => {
    const ta = time(a);
    const tb = time(b);
    if (ta === tb) return a.id.localeCompare(b.id);
    return ta < tb ? 1 : -1;
  });
}
