import { describe, expect, it } from 'vitest';
import { confirmationCode, confirmationMatches, formatConfirmationCode, normalizeConfirmationInput } from '../src/domain/pairing-confirm';
import { buildPairingQr, parsePairingQr } from '../src/domain/pairing-qr';
import { cleanRecoveryInput, displayRecoveryInput, formatRecoveryCode, parseRecoveryCode } from '../src/domain/recovery-code';
import { fromBase64Url, toBase64Url } from '../src/domain/base64url';

const bytes = (n: number, f: (i: number) => number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => f(i));

const mac32 = (head: number[]): Uint8Array => Uint8Array.from([...head, ...new Array<number>(32 - head.length).fill(0xaa)]);

describe('código de confirmação', () => {
  it('vetores fixos (u32 BE dos 4 primeiros bytes mod 10^6, 6 dígitos)', () => {
    expect(confirmationCode(mac32([0x12, 0x34, 0x56, 0x78]))).toBe('419896'); // 305419896
    expect(confirmationCode(mac32([0xff, 0xff, 0xff, 0xff]))).toBe('967295'); // 4294967295
    expect(confirmationCode(mac32([0x00, 0x0f, 0x42, 0x40]))).toBe('000000'); // 1000000
    expect(confirmationCode(mac32([0x00, 0x00, 0x00, 0x2a]))).toBe('000042');
    expect(formatConfirmationCode('482913')).toBe('482 913');
  });
  it('exige MAC de 32 bytes e respeita byteOffset', () => {
    const base = Uint8Array.from([9, 9, ...mac32([0x12, 0x34, 0x56, 0x78]), 1, 2]);
    expect(confirmationCode(base.subarray(2, 34))).toBe('419896');
    expect(() => confirmationCode(Uint8Array.from([1, 2, 3, 4]))).toThrow();
    expect(() => confirmationCode(new Uint8Array(31))).toThrow();
  });
  it('comparação do que o porteiro digitou', () => {
    const mac = mac32([0x12, 0x34, 0x56, 0x78]);
    expect(confirmationMatches(mac, '419 896')).toBe(true);
    expect(confirmationMatches(mac, '419897')).toBe(false);
    expect(confirmationMatches(mac, '41989')).toBe(false);
    expect(confirmationMatches(mac, 'abcdef')).toBe(false);
    expect(normalizeConfirmationInput('  419896 ')).toBe('419896');
  });
});

describe('QR de pareamento', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const secret = bytes(32, (i) => i * 7);
  const origin = 'https://api.casa.lan:8443';
  it('ida e volta, com host e porta', () => {
    const qr = buildPairingQr(origin, id, secret);
    expect(qr).toBe(`pe-pair:1:api.casa.lan:8443:${id}:${toBase64Url(secret)}`);
    const p = parsePairingQr(qr, origin);
    expect(p?.pairingId).toBe(id);
    expect(Array.from(p!.secret)).toEqual(Array.from(secret));
    const qr2 = buildPairingQr('https://API.casa.lan', id, secret);
    expect(parsePairingQr(qr2, 'https://api.casa.lan/')).not.toBeNull();
  });
  it('recusa host diferente, versão, UUID, segredo e lixo', () => {
    const qr = buildPairingQr(origin, id, secret);
    expect(parsePairingQr(qr, 'https://outro.lan:8443')).toBeNull();
    expect(parsePairingQr(qr, 'https://api.casa.lan')).toBeNull();
    expect(parsePairingQr(qr, 'http://api.casa.lan:8443')).toBeNull();
    expect(parsePairingQr(qr.replace('pair:1', 'pair:2'), origin)).toBeNull();
    expect(parsePairingQr(qr.replace(id, 'xyz'), origin)).toBeNull();
    expect(parsePairingQr(qr.slice(0, -2), origin)).toBeNull();
    expect(parsePairingQr(`${qr}A`, origin)).toBeNull();
    expect(parsePairingQr(qr + '='.repeat(1), origin)).toBeNull();
    expect(parsePairingQr('x'.repeat(500), origin)).toBeNull();
    expect(parsePairingQr('', origin)).toBeNull();
    expect(() => buildPairingQr(origin, id, bytes(31, () => 1))).toThrow();
  });
});

describe('código de recuperação', () => {
  const raw = bytes(16, (i) => (i * 37 + 11) & 255);
  it('formato: 28 caracteres em 7 grupos de 4, ida e volta', () => {
    const t = formatRecoveryCode(raw);
    expect(t).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(Array.from(parseRecoveryCode(t)!)).toEqual(Array.from(raw));
    expect(Array.from(parseRecoveryCode(t.toLowerCase().replace(/-/g, ' '))!)).toEqual(Array.from(raw));
  });
  it('vetor fixo', () => {
    expect(formatRecoveryCode(new Uint8Array(16))).toBe('0000-0000-0000-0000-0000-0000-0000');
    expect(formatRecoveryCode(bytes(16, () => 255))).toMatch(/^ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-/);
    expect(parseRecoveryCode(formatRecoveryCode(bytes(16, () => 255)))).not.toBeNull();
  });
  it('detecta qualquer troca de um caractere e aceita aliases O/I/L', () => {
    const t = formatRecoveryCode(raw).replace(/-/g, '');
    const alpha = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    for (let i = 0; i < t.length; i++) {
      for (const c of alpha) {
        if (c === t[i]) continue;
        const m = t.slice(0, i) + c + t.slice(i + 1);
        expect(parseRecoveryCode(m)).toBeNull();
      }
    }
    expect(parseRecoveryCode(formatRecoveryCode(new Uint8Array(16)).replace(/0/g, 'O'))).not.toBeNull();
  });
  it('recusa tamanho errado, caracteres inválidos e entrada gigante', () => {
    const t = formatRecoveryCode(raw);
    expect(parseRecoveryCode(t.slice(0, -1))).toBeNull();
    expect(parseRecoveryCode(`${t}0`)).toBeNull();
    expect(parseRecoveryCode(t.replace(/^./, 'U'))).toBeNull();
    expect(parseRecoveryCode('A'.repeat(1000))).toBeNull();
    expect(() => formatRecoveryCode(new Uint8Array(15))).toThrow();
  });
  it('normalização para digitar', () => {
    expect(cleanRecoveryInput('ab-cd oil u!')).toBe('ABCD011');
    expect(displayRecoveryInput('abcdefghj')).toBe('ABCD-EFGH-J');
    expect(cleanRecoveryInput('1'.repeat(100))).toHaveLength(28);
  });
});

describe('base64url', () => {
  it('é estrito', () => {
    const b = bytes(32, (i) => i);
    expect(Array.from(fromBase64Url(toBase64Url(b))!)).toEqual(Array.from(b));
    expect(fromBase64Url('AB=')).toBeNull();
    expect(fromBase64Url('AB')).toBeNull(); // bits sobrando não zerados
    expect(fromBase64Url('A')).toBeNull();
    expect(fromBase64Url('A+')).toBeNull();
  });
});
