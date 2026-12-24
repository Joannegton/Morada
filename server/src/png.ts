import { crc32 } from 'node:zlib';

/** Teto da assinatura já decodificada (S12; a coluna `signatures.png` aceita até 512 KiB). */
export const PNG_MAX_BYTES = 128 * 1024;
/** Teto de dimensão: a tela desenha 600x220; acima disso é só custo de decodificação para quem abrir. */
export const PNG_MAX_WIDTH = 1600;
export const PNG_MAX_HEIGHT = 800;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Só os chunks que a imagem precisa. tEXt, iTXt, eXIf, zTXt etc. carregam metadado e texto livre: recusados. */
const ALLOWED = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
const DEPTHS: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

export type PngCheck = { ok: true; width: number; height: number } | { ok: false; reason: string };

const bad = (reason: string): PngCheck => ({ ok: false, reason });

/**
 * Confere o PNG sem decodificar a imagem: cabeçalho, IHDR (dimensões, profundidade, tipo de cor), CRC de cada chunk,
 * só chunks permitidos, ordem (IHDR primeiro, IDAT contíguos, IEND por último e sem sobra depois).
 */
export function inspectPng(buf: Uint8Array): PngCheck {
  if (buf.length > PNG_MAX_BYTES) return bad('grande');
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 8 + 25 + 12 || !b.subarray(0, 8).equals(SIGNATURE)) return bad('cabecalho');
  let pos = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawPlte = false;
  let sawTrns = false;
  let paletteEntries = 0;
  let sawIdat = false;
  let idatClosed = false;
  let colorType = -1;
  while (pos < b.length) {
    if (pos + 12 > b.length) return bad('truncado');
    const len = b.readUInt32BE(pos);
    if (len > b.length) return bad('truncado');
    const end = pos + 12 + len;
    if (end > b.length) return bad('truncado');
    const type = b.toString('latin1', pos + 4, pos + 8);
    if (crc32(b.subarray(pos + 4, pos + 8 + len)) !== b.readUInt32BE(pos + 8 + len)) return bad('crc');
    if (!ALLOWED.has(type)) return bad('chunk');
    if (!sawIhdr && type !== 'IHDR') return bad('ordem');
    switch (type) {
      case 'IHDR': {
        if (sawIhdr || len !== 13) return bad('ihdr');
        sawIhdr = true;
        width = b.readUInt32BE(pos + 8);
        height = b.readUInt32BE(pos + 12);
        const depth = b[pos + 16]!;
        colorType = b[pos + 17]!;
        if (width < 1 || height < 1 || width > PNG_MAX_WIDTH || height > PNG_MAX_HEIGHT) return bad('dimensoes');
        if (!DEPTHS[colorType]?.includes(depth)) return bad('ihdr');
        if (b[pos + 18] !== 0 || b[pos + 19] !== 0 || (b[pos + 20] !== 0 && b[pos + 20] !== 1)) return bad('ihdr');
        break;
      }
      case 'PLTE':
        if (sawPlte || sawIdat || len === 0 || len % 3 !== 0 || len > 768 || colorType === 0 || colorType === 4) return bad('plte');
        sawPlte = true;
        paletteEntries = len / 3;
        break;
      case 'tRNS': {
        // Especificação: único, antes do IDAT, proibido com canal alfa (4 e 6); no tipo 3 vem depois da PLTE.
        if (sawTrns || sawIdat || colorType === 4 || colorType === 6) return bad('trns');
        const expected = colorType === 0 ? 2 : colorType === 2 ? 6 : undefined;
        if (expected !== undefined ? len !== expected : !sawPlte || len < 1 || len > paletteEntries) return bad('trns');
        sawTrns = true;
        break;
      }
      case 'IDAT':
        if (idatClosed || (colorType === 3 && !sawPlte)) return bad('ordem');
        sawIdat = true;
        break;
      case 'IEND':
        if (len !== 0 || !sawIdat || end !== b.length) return bad('iend');
        return { ok: true, width, height };
    }
    if (type !== 'IDAT' && sawIdat) idatClosed = true;
    pos = end;
  }
  return bad('sem_iend');
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Base64 estrito (sem espaço, sem prefixo `data:`) até `maxBytes` decodificados; nulo se inválido ou grande. */
export function decodeBase64(text: string, maxBytes: number): Buffer | null {
  if (text.length === 0 || text.length > Math.ceil(maxBytes / 3) * 4 || text.length % 4 !== 0 || !B64.test(text)) return null;
  return Buffer.from(text, 'base64');
}
