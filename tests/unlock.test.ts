import { describe, expect, it, vi } from 'vitest';
import { changeOperatorAction, lockToTry, phaseAfterUnlock, parseLockNumber, unlockErrorText, unlockForm } from '../src/domain/unlock';
import { createSharedLockVault, openVaultLock } from '../src/crypto/locks';
import { WrongPinError, isGuessablePin, validateNewPin } from '../src/crypto/vault';

describe('unlockForm', () => {
  it('só a fechadura 0 (ou cofre sem fechaduras): sem campo de número', () => {
    expect(unlockForm([0]).showNumber).toBe(false);
    expect(unlockForm([]).showNumber).toBe(false);
  });
  it('mais de uma fechadura, ou uma que não é a 0: mostra o número', () => {
    expect(unlockForm([0, 3]).showNumber).toBe(true);
    expect(unlockForm([4, 5]).showNumber).toBe(true);
    expect(unlockForm([7]).showNumber).toBe(true);
  });
});

describe('número da fechadura', () => {
  it('aceita 0 a 99 e recusa o resto', () => {
    expect(parseLockNumber('0')).toBe(0);
    expect(parseLockNumber('07')).toBe(7);
    expect(parseLockNumber('99')).toBe(99);
    for (const bad of ['', '100', '-1', '1a', ' 1', '1.5']) expect(parseLockNumber(bad)).toBeNull();
  });
  it('sem campo tenta a fechadura 0; com campo exige número válido', () => {
    expect(lockToTry({ showNumber: false }, '')).toBe(0);
    expect(lockToTry({ showNumber: true }, '')).toBeNull();
    expect(lockToTry({ showNumber: true }, '12')).toBe(12);
  });
  it('mensagens não dizem qual dos dois errou', () => {
    expect(unlockErrorText({ showNumber: false })).toBe('PIN incorreto.');
    expect(unlockErrorText({ showNumber: true })).toBe('Número ou PIN incorreto.');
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
    const pin = '482915';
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
