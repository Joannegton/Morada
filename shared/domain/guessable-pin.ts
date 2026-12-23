/** R4 do PIN numérico (puro): usado pelo cofre (v1/v2/migração) e pela regra da senha (digitos). */

function isRealDate(day: number, month: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; // fevereiro: 29 (ano não conhecido)
  return day <= days[month - 1]!;
}

const isModernYear = (year: number) => year >= 1900 && year <= 2100;

/** Sequências de teclado comuns do teclado numérico (6 ou mais dígitos); vale se o PIN as contém. */
const KEYPAD_PATTERNS = [
  '147258', '258369', '147369', '159753', '357159', '753951', '369258', '852456', '741852', '963852',
  '741963', '963741', '789456', '123654', '321654', '456123', '654123', '789123', '987123', '951753',
];

/**
 * R4: PIN óbvio. Recusa (só para PIN NOVO):
 * - data DDMMAA (6 dígitos), DDMMAAAA ou AAAAMMDD (8) com dia e mês válidos e ano de 1900 a 2100 (310299 e 320199 passam);
 * - palíndromo (123321);
 * - pares repetidos (112233, 886644): cada dígito duplicado, 2 ou mais pares. É um caso à parte dos blocos, porque o
 *   bloco "11" repetido só cobre 111111;
 * - bloco de 2 a n/2 dígitos que se repete inteiro (121212, 123123, 12341234);
 * - sequência de passo constante 2, 3, 4, 6, 7 ou 8 mod 10 (135791, 147036); passos 1 e 9 já saem na regra de sequências;
 * - lista curta de sequências de teclado (147258, 159753...).
 */
export function isGuessablePin(pin: string): boolean {
  const n = pin.length;
  if (n === 6 || n === 8) {
    const day = Number(pin.slice(0, 2));
    const month = Number(pin.slice(2, 4));
    if (isRealDate(day, month) && (n === 6 || isModernYear(Number(pin.slice(4))))) return true;
  }
  if (n === 8 && isModernYear(Number(pin.slice(0, 4))) && isRealDate(Number(pin.slice(6)), Number(pin.slice(4, 6)))) return true;
  if (pin === [...pin].reverse().join('')) return true;
  if (n >= 4 && n % 2 === 0 && /^(?:(\d)\1)+$/.test(pin)) return true;
  for (let size = 2; size <= n / 2; size++) {
    if (n % size === 0 && pin.slice(0, size).repeat(n / size) === pin) return true;
  }
  const steps = new Set<number>();
  for (let i = 1; i < n; i++) steps.add((Number(pin[i]) - Number(pin[i - 1]) + 10) % 10);
  if (steps.size === 1 && [2, 3, 4, 6, 7, 8].some((st) => steps.has(st))) return true;
  return KEYPAD_PATTERNS.some((k) => pin.includes(k));
}
