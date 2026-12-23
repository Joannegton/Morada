import type { PackageRecord } from './types.ts';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface DuplicateGroup {
  code: string;
  /** Pendentes com a mesma etiqueta, da mais antiga para a mais nova. */
  packages: PackageRecord[];
  /** As pendentes são do mesmo apartamento? Só então há sugestão (aptos diferentes: o porteiro é quem sabe). */
  sameUnit: boolean;
  /** Sugestão: a de maior receivedAt (empate: maior id). `null` quando os aptos são diferentes. */
  suggestedCancelId: string | null;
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
    const first = sorted[0]!;
    const sameUnit = sorted.every((p) => p.block === first.block && p.unit === first.unit);
    out.push({ code, packages: sorted, sameUnit, suggestedCancelId: sameUnit ? sorted[sorted.length - 1]!.id : null });
  }
  return out.sort((a, b) => cmp(a.code, b.code));
}
