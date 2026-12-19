import type { PackageRecord } from './types';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface DuplicateGroup {
  code: string;
  /** Pendentes com a mesma etiqueta, da mais antiga para a mais nova. */
  packages: PackageRecord[];
  /** Sugestão de "Cancelar a repetida": a de maior receivedAt (empate: maior id). */
  suggestedCancelId: string;
}

/** Mesma etiqueta recebida em dois aparelhos: agrupa as pendentes por código (seção 5.4). */
export function findPendingDuplicates(packages: readonly PackageRecord[]): DuplicateGroup[] {
  const byCode = new Map<string, PackageRecord[]>();
  for (const p of packages) {
    if (p.status !== 'aguardando') continue;
    const list = byCode.get(p.code);
    if (list) list.push(p);
    else byCode.set(p.code, [p]);
  }
  const out: DuplicateGroup[] = [];
  for (const [code, list] of byCode) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => cmp(a.receivedAt, b.receivedAt) || cmp(a.id, b.id));
    out.push({ code, packages: sorted, suggestedCancelId: sorted[sorted.length - 1]!.id });
  }
  return out.sort((a, b) => cmp(a.code, b.code));
}
