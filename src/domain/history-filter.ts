import { normalizeBlock, normalizeUnit } from './packages';
import type { PackageRecord, PackageStatus } from './types';

export interface HistoryFilter {
  query: string;
  status: PackageStatus | '';
  /** Bloco exato (já normalizado). Vazio = todos. */
  block: string;
}

/** Caixa alta, sem acentos e com espaços juntos, para comparar texto. */
export function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** "B 302" ou "B-302" -> bloco B, apto 302. Outros textos retornam null. */
export function parseBlockUnit(query: string): { block: string; unit: string } | null {
  const m = foldText(query).match(/^([0-9A-Z]{1,10})(?: *- *| +)([0-9A-Z]{1,10})$/);
  if (!m) return null;
  return { block: normalizeBlock(m[1] ?? ''), unit: normalizeUnit(m[2] ?? '') };
}

/** Blocos que existem nos registros, em ordem. */
export function listBlocks(packages: Pick<PackageRecord, 'block'>[]): string[] {
  return [...new Set(packages.map((p) => p.block).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'pt-BR', { numeric: true }),
  );
}

export function filterHistory(packages: PackageRecord[], filter: HistoryFilter): PackageRecord[] {
  const q = foldText(filter.query);
  const qUnit = normalizeUnit(q);
  const qBlockUnit = parseBlockUnit(q);
  return packages.filter((p) => {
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
}
