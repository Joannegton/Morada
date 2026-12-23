import { describe, expect, it } from 'vitest';
import {
  PASSWORD_CONTAINS_USERNAME_MESSAGE,
  PASSWORD_SAME_AS_CURRENT_MESSAGE,
  PASSWORD_SAME_AS_TEMPORARY_MESSAGE,
  passwordContainsUsername,
  validatePasswordChange,
} from '../shared/domain/password.ts';

const OK = 'Girassol azul 42!';
const base = { admin: false, username: 'maria.silva' };

describe('passwordContainsUsername', () => {
  it('acha o usuário sem caixa e sem acento, e ao contrário', () => {
    expect(passwordContainsUsername('Oi MARIA.silva 9!', 'maria.silva')).toBe(true);
    expect(passwordContainsUsername('oi avlis.airam 9!', 'maria.silva')).toBe(true);
    expect(passwordContainsUsername('Oi Jose Café 1!', 'josé')).toBe(true);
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
    expect(validatePasswordChange({ ...base, next: 'Oi maria.silva 9!' })).toBe(PASSWORD_CONTAINS_USERNAME_MESSAGE);
  });
  it('recusa igual à atual (mesmo NFKC)', () => {
    expect(validatePasswordChange({ ...base, next: OK, current: OK })).toBe(PASSWORD_SAME_AS_CURRENT_MESSAGE);
    expect(validatePasswordChange({ ...base, next: OK, current: 'Girassol azul 42！' })).toBe(PASSWORD_SAME_AS_CURRENT_MESSAGE);
    expect(validatePasswordChange({ ...base, next: OK, current: 'Ponte de vidro 4829!' })).toBeNull();
  });
  it('recusa igual à provisória', () => {
    expect(validatePasswordChange({ ...base, next: OK, temporary: OK })).toBe(PASSWORD_SAME_AS_TEMPORARY_MESSAGE);
    expect(validatePasswordChange({ ...base, next: OK, temporary: 'Lua cheia 7301!' })).toBeNull();
  });
});
