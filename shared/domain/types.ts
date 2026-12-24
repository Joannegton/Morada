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

export type EventAction = 'recebido' | 'apto_alterado' | 'entregue' | 'devolvido' | 'cancelado' | 'reparo' | 'aviso';

/** Detalhe do evento gravado pelo Reparar quando a assinatura da entrega estava ilegível e foi apagada. */
export const SIGNATURE_LOST_DETAIL = 'assinatura perdida (reparo)';
/** Texto exato do evento 'reparo' que permite uma entrega sem assinatura (mesmo valor, usado pelo sync). */
export const REPAIR_SIGNATURE_DETAIL = SIGNATURE_LOST_DETAIL;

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
  /** Assinaturas de baixas concorrentes que perderam o merge (sincronização). Ordenado, sem repetição. */
  extraSignatureIds?: string[];
  /** SHA-256 (hex, 64) do PNG de cada assinatura (id -> hash), calculado fora do domínio. Obrigatório no envelope de sync. */
  signatureHashes?: Record<string, string>;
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
  /**
   * Identidade da versão dos ajustes do condomínio (retenção, trava, lista de aptos) para a sincronização:
   * quando foi editada e por qual aparelho (ausente = este aparelho). Sem sincronização, não é usada.
   */
  condoUpdatedAt?: string;
  condoDeviceId?: string;
}

export const DEFAULT_SETTINGS: Settings = {
  retentionDays: 180,
  lastBlock: '',
  lastOperator: '',
  autoLockMinutes: 5,
};

/** Piso da retenção compartilhada entre aparelhos (dias). */
export const MIN_SYNC_RETENTION_DAYS = 30;

/** Ajustes do condomínio que sincronizam (os do aparelho ficam em Settings). */
export interface CondoSettings {
  retentionDays: number;
  autoLockMinutes: number;
  /** "BLOCO|APTO". Ausente = sem lista. */
  unitList?: string[];
  updatedAt: string;
}

/** Evento de auditoria da sincronização: imutável, expurgado com mais de 365 dias. */
export interface AuditEvent {
  type: string;
  at: string;
  by: string;
  deviceLabel: string;
  targetLabel?: string;
  /** Aparelho que agiu e aparelho alvo (uuid): o que casa o evento cifrado com o do servidor (4.9). */
  actorDeviceId?: string;
  targetDeviceId?: string;
}
