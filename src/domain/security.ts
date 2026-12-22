import { fromBase64 } from './base64url';
import { isCount, isObject } from './sync-wire';
import { UUID_RE } from './uuid';
import type { AuditEvent } from './types';

/**
 * Aparelhos e eventos de segurança (docs/arquitetura-sync.md, 3.8, 4.9 e 7): leitura estrita das respostas, textos para o
 * porteiro e o pareamento entre o evento do servidor e a auditoria cifrada dos aparelhos. Sem cripto e sem rede.
 */

// ---------- aparelhos ----------

export interface ListedDevice {
  id: string;
  /** Rótulo cifrado (iv + texto + tag), ainda fechado. */
  labelBlob: Uint8Array<ArrayBuffer> | null;
  pending: boolean;
  createdOn: string;
  lastSeenOn: string;
  revokedOn?: string;
  revokedReason?: string;
  self: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REASON_RE = /^[a-z][a-z-]{0,31}$/;

/** `GET /v1/devices`: a lista e se o condomínio tem código de recuperação (quem sabe é o servidor). */
export function parseDevices(body: unknown): { devices: ListedDevice[]; hasRecovery: boolean } | null {
  if (!isObject(body) || !Array.isArray(body.devices) || body.devices.length > 200 || typeof body.hasRecovery !== 'boolean') return null;
  const out: ListedDevice[] = [];
  for (const d of body.devices as unknown[]) {
    if (!isObject(d) || typeof d.id !== 'string' || !UUID_RE.test(d.id) || typeof d.pending !== 'boolean' || typeof d.self !== 'boolean') return null;
    if (typeof d.createdOn !== 'string' || !DATE_RE.test(d.createdOn) || typeof d.lastSeenOn !== 'string' || !DATE_RE.test(d.lastSeenOn)) return null;
    let labelBlob: Uint8Array<ArrayBuffer> | null = null;
    if (d.label !== null && d.label !== undefined) {
      labelBlob = typeof d.label === 'string' ? fromBase64(d.label) : null;
      if (labelBlob === null || labelBlob.length > 600) return null;
    }
    const item: ListedDevice = { id: d.id, labelBlob, pending: d.pending, createdOn: d.createdOn, lastSeenOn: d.lastSeenOn, self: d.self };
    if (d.revokedOn !== undefined) {
      if (typeof d.revokedOn !== 'string' || !DATE_RE.test(d.revokedOn) || typeof d.revokedReason !== 'string' || !REASON_RE.test(d.revokedReason)) return null;
      item.revokedOn = d.revokedOn;
      item.revokedReason = d.revokedReason;
    }
    out.push(item);
  }
  return { devices: out, hasRecovery: body.hasRecovery };
}

const dayMonth = (on: string | undefined): string => {
  const m = on ? /^\d{4}-(\d{2})-(\d{2})$/.exec(on) : null;
  return m ? `${m[2]}/${m[1]}` : '';
};

/** Motivo da remoção, em poucas palavras. */
export const REVOKE_REASON_TEXT: Record<string, string> = {
  revoked: 'removido por outro aparelho',
  'key-rotated': 'troca de chave',
  left: 'saída do aparelho',
  'pairing-rejected': 'pareamento recusado',
  'pairing-expired': 'pareamento vencido',
  restore: 'restauração do servidor',
};

/** "Aparelho a1b2" quando o rótulo cifrado não existe ou não abre. */
export const defaultDeviceLabel = (deviceId: string): string => `Aparelho ${deviceId.slice(0, 4)}`;

/** Linha de estado do aparelho: ativo, aguardando confirmação ou removido (com data e motivo). */
export function deviceStatusText(d: Pick<ListedDevice, 'pending' | 'revokedOn' | 'revokedReason' | 'createdOn' | 'self'>): string {
  if (d.revokedOn) {
    const why = d.revokedReason ? REVOKE_REASON_TEXT[d.revokedReason] : undefined;
    return `Removido em ${dayMonth(d.revokedOn)}${why ? ` (${why})` : ''}`;
  }
  if (d.pending) return 'Aguardando confirmação';
  return `Ativo desde ${dayMonth(d.createdOn)}`;
}

// ---------- eventos do servidor ----------

export interface SecurityEvent {
  id: number;
  type: string;
  viaRecovery: boolean;
  actorDevice: string | null;
  targetDevice: string | null;
  on: string;
}

/** Eventos por resposta do servidor (`GET /v1/security-events`, mais novos primeiro). */
export const SECURITY_EVENTS_PAGE = 200;
const TYPE_RE = /^[a-z][a-z-]{0,31}$/;
const uuidOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && UUID_RE.test(v));

