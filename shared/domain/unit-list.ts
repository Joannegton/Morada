import { UserError } from '../errors.ts';
import { LIMITS, normalizeBlock, normalizeUnit, unitKey } from './packages.ts';

export const MAX_UNITS = 2000;
/** Texto colado maior que isso é recusado antes de qualquer processamento. */
export const MAX_UNIT_LIST_TEXT = 60_000;
const MAX_IGNORED_SHOWN = 30;
const IGNORED_PREVIEW = 30;

export interface IgnoredLine {
  /** Número da linha no texto colado (começa em 1). */
  line: number;
  /** Prévia limpa (sem controle/bidi, cortada); só para exibir. */
  text: string;
}

export interface ParsedUnitList {
  /** Chaves "BLOCO|APTO" normalizadas, sem repetição, na ordem de entrada. */
  keys: string[];
  /** Linhas não vazias que não foram entendidas (até 30 mostradas). */
  ignored: IgnoredLine[];
  ignoredCount: number;
}

// "101", "A-101", "A 101", "A/101", "A.101": uma ou duas partes alfanuméricas.
const LINE = /^([A-Za-z0-9]+)(?:[ \t]*[-/.][ \t]*|[ \t]+)([A-Za-z0-9]+)$|^([A-Za-z0-9]+)$/;

const preview = (s: string) =>
  s
    .replace(/[^\x20-\x7e\u00a1-\u024f]/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, IGNORED_PREVIEW);

/** Lê o texto colado: um apto por linha, bloco opcional. Linhas vazias são puladas; inválidas são informadas. */
export function parseUnitList(text: string): ParsedUnitList {
  if (typeof text !== 'string' || text.length > MAX_UNIT_LIST_TEXT) {
    throw new UserError('Texto grande demais. Cole no máximo 2.000 apartamentos.');
  }
  const seen = new Set<string>();
  const keys: string[] = [];
  const ignored: IgnoredLine[] = [];
  let ignoredCount = 0;
  text.split(/\r\n|\r|\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const m = LINE.exec(line);
    const blockRaw = m?.[3] === undefined ? m?.[1] : undefined;
    const unitRaw = m?.[3] ?? m?.[2];
    const block = blockRaw ? normalizeBlock(blockRaw) : '';
    const unit = unitRaw ? normalizeUnit(unitRaw) : '';
    // Partes maiores que o limite seriam cortadas em silêncio: melhor recusar a linha.
    const tooLong = (blockRaw?.length ?? 0) > LIMITS.block || (unitRaw?.length ?? 0) > LIMITS.unit;
    if (!m || !unit || tooLong) {
      ignoredCount++;
      if (ignored.length < MAX_IGNORED_SHOWN) ignored.push({ line: i + 1, text: preview(raw) });
      return;
    }
    const key = unitKey(block, unit);
    if (seen.has(key)) return;
    seen.add(key);
    keys.push(key);
    if (keys.length > MAX_UNITS) throw new UserError('Lista com mais de 2.000 apartamentos.');
  });
  return { keys, ignored, ignoredCount };
}

/** Valida chaves já guardadas: devolve as normalizadas, sem repetição, ou null se algo estiver inválido. */
export function normalizeUnitKeys(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_UNITS) return null;
  const out = new Set<string>();
  for (const k of raw) {
    if (typeof k !== 'string' || k.length > LIMITS.block + LIMITS.unit + 1) return null;
    const bar = k.indexOf('|');
    if (bar < 0) return null;
    const block = normalizeBlock(k.slice(0, bar));
    const unit = normalizeUnit(k.slice(bar + 1));
    if (!unit) return null;
    out.add(unitKey(block, unit));
  }
  return [...out];
}

/** O apto (com bloco) consta na lista? Lista vazia nunca é consultada: quem chama trata "sem lista". */
export function isUnitInList(list: readonly string[], block: string, unit: string): boolean {
  return list.includes(unitKey(block, unit));
}

/** Com lista preenchida, o apto não consta nela? Sem lista (nula ou vazia) nunca está "fora". */
export function isOutsideList(list: readonly string[] | null | undefined, block: string, unit: string): boolean {
  return !!list && list.length > 0 && !isUnitInList(list, block, unit);
}
