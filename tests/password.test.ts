import { describe, expect, it } from 'vitest';
import { existingPasswordFormatOk, isGuessablePassword, passwordLength, passwordRuleText, passwordShortfall, samePassword, validateNewPassword } from '../shared/domain/password.ts';
import { UserError } from '../shared/errors.ts';

const INVALID = 'A senha tem um caractere que não pode ser usado. Troque por letras, números ou símbolos.';
const common = (pw: string, username?: string) => validateNewPassword(pw, { admin: false, username });
const admin = (pw: string, username?: string) => validateNewPassword(pw, { admin: true, username });

// Frase simples que passa em tudo.
const PHRASE = 'Girassol azul 42!';

describe('tamanho', () => {
  it('comum: 7 recusa, 8 aceita (com composição)', () => {
    expect(common('Girass7!')).toBeNull();
    expect(common('Gira7!a')).toBe('Use pelo menos 8 caracteres.');
  });
  it('só dígitos já não tem ramo próprio: falta maiúscula e especial', () => {
    expect(common('4829150736')).toBe('Falta: letra maiúscula, caractere especial.');
  });
  it('administração: 11 recusa, 12 aceita', () => {
    expect(admin('Girassol a7!')).toBeNull();
    expect(admin('Girassol 7!')).toBe('Para síndico e subsíndico, use pelo menos 12 caracteres.');
    expect(admin('Girassol az7')).toBe('Falta: caractere especial.');
  });
  it('máximo de 64 code points: 64 aceita, 65 recusa', () => {
    const base = 'Ab cd ef gh ij kl mn op qr st uv wx yz 12 34 56 78 90 ab cd ef gh ij kl !'; // >64
    const s64 = base.slice(0, 63) + '!';
    expect(Array.from(s64).length).toBe(64);
    expect(common(s64)).toBeNull();
    expect(common(s64 + 'x')).toBe('Use no máximo 64 caracteres.');
  });
  it('conta code points depois do NFKC, não unidades UTF-16', () => {
    const emojiLike = '\u{1D4D0}'.repeat(8); // letra matemática (fora do BMP), NFKC vira "A"
    expect(common(emojiLike)).not.toMatch(/pelo menos/);
  });
});

describe('caracteres', () => {
  it('recusa controle, formatação (Cf), uso privado e não atribuído', () => {
    expect(common('Girassol\u0007azul 4!')).toBe(INVALID);
    expect(common('Girassol\nazul 4!')).toBe(INVALID);
    expect(common('Girassol\u200Bazul 4!')).toBe(INVALID);
    expect(common('Girassol\u202Eazul 4!')).toBe(INVALID);
    expect(common('Girassol\uE000azul 4!')).toBe(INVALID);
    expect(common('Girassol\u0378azul 4!')).toBe(INVALID);
  });
  it('recusa surrogate solto', () => {
    expect(common('Girassol\uD800azul 4!')).toBe(INVALID);
    expect(common('Girassol\uDC00')).toBe(INVALID);
  });
  it('par de surrogates válido (fora do BMP) passa; emoji conta como especial', () => {
    expect(common('Girassol 7\u{1F33B}\u{1F33B}')).toBeNull();
  });
  it('espaço nas pontas recusa (inclusive NBSP, que o NFKC vira espaço); no meio vale', () => {
    expect(common(' Girassol azul 4!')).toMatch(/começar nem terminar com espaço/);
    expect(common('Girassol azul 4! ')).toMatch(/começar nem terminar com espaço/);
    expect(common('\u00A0Girassol azul 4!')).toMatch(/começar nem terminar com espaço/);
    expect(common('Girassol azul 4!\u00A0')).toMatch(/começar nem terminar com espaço/);
    expect(common(PHRASE)).toBeNull();
  });
});

describe('composição (decisão de 2026-12-23)', () => {
  it('uma mensagem por falta, juntas quando faltam várias', () => {
    expect(common('girassol azul')).toBe('Falta: número, letra maiúscula, caractere especial.');
    expect(common('Girassol azul!')).toBe('Falta: número.');
    expect(common('girassol azul 4!')).toBe('Falta: letra maiúscula.');
    expect(common('Girassol azul 42')).toBe('Falta: caractere especial.');
    expect(common('Girassol azul')).toBe('Falta: número, caractere especial.');
    expect(common('girassol azul!')).toBe('Falta: número, letra maiúscula.');
    expect(common('girassol 42')).toBe('Falta: letra maiúscula, caractere especial.');
  });
  it('sucesso com os três, comum e administração', () => {
    expect(common('Girassol azul 42!')).toBeNull();
    expect(admin('Girassol azul 42!')).toBeNull();
  });
  it('espaço não é caractere especial; letra acentuada maiúscula conta', () => {
    expect(common('Girassol azul 42')).toBe('Falta: caractere especial.');
    expect(common('Édredom azul 42!')).toBeNull();
    expect(common('édredom azul 42!')).toBe('Falta: letra maiúscula.');
  });
  it('maiúscula depois do NFKC conta (largura total)', () => {
    expect(common('\uFF27irassol azul 42!')).toBeNull();
  });
  it('a falta de composição vem antes da senha fácil', () => {
    expect(common('portaria')).toMatch(/^Falta:/);
  });
  it('passwordShortfall mostra o que falta ao vivo', () => {
    expect(passwordShortfall('', false)).toBe('');
    expect(passwordShortfall('abc', false)).toBe('Falta: 5 caracteres, número, letra maiúscula, caractere especial.');
    expect(passwordShortfall('Abcdefg1', false)).toBe('Falta: caractere especial.');
    expect(passwordShortfall('Abcdefg1!', true)).toBe('Falta: 3 caracteres.');
    expect(passwordShortfall('Abcdefghij1!', true)).toBe('');
    expect(passwordShortfall('Abcdefghijk1', true)).toBe('Falta: caractere especial.');
    expect(passwordShortfall('Abcdefghijkl', true)).toBe('Falta: número, caractere especial.');
    expect(passwordShortfall('Abcdefghij', true)).toBe('Falta: 2 caracteres, número, caractere especial.');
    expect(passwordShortfall('Abcdefghijk!', true)).toBe('Falta: número.');
  });
  it('texto da regra visível', () => {
    expect(passwordRuleText(false)).toBe('8 caracteres ou mais, com número, letra maiúscula e caractere especial.');
    expect(passwordRuleText(true)).toBe('12 caracteres ou mais, com número, letra maiúscula e caractere especial.');
  });
});