export function parseSecurityEvents(body: unknown): SecurityEvent[] | null {
  if (!isObject(body) || !Array.isArray(body.events) || body.events.length > SECURITY_EVENTS_PAGE) return null;
  const out: SecurityEvent[] = [];
  for (const e of body.events as unknown[]) {
    if (!isObject(e) || !isCount(e.id) || typeof e.type !== 'string' || !TYPE_RE.test(e.type) || typeof e.viaRecovery !== 'boolean') return null;
    if (!uuidOrNull(e.actorDevice) || !uuidOrNull(e.targetDevice) || typeof e.on !== 'string' || !DATE_RE.test(e.on)) return null;
    out.push({ id: e.id, type: e.type, viaRecovery: e.viaRecovery, actorDevice: e.actorDevice, targetDevice: e.targetDevice, on: e.on });
  }
  return out;
}

const EVENT_TEXT: Record<string, string> = {
  'device-added': 'Aparelho adicionado',
  'device-revoked': 'Aparelho removido',
  'device-left': 'Aparelho saiu',
  'pairing-rejected': 'Pareamento recusado',
  'pairing-expired': 'Pareamento vencido',
  'recovery-created': 'Código de recuperação criado',
  'recovery-changed': 'Código de recuperação trocado',
  'recovery-used': 'Código de recuperação usado',
  'recovery-opened': 'Código de recuperação consultado',
  'recovery-reset': 'Código de recuperação reaberto pelo administrador',
  'key-rotated': 'Chave do condomínio trocada',
  'condo-reenrolled': 'Servidor restaurado: aparelho recadastrado',
  'restore-applied': 'Servidor restaurado de um backup',
};

export const eventText = (type: string): string => EVENT_TEXT[type] ?? 'Evento de segurança';

// ---------- par cifrado (auditoria) ----------

/**
 * O aparelho que age grava um evento cifrado do mesmo tipo (4.9). Estes são os eventos do servidor para os quais algum
 * aparelho com o cofre aberto escreve o par. Ficam de fora os que o servidor ou o administrador geram sozinhos
 * (saída, recusa, vencimento, CLI, restauração, o cadastro do criador) e o aparelho que entra com o código, que ainda não tem cofre.
 */
export function expectsAuditPair(e: SecurityEvent): boolean {
  switch (e.type) {
    case 'device-added':
      // O criador do condomínio se adiciona sozinho (ator = alvo) e ainda não tem o que auditar; o pareamento sim.
      return !e.viaRecovery && e.actorDevice !== e.targetDevice;
    case 'device-revoked':
      // Rotação também grava `device-revoked` com `via_recovery`, mas com o aparelho que age; a revogação pelo código não tem ator.
      return !e.viaRecovery || e.actorDevice === null;
    case 'recovery-created':
    case 'recovery-changed':
    // A rotação (ID-040) é feita por um aparelho com o cofre aberto, que grava o par (o evento do servidor sai sozinho).
    case 'key-rotated':
      return true;
    default:
      return false;
  }
}

export interface PairedEvent {
  event: SecurityEvent;
  /** Auditoria cifrada que acompanha o evento. */
  audit: AuditEvent | null;
  /** O servidor registrou, mas nenhum aparelho deixou o registro cifrado. */
  unpaired: boolean;
  /** O evento quebra uma regra que o servidor deveria cumprir (texto para o porteiro), ou null. */
  suspicious: string | null;
}

export interface SecurityReport {
  /** Mais novos primeiro. */
  items: PairedEvent[];
  /** Registros dos aparelhos (tipos que têm evento no servidor) sem o evento correspondente. */
  orphans: AuditEvent[];
}

const DAY_MS = 86_400_000;
const AUDITED = new Set(['device-added', 'device-revoked', 'recovery-created', 'recovery-changed', 'key-rotated']);

export const SUSPICIOUS_TEXT = 'Evento fora do padrão. Avise o síndico.';
export const OPENED_UNUSED_TEXT = 'Código consultado e não usado. Avise o síndico.';

