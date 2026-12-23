import { describe, expect, it } from 'vitest';
import { changeAdminPin, closeAdmin, createLockedVault, createSharedLockVault, openAdminLock, openVaultLock, promoteFromShared, rotateAdminKey } from '../src/crypto/locks';
import { existingPasswordFormatOk, isGuessablePassword, passwordLength, samePassword, validateNewPassword } from '../src/domain/password';
import { UserError } from '../src/errors';

const INVALID = 'A senha tem um caractere que não pode ser usado. Troque por letras, números ou símbolos.';
const common = (pw: string, username?: string) => validateNewPassword(pw, { admin: false, username });
const admin = (pw: string, username?: string) => validateNewPassword(pw, { admin: true, username });

// Frase simples que passa em tudo.
const PHRASE = 'girassol azul';

describe('tamanho', () => {
  it('comum: 7 recusa, 8 aceita (com letras)', () => {
    expect(common('girass7')).toMatch(/pelo menos 8/);
    expect(common('girasso7')).toBeNull();
  });
  it('só dígitos (comum): 9 recusa, 10 aceita', () => {
    expect(common('482915073')).toMatch(/pelo menos 8 caracteres \(10 se for só números\)/);
    expect(common('4829150736')).toBeNull();
  });
  it('administração: 11 recusa, 12 aceita', () => {
    expect(admin('girassol az')).toBe('Para síndico e subsíndico, use pelo menos 12 caracteres.');
    expect(admin('girassol azu')).toBeNull();
    expect(admin('48291507361')).toBe('Para síndico e subsíndico, use pelo menos 12 caracteres.');
    expect(admin('482915073618')).toBeNull();
  });
  it('máximo de 64 code points: 64 aceita, 65 recusa', () => {
    const base = 'ab cd ef gh ij kl mn op qr st uv wx yz 12 34 56 78 90 ab cd ef gh ij kl '; // >64
    const s64 = base.slice(0, 63) + 'z';
    expect(Array.from(s64).length).toBe(64);
    expect(common(s64)).toBeNull();
    expect(common(s64 + 'x')).toBe('Use no máximo 64 caracteres.');
  });
  it('conta code points depois do NFKC, não unidades UTF-16', () => {
    const emojiLike = '\u{1D4D0}'.repeat(8); // letra matemática (fora do BMP), NFKC vira "A"
    expect(common(emojiLike)).not.toMatch(/no mínimo/);
  });
});

describe('caracteres', () => {
  it('recusa controle, formatação (Cf), uso privado e não atribuído', () => {
    expect(common('girassol\u0007azul')).toBe(INVALID);
    expect(common('girassol\nazul')).toBe(INVALID);
    expect(common('girassol\u200Bazul')).toBe(INVALID);
    expect(common('girassol\u202Eazul')).toBe(INVALID);
    expect(common('girassol\uE000azul')).toBe(INVALID);
    expect(common('girassol\u0378azul')).toBe(INVALID);
  });
  it('recusa surrogate solto', () => {
    expect(common('girassol\uD800azul')).toBe(INVALID);
    expect(common('girassol\uDC00')).toBe(INVALID);
  });
  it('par de surrogates válido (fora do BMP) passa', () => {
    expect(common('girassol \u{1F33B}\u{1F33B}')).toBeNull();
  });
  it('espaço nas pontas recusa (inclusive NBSP, que o NFKC vira espaço); no meio vale', () => {
    expect(common(' girassol azul')).toMatch(/começar nem terminar com espaço/);
    expect(common('girassol azul ')).toMatch(/começar nem terminar com espaço/);
    expect(common('\u00A0girassol azul')).toMatch(/começar nem terminar com espaço/);
    expect(common('girassol azul\u00A0')).toMatch(/começar nem terminar com espaço/);
    expect(common(PHRASE)).toBeNull();
  });
  it('sem regra de composição por padrão (só letras vale)', () => {
    expect(common('girassolazul')).toBeNull();
  });
  it('a composição, se ligada, exige letra e dígito', () => {
    expect(validateNewPassword('girassolazul', { admin: false, requireLetterAndDigit: true })).toMatch(/letra e um número/);
    expect(validateNewPassword('girassol azul 42', { admin: false, requireLetterAndDigit: true })).toBeNull();
  });
});

describe('NFKC', () => {
  it('dígitos de largura total contam como dígitos (mínimo 10 e regras do PIN)', () => {
    expect(common('１２３４５６７８')).toMatch(/pelo menos 8/); // 8 dígitos, só números
    expect(common('１２３４５６７８９０')).not.toBeNull(); // vira 1234567890: sequência
    expect(isGuessablePassword('１２３４５６７８')).toBe(true); // 12345678
  });
  it('samePassword compara na forma NFKC', () => {
    expect(samePassword('ｇｉｒａｓｓｏｌ', 'girassol')).toBe(true);
    expect(samePassword('girassol', 'Girassol')).toBe(false);
  });
});