describe('NFKC', () => {
  it('dígitos de largura total contam como dígitos (e regras do PIN)', () => {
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
      expect(isGuessablePassword(pw), pw).toBe(true);
    }
    expect(isGuessablePassword('4829150736')).toBe(false);
    expect(common('4829150736')).toMatch(/^Falta:/);
  });
  it('caractere repetido e sequência alfabética', () => {
    for (const pw of ['aaaaaaaa', 'abcdefgh', 'hgfedcba', 'ABCDEFGH']) expect(isGuessablePassword(pw), pw).toBe(true);
    expect(common('Abcdefgh1!')).toBe(easy);
  });
  it('teclado', () => {
    for (const pw of ['qwertyui', 'asdfghjk', 'zxcvbnm1', '1qaz2wsx', 'qazwsxedc', 'poiuytrewq', 'QWERTY123']) {
      expect(isGuessablePassword(pw), pw).toBe(true);
    }
    expect(common('Qwerty123!')).toBe(easy);
  });
  it('lista de comuns: sem caixa, sem acento e com sufixo de 1 a 4 dígitos ou !', () => {
    for (const pw of ['portaria', 'Portaria1', 'PORTARIA2024', 'condominio!', 'Condomínio123', 'senha1234', 'password1', 'Brasil2026!', 'sindico99', 'porteiro01', 'Mudar123', 'admin1234']) {
      expect(isGuessablePassword(pw), pw).toBe(true);
    }
    for (const pw of ['Portaria1!', 'Condomínio123!', 'Brasil2026!', 'Admin1234!']) expect(common(pw), pw).toBe(easy);
  });
  it('sufixo de mais de 4 dígitos já não é a mesma senha comum', () => {
    expect(common('Portaria12345!')).toBeNull();
  });
  it('uma frase comum passa', () => {
    expect(common('Girassol azul 42!')).toBeNull();
    expect(common('Café com leite e pão 1!')).toBeNull();
  });
  it('contém o usuário (4+) ou o reverso; usuário curto não conta', () => {
    expect(common('Xx joaosilva xx 7!', 'joaosilva')).toBe(easy);
    expect(common('Xx avlisoaoj xx 7!', 'joaosilva')).toBe(easy);
    expect(common('XX JoaoSilva XX 7!', 'joao.silva')).toBeNull(); // o ponto faz parte do usuário
    expect(common('Girassol ana azul 7!', 'ana')).toBeNull();
    expect(common('Bananada verde 7!', 'ana')).toBeNull();
    expect(common('Girassol joao azul 7!', 'joao')).toBe(easy);
  });
  it('isGuessablePassword na forma pública', () => {
    expect(isGuessablePassword('portaria')).toBe(true);
    expect(isGuessablePassword('Girassol azul 42!')).toBe(false);
  });
});

describe('existingPasswordFormatOk', () => {
  it('só a estrutura: aceita senha fraca, recusa surrogate solto, controle, formatação e tamanho', () => {
    expect(existingPasswordFormatOk('abc')).toBe(true);
    expect(existingPasswordFormatOk('portaria1')).toBe(true);
    expect(existingPasswordFormatOk('girassolazul')).toBe(true); // sem número, maiúscula nem especial: senha antiga ainda entra
    expect(existingPasswordFormatOk('12345678')).toBe(true);
    expect(existingPasswordFormatOk('ab\uD800')).toBe(false);
    expect(existingPasswordFormatOk('ab\u0007c')).toBe(false);
    expect(existingPasswordFormatOk('ab\u200Bc')).toBe(false);
    expect(existingPasswordFormatOk('')).toBe(false);
    expect(existingPasswordFormatOk('a'.repeat(65))).toBe(false);
    expect(passwordLength('\uFF11\uFF12')).toBe(2);
  });
  it('dígito não ASCII é recusado na senha nova', () => {
    expect(common('Girassol \u0663\u0664!')).toBe(INVALID);
  });
});
/** Mesma senha em caracteres de largura total: igual depois do NFKC. */
const fullwidth = (s: string) => Array.from(s, (c) => (c >= '!' && c <= '~' ? String.fromCodePoint(c.codePointAt(0)! + 0xfee0) : c)).join('');

describe('nova == atual na forma NFKC', () => {
  it('samePassword vê a mesma senha em largura total', () => {
    const a = 'Ponte de vidro 4829!';
    expect(samePassword(a, fullwidth(a))).toBe(true);
    expect(samePassword(a, 'Sol de inverno 7301!')).toBe(false);
  });
});
