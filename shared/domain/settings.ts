import { UserError } from '../errors.ts';
import { cleanText, LIMITS, normalizeBlock } from './packages.ts';
import { normalizeUnitKeys } from './unit-list.ts';
import { DEFAULT_SETTINGS, type Settings } from './types.ts';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
import { UUID_RE } from './uuid.ts';
const MAX_FUTURE_MS = 365 * 24 * 3600 * 1000;

const intInRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * Valida ajustes vindos de fora (backup ou banco).
 * strict: valor inválido lança UserError. lenient: valor inválido vira o padrão daquele campo.
 * Campos ausentes viram o padrão; campos desconhecidos são descartados.
 */
export function parseSettings(raw: unknown, mode: 'strict' | 'lenient'): Settings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    if (mode === 'strict') throw new UserError('Ajustes inválidos.');
    return { ...DEFAULT_SETTINGS };
  }
  const r: Record<string, unknown> = { ...raw };

  /** Valor inválido: padrão (lenient) ou erro (strict). */
  const invalid = (field: keyof Settings): undefined => {
    if (mode === 'strict') throw new UserError(`Ajuste inválido: ${field}.`);
    return undefined;
  };

  const int = (field: 'retentionDays' | 'autoLockMinutes', min: number, max: number): number => {
    const v = r[field];
    if (intInRange(v, min, max)) return v;
    if (v !== undefined) invalid(field);
    return DEFAULT_SETTINGS[field];
  };

  const text = (field: 'lastBlock' | 'lastOperator', clean: (s: string) => string): string => {
    const v = r[field];
    if (typeof v === 'string') return clean(v);
    if (v !== undefined) invalid(field);
    return DEFAULT_SETTINGS[field];
  };

  /** Data ISO válida e não além de 1 ano no futuro; ausente fica de fora do objeto. */
  const backupAt = (): string | undefined => {
    const v = r.lastBackupAt;
    if (v === undefined) return undefined;
    // Limite antes de interpretar (Date.parse aceita texto entre parênteses de qualquer tamanho)
    // e devolve sempre a forma ISO normalizada, nunca o texto original do arquivo.
    if (typeof v === 'string' && v.length <= 40) {
      const t = Date.parse(v);
      if (Number.isFinite(t) && t <= Date.now() + MAX_FUTURE_MS) return new Date(t).toISOString();
    }
    return invalid('lastBackupAt');
  };
  const lastBackupAt = backupAt();

  /** Lista de aptos: ausente ou vazia fica de fora; presente é validada e sempre devolvida normalizada. */
  const unitList = (): string[] | undefined => {
    const v = r.unitList;
    if (v === undefined) return undefined;
    const keys = normalizeUnitKeys(v);
    if (keys === null) return invalid('unitList');
    return keys.length > 0 ? keys : undefined;
  };
  const units = unitList();

  /** Identidade da versão sincronizada: data ISO canônica e UUID; inválida é descartada (o aparelho vira "nunca editado"). */
  const condoAt =
    typeof r.condoUpdatedAt === 'string' && ISO_RE.test(r.condoUpdatedAt) && Number.isFinite(Date.parse(r.condoUpdatedAt))
      ? r.condoUpdatedAt
      : undefined;
  const condoBy = condoAt !== undefined && typeof r.condoDeviceId === 'string' && UUID_RE.test(r.condoDeviceId) ? r.condoDeviceId : undefined;

  return {
    ...(condoAt !== undefined && { condoUpdatedAt: condoAt }),
    ...(condoBy !== undefined && { condoDeviceId: condoBy }),
    ...(lastBackupAt !== undefined && { lastBackupAt }),
    ...(units !== undefined && { unitList: units }),
    retentionDays: int('retentionDays', 1, 3650),
    autoLockMinutes: int('autoLockMinutes', 1, 60),
    lastBlock: text('lastBlock', normalizeBlock),
    lastOperator: text('lastOperator', (s) => cleanText(s, LIMITS.operator)),
  };
}
