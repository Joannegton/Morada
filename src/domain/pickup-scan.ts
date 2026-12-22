import { unitKey } from './packages';
import type { PackageRecord } from './types';

/** Estado da tela Retirar no momento da leitura. */
export interface PickupScanState {
  /** Apto aberto na tela (null = nenhum). */
  target: { block: string; unit: string } | null;
  /** Nome digitado (trocar de apto sozinho o perderia). */
  name: string;
  /** Há assinatura desenhada. */
  hasSignature: boolean;
  /** Pacotes já conferidos neste apto. */
  checkedCount: number;
}

export type PickupScanAction =
  /** Etiqueta inválida ou que não está aguardando retirada. */
  | { kind: 'not-pending' }
  /** Abre o apto da etiqueta (nada aberto, ou apto aberto ainda sem nome/assinatura). */
  | { kind: 'open'; block: string; unit: string }
  /** Etiqueta do apto aberto: marca esse pacote como conferido. */
  | { kind: 'confirm'; id: string }
  /** Etiqueta de outro apto com trabalho em andamento: só avisa. */
  | { kind: 'other-unit'; block: string; unit: string };

/** Decide o que fazer com uma etiqueta lida em Retirar. `found` é a encomenda aguardando com esse código, se houver. */
export function decidePickupScan(
  state: PickupScanState,
  found: Pick<PackageRecord, 'id' | 'block' | 'unit'> | undefined,
): PickupScanAction {
  if (!found) return { kind: 'not-pending' };
  const { block, unit } = found;
  if (!state.target) return { kind: 'open', block, unit };
  if (unitKey(state.target.block, state.target.unit) === unitKey(block, unit)) return { kind: 'confirm', id: found.id };
  const hasEntry = state.name.trim() !== '' || state.hasSignature || state.checkedCount > 0;
  if (hasEntry) return { kind: 'other-unit', block, unit };
  return { kind: 'open', block, unit };
}
