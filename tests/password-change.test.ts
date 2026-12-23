import { describe, expect, it } from 'vitest';
import {
  PASSWORD_CONTAINS_USERNAME_MESSAGE,
  PASSWORD_SAME_AS_CURRENT_MESSAGE,
  PASSWORD_SAME_AS_TEMPORARY_MESSAGE,
  passwordContainsUsername,
  validatePasswordChange,
} from '../shared/domain/password.ts';

const OK = 'Cafe!Quente-742';
const base = { admin: false, username: 'maria.silva' };

describe('passwordContainsUsername', () => {
  it('acha o usuário sem caixa e sem acento, e ao contrário', () => {
    expect(passwordContainsUsername('X!MARIA.silva9', 'maria.silva')).toBe(true);
    expect(passwordContainsUsername('x!avlis.airam9', 'maria.silva')).toBe(true);
    expect(passwordContainsUsername('Jose!Café1', 'josé')).toBe(true);
  });
  it('não acha o que não está', () => {
    expect(passwordContainsUsername(OK, 'maria.silva')).toBe(false);
  });
  it('usuário curto demais (menos de 3) não conta', () => {
    expect(passwordContainsUsername('abcdef', 'ab')).toBe(false);
  });
});

describe('validatePasswordChange (S7, S14)', () => {
  it('aceita uma senha boa', () => {
    expect(validatePasswordChange({ ...base, next: OK })).toBeNull();
  });
  it('mantém as regras de composição e tamanho', () => {
    expect(validatePasswordChange({ ...base, next: 'abcdefgh' })).toMatch(/^Falta:/);
    expect(validatePasswordChange({ ...base, admin: true, next: OK.slice(0, 11) })).toMatch(/12/);
  });
  it('recusa senha que contém o usuário', () => {
    expect(validatePasswordChange({ ...base, next: 'Xmaria.silva!9' })).toBe(PASSWORD_CONTAINS_USERNAME_MESSAGE);
  });
  it('recusa igual à atual (mesmo NFKC)', () => {
    expect(validatePasswordChange({ ...base, next: OK, current: OK })).toBe(PASSWORD_SAME_AS_CURRENT_MESSAGE);
    expect(validatePasswordChange({ ...base, next: OK, current: 'Cafe!Quente-742' })).toBe(PASSWORD_SAME_AS_CURRENT_MESSAGE);
    expect(validatePasswordChange({ ...base, next: OK, current: 'Outra!Senha-91' })).toBeNull();
  });
  it('recusa igual à provisória', () => {
    expect(validatePasswordChange({ ...base, next: OK, temporary: OK })).toBe(PASSWORD_SAME_AS_TEMPORARY_MESSAGE);
    expect(validatePasswordChange({ ...base, next: OK, temporary: 'Tmp!Senha-5521' })).toBeNull();
  });
});
