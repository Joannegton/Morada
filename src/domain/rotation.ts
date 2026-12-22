import { isEpoch, isObject } from './sync-wire';
import { UUID_RE } from './uuid';

/**
 * Rotação da chave do condomínio em duas fases (docs/arquitetura-sync.md, 3.9 e 10.9): regras puras. Sem cripto, sem banco e
 * sem rede. Quem fala com o servidor e com o IndexedDB é `db/sync-rotation.ts`.
 */

export const ROTATION_PENDING_TEXT = 'Troca de chave pendente. Sincronização pausada.';
/** Recusa de quem mexeria na chave ou no código enquanto há troca preparada (PIN, aparelho novo, código de recuperação, sair, restaurar). */
export const ROTATION_BLOCKS_TEXT = 'Há uma troca de chave em andamento. Conclua ou cancele antes.';
export const ROTATION_NEW_CODE_TEXT = 'Código novo. Só vale quando a troca terminar.';
export const ROTATION_CANCEL_TEXT = 'O código novo anotado NÃO vale. Continue usando o código atual.';
export const ROTATION_LEAVE_TEXT = 'A chave nova será apagada deste aparelho. NÃO jogue fora o código novo: se a troca já valeu, ele é o único acesso.';
export const ROTATION_APPLIED_TEXT = 'Troca aplicada no servidor. Desbloqueie e conclua agora.';
export const ROTATION_REFUSED_TEXT = 'O servidor recusou a troca. Cancele a troca e tente de novo.';
export const ROTATION_CODE_IS_RECOVERY_TEXT = 'Este é o código de recuperação. Não digite aqui.';
export const ROTATION_UNREADABLE_TEXT = 'A troca de chave pendente não pode ser lida neste aparelho.';
export const ROTATION_DISCARD_UNREADABLE_WARNING = 'Se o servidor já aplicou essa troca, o código novo anotado é o único acesso ao condomínio. Só descarte se tiver certeza.';

/** Código `rotation` da CLI: 20 caracteres do alfabeto do servidor, com ou sem hífens e espaços. */
export function isCliCodeFormat(text: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(text.toUpperCase().replace(/[\s-]+/g, ''));
}

/** Qual código o servidor exige para trocar a chave: o de recuperação, ou (sem código cadastrado) o da CLI do administrador. */
export type ProofKind = 'recovery' | 'cli';

export const proofKind = (hasRecovery: boolean): ProofKind => (hasRecovery ? 'recovery' : 'cli');

export const proofLabel = (kind: ProofKind): string => (kind === 'recovery' ? 'Código de recuperação atual' : 'Código de autorização do administrador');

// ---------- falhas do servidor ----------

/** Falha HTTP já reduzida a status e código; `null` = sem resposta (rede, tempo esgotado, 5xx, resposta fora do formato). */
export interface HttpFailure {
  status: number;
  code: string;
}

export type PostOutcome =
  /** O servidor pode ter aplicado: repetir o MESMO corpo é seguro (idempotente). */
  | 'uncertain'
  /** `403 recovery_auth_required`: o código atual não confere. O pendente fica; digite outro. */
  | 'need-code'
  /** Não vai passar com este pendente (`409 key_mismatch`, `409 rotation_conflict`, 400): só resta cancelar. */
  | 'refused';

export function classifyPostFailure(f: HttpFailure | null): PostOutcome {
  if (f === null || f.status >= 500) return 'uncertain';
  if (f.status === 403 && f.code === 'recovery_auth_required') return 'need-code';
  return 'refused';
}

export type StatusOutcome = 'not-applied' | 'uncertain';

/** `GET /v1/rotation/:id`: só o 404 diz "não aplicada". Qualquer outra falha é dúvida. */
export function classifyStatusFailure(f: HttpFailure | null): StatusOutcome {
  return f !== null && f.status === 404 ? 'not-applied' : 'uncertain';
}

export type Probe = 'applied' | 'not-applied' | 'unknown';

/**
 * Pode descartar M′? Sem `postedAt` o POST nunca saiu (ele é gravado ANTES do primeiro envio), então descarta
 * sem consultar. Com `postedAt`, só o 404 do GET prova que o servidor não adotou M′.
 */
export function canDiscard(posted: boolean, probe: Probe | null): boolean {
  if (!posted) return true;
  return probe === 'not-applied';
}

// ---------- máquina de estados ----------

export type RotationPhase = 'idle' | 'prepared' | 'posting' | 'activating' | 'uncertain' | 'need-code' | 'refused' | 'done';

export type RotationEvent = 'prepare' | 'noted' | 'ok' | 'applied' | 'commit' | 'network' | 'wrong-code' | 'refuse' | 'retry' | 'code' | 'discard';

const TRANSITIONS: Record<RotationPhase, Partial<Record<RotationEvent, RotationPhase>>> = {
  idle: { prepare: 'prepared' },
  // Só depois do "Anotei" o POST sai.
  prepared: { noted: 'posting', discard: 'idle', applied: 'activating' },
  posting: { ok: 'activating', network: 'uncertain', 'wrong-code': 'need-code', refuse: 'refused', applied: 'activating', discard: 'idle' },
  uncertain: { retry: 'posting', applied: 'activating', discard: 'idle' },
  'need-code': { code: 'posting', applied: 'activating', discard: 'idle' },
  // Recusada: só o cancelamento (que consulta o servidor antes) ou, se ele diz que aplicou, a ativação.
  refused: { applied: 'activating', discard: 'idle' },
  activating: { commit: 'done' },
  done: {},
};

/** Próximo estado, ou `null` se o evento não vale neste estado. */
export function rotationStep(phase: RotationPhase, event: RotationEvent): RotationPhase | null {
  return TRANSITIONS[phase][event] ?? null;
}

// ---------- o que fica selado no pendente ----------

/** Conteúdo cifrado do `pending-rotation` (junto de M′): o código novo e o que vai ao servidor. Nunca o código atual. */
export interface SealedRotation {
  condoId: string;
  /** R′ formatado, para mostrar de novo a cada desbloqueio. */
  code: string;
  /** base64url do hash da prova de R′. */
  authHash: string;
  /** base64 do blob `AES-GCM(Kr′, {M′, condoId, apiOrigin})`. */
  blob: string;
  /** Havia código de recuperação quando a troca foi preparada (define o código atual que o servidor pede e o evento de auditoria). */
  hadRecovery: boolean;
}

const B64URL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CODE_RE = /^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/;

export function parseSealedRotation(raw: unknown): SealedRotation | null {
  if (!isObject(raw) || !Object.keys(raw).every((k) => ['condoId', 'code', 'authHash', 'blob', 'hadRecovery'].includes(k))) return null;
  const { condoId, code, authHash, blob, hadRecovery } = raw;
  if (typeof condoId !== 'string' || !UUID_RE.test(condoId)) return null;
  if (typeof code !== 'string' || !CODE_RE.test(code)) return null;
  if (typeof authHash !== 'string' || !B64URL_RE.test(authHash)) return null;
  if (typeof blob !== 'string' || blob.length > 700 || !B64_RE.test(blob)) return null;
  if (typeof hadRecovery !== 'boolean') return null;
  return { condoId, code, authHash, blob, hadRecovery };
}

export const isRotationId = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** Corpo de resposta do `POST /v1/rotation` e do `GET /v1/rotation/:id`: só o `epoch` interessa. */
export function parseRotationReply(body: unknown): { epoch: string } | null {
  return isObject(body) && isEpoch(body.epoch) ? { epoch: body.epoch } : null;
}

/** Texto de data para o `postedAt` (ISO com milissegundos). */
export const isPostedAt = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v));
