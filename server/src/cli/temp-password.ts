import { randomInt } from 'node:crypto';
import { validateNewPassword } from '../../../shared/domain/password.ts';

/** Alfabeto legível ao telefone e no papel: sem I, O, l, o, 0 e 1. */
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const DIGITS = '23456789';
const ALL = UPPER + LOWER + DIGITS;

const GROUPS = 3;
const GROUP_SIZE = 5;

/**
 * Senha provisória (S7): 3 grupos de 5 caracteres separados por hífen (17 no total, cerca de 87 bits), sorteada com
 * `crypto.randomInt`. Passa em `validateNewPassword` como administração (12+) com folga: o hífen é o caractere especial.
 * Sorteia de novo até passar na regra (inclusive "não é senha fácil" e "não contém o usuário").
 */
export function generateTempPassword(username: string): string {
  for (let i = 0; i < 100; i++) {
    const chars: string[] = [];
    for (let n = 0; n < GROUPS * GROUP_SIZE; n++) chars.push(ALL[randomInt(ALL.length)]!);
    const text = Array.from({ length: GROUPS }, (_, g) => chars.slice(g * GROUP_SIZE, (g + 1) * GROUP_SIZE).join('')).join('-');
    if (!/[0-9]/.test(text) || !/[A-Z]/.test(text) || !/[a-z]/.test(text)) continue;
    if (validateNewPassword(text, { admin: true, username }) === null) return text;
  }
  throw new Error('sem_senha'); // inalcançável na prática
}
