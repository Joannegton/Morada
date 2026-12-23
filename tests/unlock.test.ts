import { describe, expect, it, vi } from 'vitest';
import { changeOperatorAction, parseLoginUsername, phaseAfterUnlock, unlockErrorText, unlockForm } from '../src/domain/unlock';
import { createSharedLockVault, openVaultLock } from '../src/crypto/locks';
import { WrongPinError, isGuessablePin, validateNewPin } from '../src/crypto/vault';

describe('unlockForm', () => {
  it('só a fechadura 0 (ou cofre sem fechaduras): sem campo de usuário', () => {
    expect(unlockForm([0]).showUsername).toBe(false);
    expect(unlockForm([]).showUsername).toBe(false);
  });
  it('mais de uma fechadura, ou uma que não é a 0: pede o usuário', () => {
    expect(unlockForm([0, 3]).showUsername).toBe(true);
    expect(unlockForm([4, 5]).showUsername).toBe(true);
    expect(unlockForm([7]).showUsername).toBe(true);
  });
});

describe('usuário digitado no login', () => {
  it('normaliza como na criação e aceita o reservado portaria', () => {
    expect(parseLoginUsername('  João.Silva ')).toBe('joao.silva');
    expect(parseLoginUsername('PORTARIA')).toBe('portaria');
  });
  it('outros reservados e formatos impossíveis viram null (usuário desconhecido, sem dizer o motivo)', () => {
    for (const bad of ['', 'ab', 'admin', 'sindico', '1abc', 'a b c', 'maria 12345678']) expect(parseLoginUsername(bad)).toBeNull();
  });
  it('mensagens não dizem qual dos dois errou', () => {
    expect(unlockErrorText({ showUsername: false })).toBe('Senha incorreta.');
    expect(unlockErrorText({ showUsername: true })).toBe('Usuário ou senha incorretos.');
  });
  it('navegação depois do desbloqueio', () => {
    expect(phaseAfterUnlock(undefined)).toBe('operator');
    expect(phaseAfterUnlock('id-1')).toBe('ready');
    expect(changeOperatorAction(undefined)).toBe('pick');
    expect(changeOperatorAction('id-1')).toBe('lock');
  });
});

describe('número inexistente', () => {
  it('faz uma derivação de PBKDF2, igual ao PIN errado, e só então recusa', async () => {
    const pin = 'Girassol azul 42!';
    const { header } = await createSharedLockVault(pin);
    const derive = vi.spyOn(crypto.subtle, 'deriveKey');
    try {
      await expect(openVaultLock(header, 42, pin)).rejects.toBeInstanceOf(WrongPinError);
      expect(derive).toHaveBeenCalledTimes(1);
      derive.mockClear();
      await expect(openVaultLock(header, 0, '739104')).rejects.toBeInstanceOf(WrongPinError);
      expect(derive).toHaveBeenCalledTimes(1);
    } finally {
      derive.mockRestore();
    }
  });
});

describe('R4: PIN fácil de adivinhar', () => {
  const refused = [
    '010190', '25121990', '150685', '29022000', '19901225', '20000229', // datas (DDMMAA, DDMMAAAA, AAAAMMDD)
    '123321', '4829284', // palíndromos
    '112233', '445566', '121212', '123123', '12341234', '987987', // pares e blocos
    '135791', '24680246', '147036', '159371', // passos 2, 3 e 4
    '147258', '159753', '258369', '369258', '852456', '7414725836', // teclado
  ];
  const accepted = ['310299', '320199', '001290', '482915', '739104', '60718394', '905173', '13579024', '01011800', '300290', '4829157306', '73910482615'];
  it.each(refused)('recusa %s', (pin) => {
    expect(isGuessablePin(pin)).toBe(true);
    expect(validateNewPin(pin)).not.toBeNull();
  });
  it.each(accepted)('aceita %s', (pin) => {
    expect(isGuessablePin(pin)).toBe(false);
    expect(validateNewPin(pin)).toBeNull();
  });
  it('mensagem curta em pt-BR', () => {
    expect(validateNewPin('121212')).toBe('PIN fácil demais (data ou sequência como 1234). Escolha outro.');
  });
});
