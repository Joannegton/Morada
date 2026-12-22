import type { AuthFailure, RemovedNotice, SuspendReason, Suspension } from './sync-config';
import { ROTATION_APPLIED_TEXT, ROTATION_PENDING_TEXT } from './rotation';
import { SYNC_PUSH_MAX_ITEMS } from './sync-wire';

/**
 * Regras puras do estado da sincronização: recuo, lotes de envio, suspensão por 401/403 e textos para o porteiro.
 */

// ---------- recuo ----------

export const BACKOFF_MIN_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

/** Espera depois de `failures` falhas seguidas: 5 s, 10 s, 20 s... até 5 min. */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BACKOFF_MIN_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

// ---------- lotes de envio ----------

/** Corpo máximo do servidor é 2 MiB; deixa folga para `{"changes":[...]}` e a variação do enquadramento. */
export const PUSH_BATCH_MAX_BYTES = 1_900_000;

export interface PushItem {
  rid: string;
  baseRev: number;
  /** base64 padrão. */
  blob: string;
  deleted?: boolean;
}

const jsonBytes = (item: PushItem): number => {
  // blob é ASCII; o resto é curto. Conta a serialização real.
  return JSON.stringify(item).length + 1;
};

/**
 * Divide em lotes de até 100 itens e `PUSH_BATCH_MAX_BYTES` de corpo. Mantém a ordem dada (quem chama põe as
 * assinaturas antes das encomendas). Um item sozinho que passe do teto vai num lote próprio (o transporte recusa).
 */
