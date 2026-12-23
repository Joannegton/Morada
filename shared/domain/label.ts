import type { Carrier } from './types.ts';

export interface ParsedLabel {
  code: string;
  carrier: Carrier;
}

const MAX_RAW_LENGTH = 2048;
const MAX_CODE_LENGTH = 64;
/** Padrão internacional UPU usado pelos Correios: AA123456789BR */
const CORREIOS_RE = /^[A-Z]{2}\d{9}[A-Z]{2}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9\-_.]+$/;

/**
 * Transforma o texto lido de um QR code/código de barras na chave da encomenda.
 *
 * - Mercado Livre: o QR da etiqueta traz um JSON com o campo "id" (número do envio).
 * - Correios: código de rastreio no padrão AA123456789BR.
 * - Qualquer outro código alfanumérico é aceito como "outra" transportadora.
 *
 * Tudo que vem da câmera é tratado como entrada não confiável: tamanho limitado,
 * caracteres restritos e nada é interpretado além de JSON.parse.
 */
export function parseLabel(raw: string): ParsedLabel | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW_LENGTH) return null;
  const text = raw.trim();

  if (text.startsWith('{')) {
    const id = readJsonId(text);
    if (id === null) return null;
    return { code: id, carrier: 'mercado_livre' };
  }

  const compact = text.replace(/\s+/g, '').toUpperCase();
  if (CORREIOS_RE.test(compact)) return { code: compact, carrier: 'correios' };
  return normalizeManualCode(compact);
}

/** Código digitado à mão (etiqueta rasgada, sem leitura). */
export function normalizeManualCode(input: string): ParsedLabel | null {
  const code = input.replace(/\s+/g, '').toUpperCase();
  if (code.length < 4 || code.length > MAX_CODE_LENGTH || !SAFE_CODE_RE.test(code)) return null;
  return { code, carrier: CORREIOS_RE.test(code) ? 'correios' : 'outra' };
}

function readJsonId(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const id = (parsed as Record<string, unknown>).id;
  const value = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id;
  if (typeof value !== 'string') return null;
  const code = value.trim();
  if (code.length < 4 || code.length > MAX_CODE_LENGTH || !SAFE_CODE_RE.test(code)) return null;
  return code;
}
