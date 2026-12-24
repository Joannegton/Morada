import type { EventAction } from './types.ts';

/** Texto da trilha de auditoria; o Record obriga a cobrir toda ação nova. */
export const EVENT_LABEL: Record<EventAction, string> = {
  recebido: 'Recebida',
  apto_alterado: 'Apto corrigido',
  entregue: 'Entregue',
  devolvido: 'Devolvida',
  cancelado: 'Cancelada',
  reparo: 'Reparo',
  aviso: 'Aviso ao morador',
};
