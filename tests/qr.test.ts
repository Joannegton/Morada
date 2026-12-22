import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from '@zxing/library';
import { describe, expect, it } from 'vitest';
import { encodeQr, QR_MAX_BYTES, type QrMatrix } from '../src/domain/qr';
import { buildPairingQr } from '../src/domain/pairing-qr';

/** Desenha a matriz como a tela faz (módulo escuro = preto, 4 módulos de margem) e lê com o decodificador do app. */
function decode(m: QrMatrix, scale = 4): string {
  const quiet = 4;
  const side = (m.size + quiet * 2) * scale;
  const px = new Uint8ClampedArray(side * side).fill(255);
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (!m.modules[y]![x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) px[((y + quiet) * scale + dy) * side + (x + quiet) * scale + dx] = 0;
      }
    }
  }
  const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(px, side, side)));
  const hints = new Map<DecodeHintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]]]);
  return new QRCodeReader().decode(bitmap, hints).getText();
}

const sample = (n: number): string => Array.from({ length: n }, (_, i) => String.fromCharCode(48 + ((i * 7) % 75))).join('');

describe('gerador de QR (domínio)', () => {
  it('ida e volta em todas as versões (1 a 10), do menor ao maior tamanho', () => {
    const sizes = new Set<number>();
    for (const n of [1, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107, 122, 123, 152, 153, 180, 181, 213]) {
      const text = sample(n);
      const m = encodeQr(text);
      sizes.add(m.size);
      expect(decode(m)).toBe(text);
    }
    expect([...sizes].sort((a, b) => a - b)).toEqual([21, 25, 29, 33, 37, 41, 45, 49, 53, 57]);
  });

  it('o QR de pareamento real cabe e é lido de volta igual', () => {
    const secret = Uint8Array.from({ length: 32 }, (_, i) => i * 9 + 1);
    for (const origin of ['https://sync.e2e.test', 'https://api.casa-do-sindico.exemplo.com.br:8443']) {
      const text = buildPairingQr(origin, '3f2b8a40-7c1d-4e5a-9b6f-0a1b2c3d4e5f', secret);
      expect(decode(encodeQr(text))).toBe(text);
    }
  });

  it('UTF-8 e recusa de texto grande demais', () => {
    expect(decode(encodeQr('Atenção: confirmação'))).toBe('Atenção: confirmação');
    expect(() => encodeQr('x'.repeat(QR_MAX_BYTES + 1))).toThrow();
    expect(() => encodeQr('é'.repeat(110))).toThrow();
  });

  it('é determinístico e tem os localizadores nos três cantos', () => {
    const a = encodeQr('pe-pair:1:teste');
    expect(encodeQr('pe-pair:1:teste')).toEqual(a);
    const last = a.size - 1;
    for (const [x, y] of [[0, 0], [last - 6, 0], [0, last - 6]] as const) {
      for (let i = 0; i < 7; i++) {
        expect(a.modules[y]![x + i]).toBe(true);
        expect(a.modules[y + 6]![x + i]).toBe(true);
        expect(a.modules[y + i]![x]).toBe(true);
        expect(a.modules[y + i]![x + 6]).toBe(true);
      }
      expect(a.modules[y + 3]![x + 3]).toBe(true);
      expect(a.modules[y + 1]![x + 1]).toBe(false);
    }
  });
});