/**
 * Regras que o servidor cumpre e que um servidor adulterado, sem assinatura por aparelho, pode quebrar (2.6):
 * - `recovery-opened` (o código entregou M sem consumir) precisa de um `recovery-used` no mesmo dia;
 * - `device-added` por código precisa de um `recovery-used` com o mesmo alvo;
 * - ator = alvo só no primeiro evento do condomínio ou em `condo-reenrolled` (só vale com a lista completa);
 * - `device-revoked` por código e com ator (rotação) precisa de um `key-rotated` no mesmo dia.
 * Elas pegam o disfarce mais simples. Quem controla o servidor ainda pode forjar eventos coerentes com elas.
 */
function suspiciousReason(e: SecurityEvent, all: readonly SecurityEvent[], first: number | null): string | null {
  if (e.type === 'recovery-opened') {
    // Quem abre o código (e vê M) normalmente o usa em seguida: um `recovery-used` no mesmo dia (ou no dia seguinte, por fuso).
    const day = Date.parse(`${e.on}T00:00:00.000Z`);
    const used = all.some((x) => x.type === 'recovery-used' && Date.parse(`${x.on}T00:00:00.000Z`) - day >= 0 && Date.parse(`${x.on}T00:00:00.000Z`) - day <= DAY_MS);
    return used ? null : OPENED_UNUSED_TEXT;
  }
  if (e.type === 'device-added') {
    if (e.viaRecovery) return all.some((x) => x.type === 'recovery-used' && x.targetDevice === e.targetDevice) ? null : SUSPICIOUS_TEXT;
    if (e.actorDevice === e.targetDevice && first !== null && e.id !== first) return SUSPICIOUS_TEXT;
  }
  if (e.type === 'device-revoked' && e.viaRecovery && e.actorDevice !== null) {
    return all.some((x) => x.type === 'key-rotated' && x.on === e.on) ? null : SUSPICIOUS_TEXT;
  }
  return null;
}

/** O evento e a auditoria falam dos mesmos aparelhos? O que o evento deixa em branco (ator nulo, no código) não conta. */
function sameDevices(e: SecurityEvent, a: AuditEvent): boolean {
  if (a.actorDeviceId && e.actorDevice && a.actorDeviceId !== e.actorDevice) return false;
  if (a.targetDeviceId && e.targetDevice && a.targetDeviceId !== e.targetDevice) return false;
  return true;
}

/**
 * Casa cada evento do servidor com uma auditoria cifrada do mesmo tipo, dos mesmos aparelhos (quando a auditoria os
 * traz) e do mesmo dia (±1 dia, por causa do fuso). Cada auditoria serve a um evento só. Evento que deveria ter par e
 * não tem sai com `unpaired`; auditoria sem evento (de tipo que o servidor registra) vira `orphans`. `complete` diz se
 * a lista traz o histórico inteiro (sem isso, não se afirma "primeiro evento" nem "auditoria sem evento").
 */
export function pairSecurityEvents(events: readonly SecurityEvent[], audits: readonly AuditEvent[], opts: { complete?: boolean; now?: number; knownDevices?: ReadonlySet<string> } = {}): SecurityReport {
  const complete = opts.complete ?? true;
  const now = opts.now ?? Date.now();
  const free = [...audits].sort((a, b) => (a.at < b.at ? -1 : 1));
  const sorted = [...events].sort((a, b) => a.id - b.id);
  const first = complete && sorted.length > 0 ? sorted[0]!.id : null;
  const items: PairedEvent[] = [];
  for (const event of sorted) {
    const day = Date.parse(`${event.on}T00:00:00.000Z`);
    let audit: AuditEvent | null = null;
    if (expectsAuditPair(event)) {
      const i = free.findIndex((a) => a.type === event.type && sameDevices(event, a) && Math.abs(Date.parse(a.at) - (day + DAY_MS / 2)) <= DAY_MS * 1.5);
      if (i >= 0) audit = free.splice(i, 1)[0]!;
    }
    items.push({ event, audit, unpaired: audit === null && expectsAuditPair(event), suspicious: suspiciousReason(event, sorted, first) });
  }
  // Só auditoria de aparelho do próprio condomínio (e que diz quem agiu) pode ser "sem evento"; sem a lista, não se afirma nada.
  const known = opts.knownDevices;
  const orphans = complete && known ? free.filter((a) => AUDITED.has(a.type) && now - Date.parse(a.at) <= 365 * DAY_MS && a.actorDeviceId !== undefined && known.has(a.actorDeviceId)) : [];
  return { items: items.reverse(), orphans };
}

export { dayMonth };