describe('senha fácil (R4)', () => {
  const easy = 'Senha fácil de adivinhar. Evite datas, sequências e nomes comuns.';
  it('só dígitos: regras do PIN, repetição e sequências', () => {
    for (const pw of ['1234567890', '0987654321', '1111111111', '0000000000', '1212121212', '1234512345']) {
      expect(common(pw), pw).toBe(easy);
    }
    expect(common('4829150736')).toBeNull();
  });
  it('caractere repetido e sequência alfabética', () => {
    expect(common('aaaaaaaa')).toBe(easy);
    expect(common('abcdefgh')).toBe(easy);
    expect(common('hgfedcba')).toBe(easy);
    expect(common('ABCDEFGH')).toBe(easy);
  });
  it('teclado', () => {
    for (const pw of ['qwertyui', 'asdfghjk', 'zxcvbnm1', '1qaz2wsx', 'qazwsxedc', 'poiuytrewq', 'QWERTY123']) {
      expect(common(pw), pw).toBe(easy);
    }
  });
  it('lista de comuns: sem caixa, sem acento e com sufixo de 1 a 4 dígitos ou !', () => {
    for (const pw of ['portaria', 'Portaria1', 'PORTARIA2024', 'condominio!', 'Condomínio123', 'senha1234', 'password1', 'Brasil2026!', 'sindico99', 'porteiro01', 'Mudar123', 'admin1234']) {
      expect(common(pw), pw).toBe(easy);
    }
  });
  it('sufixo de mais de 4 dígitos já não é a mesma senha comum', () => {
    expect(common('portaria12345')).toBeNull();
  });
  it('uma frase comum passa', () => {
    expect(common('girassol azul 42')).toBeNull();
    expect(common('café com leite e pão')).toBeNull();
  });
  it('contém o usuário (4+) ou o reverso; usuário curto não conta', () => {
    expect(common('xx joaosilva xx', 'joaosilva')).toBe(easy);
    expect(common('xx avlisoaoj xx', 'joaosilva')).toBe(easy);
    expect(common('XX JoaoSilva XX', 'joao.silva')).toBeNull(); // o ponto faz parte do usuário
    expect(common('girassol ana azul', 'ana')).toBeNull();
    expect(common('bananada verde', 'ana')).toBeNull();
    expect(common('girassol joao azul', 'joao')).toBe(easy);
  });
  it('isGuessablePassword na forma pública', () => {
    expect(isGuessablePassword('portaria')).toBe(true);
    expect(isGuessablePassword('girassol azul 42')).toBe(false);
  });
});

describe('existingPasswordFormatOk', () => {
  it('só a estrutura: aceita senha fraca, recusa surrogate solto, controle, formatação e tamanho', () => {
    expect(existingPasswordFormatOk('abc')).toBe(true);
    expect(existingPasswordFormatOk('portaria1')).toBe(true);
    expect(existingPasswordFormatOk('ab\uD800')).toBe(false);
    expect(existingPasswordFormatOk('ab\u0007c')).toBe(false);
    expect(existingPasswordFormatOk('ab\u200Bc')).toBe(false);
    expect(existingPasswordFormatOk('')).toBe(false);
    expect(existingPasswordFormatOk('a'.repeat(65))).toBe(false);
    expect(passwordLength('\uFF11\uFF12')).toBe(2);
  });
  it('dígito não ASCII é recusado na senha nova', () => {
    expect(common('girassol \u0663\u0664')).toBe(INVALID);
  });
});

/** Mesma senha em caracteres de largura total: igual depois do NFKC. */
const fullwidth = (s: string) => Array.from(s, (c) => (c >= '!' && c <= '~' ? String.fromCodePoint(c.codePointAt(0)! + 0xfee0) : c)).join('');

describe('nova == atual na forma NFKC', () => {
  const A = 'ponte de vidro 4829';
  const B = 'sol de inverno 7301';
  it('changeAdminPin', async () => {
    const { header } = await createLockedVault(5, A);
    await expect(changeAdminPin(header, 5, A, fullwidth(A))).rejects.toThrow(/diferente da atual/);
  });
  it('rotateAdminKey', async () => {
    const { header } = await createLockedVault(5, A);
    const admin = await openAdminLock(header, 5, A);
    try {
      await expect(rotateAdminKey(header, admin, [{ number: 5, currentPin: A, newPin: fullwidth(A) }])).rejects.toThrow(/diferente da atual/);
    } finally {
      closeAdmin(admin);
    }
  });
  it('promoteFromShared: síndico igual à portaria, e portaria nova igual à atual ou ao síndico', async () => {
    const { header } = await createSharedLockVault(A);
    const admin = await openAdminLock(header, 0, A);
    try {
      await expect(promoteFromShared(header, admin, A, { number: 3, pin: fullwidth(A) })).rejects.toThrow(/diferente da senha da portaria/);
      await expect(promoteFromShared(header, admin, A, { number: 3, pin: B }, { newPin: fullwidth(A) })).rejects.toThrow(/diferente da atual/);
      await expect(promoteFromShared(header, admin, A, { number: 3, pin: B }, { newPin: fullwidth(B) })).rejects.toThrow(/diferente da senha do síndico/);
    } finally {
      closeAdmin(admin);
    }
  });
});

describe('camada db/crypto', () => {
  it('cofre novo (fechadura 0) usa a regra comum nova; a administração pede 12', async () => {
    await expect(createSharedLockVault('482915')).rejects.toBeInstanceOf(UserError);
    await expect(createSharedLockVault('portaria1')).rejects.toBeInstanceOf(UserError);
    await expect(createLockedVault(5, 'rio azul 7')).rejects.toThrow(/12 caracteres/);
    await expect(createLockedVault(5, 'rio azul 777')).resolves.toBeDefined();
  });
  it('migração: o PIN numérico de 6 dígitos de hoje ainda abre a fechadura 0', async () => {
    const { header } = await createSharedLockVault('121212', { existingPin: true });
    await expect(openVaultLock(header, 0, '121212')).resolves.toBeDefined();
    await expect(createSharedLockVault('12345', { existingPin: true })).rejects.toBeInstanceOf(UserError);
    const alpha = await createSharedLockVault('portaria1', { existingPin: true });
    await expect(openVaultLock(alpha.header, 0, 'portaria1')).resolves.toBeDefined();
  });
});
