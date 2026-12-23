import { CARRIER_LABEL, STATUS_LABEL, type PackageRecord } from './types.ts';

/**
 * Proteção contra "CSV injection": célula começando com = + - @ (ou tab/CR)
 * vira fórmula no Excel/Sheets. Prefixamos com apóstrofo para virar texto.
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function formatDate(iso: string | undefined): string {
  return iso ? new Date(iso).toLocaleString('pt-BR') : '';
}

const HEADER = [
  'Código',
  'Transportadora',
  'Bloco',
  'Apto',
  'Destinatário',
  'Situação',
  'Recebido em',
  'Recebido por',
  'Baixado em',
  'Baixado por',
  'Retirado por',
  'Motivo',
];

/** CSV com ";" e BOM UTF-8: abre direto e com acentos certos no Excel em português. */
export function toCsv(packages: PackageRecord[]): string {
  const rows = packages.map((p) => [
    p.code,
    CARRIER_LABEL[p.carrier],
    p.block,
    p.unit,
    p.recipientName,
    STATUS_LABEL[p.status],
    formatDate(p.receivedAt),
    p.receivedBy,
    formatDate(p.deliveredAt),
    p.deliveredBy ?? '',
    p.pickedUpBy ?? '',
    p.closedReason ?? '',
  ]);
  const lines = [HEADER, ...rows].map((r) => r.map(csvCell).join(';'));
  return '﻿' + lines.join('\r\n');
}