export function planBatches(items: readonly PushItem[], maxBytes = PUSH_BATCH_MAX_BYTES, maxItems = SYNC_PUSH_MAX_ITEMS): PushItem[][] {
  const batches: PushItem[][] = [];
  let cur: PushItem[] = [];
  let bytes = 32;
  for (const it of items) {
    const n = jsonBytes(it);
    if (cur.length > 0 && (cur.length >= maxItems || bytes + n > maxBytes)) {
      batches.push(cur);
      cur = [];
      bytes = 32;
    }
    cur.push(it);
    bytes += n;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

// ---------- 401/403 ----------

/** Tempo mínimo entre a primeira resposta 401/403 e a confirmação. */
export const AUTH_CONFIRM_MS = 60_000;

export type AuthDecision =
  /** Grava (ou mantém) esta suspensão e não apaga nada. */
  | { action: 'suspend'; suspension: Suspension }
  /** Mesma resposta, 60 s depois: limpa a configuração e mantém os dados. */
  | { action: 'confirm' };

const sameFailure = (a: AuthFailure, b: AuthFailure): boolean => a.status === b.status && a.code === b.code && a.reason === b.reason;

/**
 * Primeira resposta válida só suspende. A confirmação exige a mesma resposta pelo menos 60 s depois.
 * `revoked` com motivo `restore` só suspende (recadastro): nunca confirma nem limpa.
 */
export function decideAuth(current: Suspension | undefined, failure: AuthFailure, now: Date): AuthDecision {
  if (failure.code === 'revoked' && failure.reason === 'restore') {
    const since = current?.reason === 'restore' ? current.since : now.toISOString();
    return { action: 'suspend', suspension: { reason: 'restore', since, auth: failure } };
  }
  if (current?.reason === 'auth' && current.auth && sameFailure(current.auth, failure)) {
    const t = Date.parse(current.since);
    if (Number.isFinite(t) && now.getTime() - t >= AUTH_CONFIRM_MS) return { action: 'confirm' };
    return { action: 'suspend', suspension: current };
  }
  return { action: 'suspend', suspension: { reason: 'auth', since: now.toISOString(), auth: failure } };
}

/** Pode tentar de novo sozinha? Só a suspensão por 401/403 (para confirmar); as outras esperam uma ação. */
export const retriesAutomatically = (s: Suspension | undefined): boolean => s === undefined || s.reason === 'auth';

// ---------- textos ----------

const REVOKE_REASON_LABEL: Record<string, string> = {
  revoked: 'removido por outro aparelho',
  'key-rotated': 'troca de chave',
  left: 'saída do aparelho',
  'pairing-rejected': 'pareamento recusado',
  'pairing-expired': 'pareamento vencido',
  restore: 'restauração do servidor',
};

function shortDate(on: string | null): string {
  const m = on ? /^\d{4}-(\d{2})-(\d{2})$/.exec(on) : null;
  return m ? `${m[2]}/${m[1]}` : '';
}

/** "Removido em 12/03 (troca de chave). Confirme com o síndico antes de parear de novo." */
export function removedText(n: RemovedNotice): string {
  if (n.code === 'revoked') {
    const date = shortDate(n.on);
    const why = n.reason ? REVOKE_REASON_LABEL[n.reason] : undefined;
    const head = `Removido${date ? ` em ${date}` : ''}${why ? ` (${why})` : ''}.`;
    return `${head} Confirme com o síndico antes de parear de novo.`;
  }
  return 'Este aparelho não é mais reconhecido pelo servidor. Confirme com o síndico antes de parear de novo.';
}

const SUSPENSION_TEXT: Record<SuspendReason, string> = {
  auth: 'Sincronização suspensa: este aparelho pode ter sido removido. Tentando confirmar…',
  restore: 'Servidor restaurado. Peça o código de recadastro ao administrador.',
  jseq: 'Servidor restaurado com diário antigo. Avise o administrador.',
  'key-mismatch-epoch': 'Servidor restaurado de antes da troca de chave. Avise o administrador.',
  'key-mismatch': 'A chave do condomínio foi trocada. Confirme com o síndico antes de continuar.',
};

export const suspensionText = (s: Suspension): string => SUSPENSION_TEXT[s.reason];

export type SyncState = 'off' | 'idle' | 'syncing' | 'offline' | 'suspended' | 'error';

export interface SyncStatus {
  state: SyncState;
  /** Mudanças locais ainda não enviadas. */
  pending: number;
  suspicious: number;
  suspension?: Suspension;
  lastSyncAt?: string;
  /** Retenção reduzida por outro aparelho, em carência. */
  retentionInGrace?: boolean;
  /** Última execução apurou o servidor restaurado e está reenviando N registros. */
  resending?: number;
  /** Registros que o servidor recusou (cota ou tamanho), contados à parte dos suspeitos. */
  refused?: number;
  /** Falha que não é falta de conexão. */
  error?: 'resync-loop';
  /** Há troca de chave preparada (ID-040): o motor só consulta o servidor, não puxa nem envia. */
  rotationPending?: true;
  /** A sondagem da troca pendente recebeu 200: o servidor já adotou M′. Falta concluir no aparelho (precisa do PIN). */
  rotationApplied?: true;
}

export function statusText(s: SyncStatus): string {
  if (s.rotationPending && s.state !== 'suspended' && s.state !== 'off') return s.rotationApplied ? ROTATION_APPLIED_TEXT : ROTATION_PENDING_TEXT;
  switch (s.state) {
    case 'off':
      return 'Sincronização desligada.';
    case 'syncing':
      return 'Sincronizando…';
    case 'offline':
      return s.pending > 0 ? `Sem conexão. ${s.pending} mudança(s) para enviar.` : 'Sem conexão com o servidor.';
    case 'suspended':
      return s.suspension ? suspensionText(s.suspension) : 'Sincronização suspensa.';
    case 'error':
      return s.error === 'resync-loop' ? 'O servidor mudou várias vezes seguidas. Tentaremos de novo mais tarde.' : 'Não foi possível sincronizar. Tentaremos de novo.';
    default:
      return s.pending > 0 ? `${s.pending} mudança(s) para enviar.` : 'Tudo sincronizado.';
  }
}
