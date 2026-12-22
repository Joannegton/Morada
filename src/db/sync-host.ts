import type { ContactRecord } from '../domain/contacts';
import type { AuditEvent, PackageRecord, Settings } from '../domain/types';
import type { WriteTx, StoreName } from './atomic';
import type { Db } from './database';

/**
 * O que a Session entrega ao motor de sincronização, só dentro de `session.runSync`: tudo roda na seção crítica
 * (fila de escrita + trava entre abas + conferência do cofre), então o que o motor lê não muda até ele gravar.
 */
export interface SyncHost {
  db: Db;
  dataKey: CryptoKey;
  ridKey: CryptoKey;
  /** Transação atômica com a conferência do cabeçalho do cofre. `fill` é síncrono. */
  write(stores: StoreName[], fill: (tx: WriteTx, add: (op: Promise<unknown>) => void) => void): Promise<void>;
  packages(): Promise<PackageRecord[]>;
  /** Telefones legíveis (os ilegíveis ficam de fora). */
  contacts(): Promise<ContactRecord[]>;
  settings(): Promise<Settings>;
  /** Os ajustes gravados não decifram: o motor não os sobrescreve. */
  settingsUnreadable(): boolean;
  audits(): Promise<Map<string, AuditEvent>>;
  setSyncEnabled(on: boolean): void;
  /** A sessão foi encerrada (bloqueio): o motor para sem gravar. */
  isDisposed(): boolean;
  /** Atualiza a memória da sessão (encomendas e ajustes) e avisa a tela. */
  afterApply(): Promise<void>;
}
