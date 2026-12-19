export type Carrier = 'mercado_livre' | 'correios' | 'outra';

export const CARRIER_LABEL: Record<Carrier, string> = {
  mercado_livre: 'Mercado Livre',
  correios: 'Correios',
  outra: 'Outra',
};

export type PackageStatus = 'aguardando' | 'entregue' | 'devolvido' | 'cancelado';

export const STATUS_LABEL: Record<PackageStatus, string> = {
  aguardando: 'Na portaria',
  entregue: 'Entregue',
  devolvido: 'Devolvido',
  cancelado: 'Cancelado',
};

export type EventAction = 'recebido' | 'apto_alterado' | 'entregue' | 'devolvido' | 'cancelado' | 'reparo';

/** Detalhe do evento gravado pelo Reparar quando a assinatura da entrega estava ilegível e foi apagada. */
export const SIGNATURE_LOST_DETAIL = 'assinatura perdida (reparo)';

/** Trilha de auditoria: toda mudança fica registrada com data e porteiro(a). */
export interface PackageEvent {
  at: string;
  by: string;
  action: EventAction;
  detail?: string;
}

export interface PackageRecord {
  id: string;
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipientName: string;
  status: PackageStatus;
  receivedAt: string;
  receivedBy: string;
  deliveredAt?: string;
  deliveredBy?: string;
  pickedUpBy?: string;
  signatureId?: string;
  closedReason?: string;
  events: PackageEvent[];
}

export interface Settings {
  retentionDays: number;
  lastBlock: string;
  lastOperator: string;
  autoLockMinutes: number;
  /** Quando o último backup foi baixado (ISO). Ausente = nunca. */
  lastBackupAt?: string;
  /** Aptos válidos do condomínio, como "BLOCO|APTO" (só números, nenhum dado de morador). Ausente = sem lista. */
  unitList?: string[];
}

export const DEFAULT_SETTINGS: Settings = {
  retentionDays: 180,
  lastBlock: '',
  lastOperator: '',
  autoLockMinutes: 5,
};
