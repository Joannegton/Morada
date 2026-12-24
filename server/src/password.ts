import { randomBytes, scrypt } from 'node:crypto';
import { nfkc } from '../../shared/domain/password.ts';
import { HttpError } from './http-error.ts';
import { safeEqual } from './util.ts';

/**
 * Hash de senha: scrypt do `node:crypto` (S10). Formato `scrypt$<log2 N>$<r>$<p>$<sal b64>$<hash b64>`: os parâmetros vão
 * junto, então dá para subir o custo sem invalidar hashes antigos. A senha entra na forma NFKC (a mesma que as regras de
 * senha avaliam).
 * Ao subir o custo (DEFAULT_SCRYPT_PARAMS), o hash antigo continua valendo; o plano é regravar o hash com os parâmetros
 * novos no próximo login certo (ainda não implementado: falta um `setPassword` que não mexa em must_change_password).
 */
export interface ScryptParams {
  logN: number;
  r: number;
  p: number;
}

/** N=2^15, r=8, p=3: 32 MiB por cálculo, alvo de 100 a 300 ms na VPS (medir no teste de carga do PR 3). */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { logN: 15, r: 8, p: 3 };
const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const MAXMEM = 64 * 1024 * 1024;

export type Derive = (password: string, salt: Buffer, params: ScryptParams) => Promise<Buffer>;

export const scryptDerive: Derive = (password, salt, { logN, r, p }) =>
  new Promise((resolve, reject) => {
    scrypt(nfkc(password), salt, KEY_LENGTH, { N: 2 ** logN, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
  });

export interface PasswordServiceOptions {
  params?: ScryptParams;
  /** Cálculos simultâneos (S5: 2). */
  concurrency?: number;
  /** Esperando na fila; acima disso, 503 (S5: 20). */
  maxQueue?: number;
  /** Só para testes (espião, atraso). */
  derive?: Derive;
}

export interface PasswordService {
  readonly params: ScryptParams;
  hash(password: string): Promise<string>;
  /** Falso para hash malformado ou com parâmetros fora do aceitável (nunca lança por isso). */
  verify(password: string, stored: string): Promise<boolean>;
  /** Mesmo custo de `verify` contra um hash falso, para usuário inexistente (o tempo não denuncia quem existe). */
  verifyDummy(password: string): Promise<void>;
}

function busy(): HttpError {
  return new HttpError(503, 'servidor_ocupado', {}, { 'Retry-After': '2' });
}

export function createPasswordService(opts: PasswordServiceOptions = {}): PasswordService {
  const params = opts.params ?? DEFAULT_SCRYPT_PARAMS;
  const concurrency = opts.concurrency ?? 2;
  const maxQueue = opts.maxQueue ?? 20;
  const derive = opts.derive ?? scryptDerive;
  let active = 0;
  const waiting: (() => void)[] = [];

  /** Fila com teto: o scrypt é caro e a API tem pouca memória. Acima do teto, 503 rápido. */
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active < concurrency) active++;
    else {
      if (waiting.length >= maxQueue) throw busy();
      await new Promise<void>((resolve) => waiting.push(resolve)); // a vaga é passada adiante, sem soltar `active`
    }
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  const encode = (p: ScryptParams, salt: Buffer, key: Buffer): string =>
    `scrypt$${p.logN}$${p.r}$${p.p}$${salt.toString('base64')}$${key.toString('base64')}`;

  async function hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_LENGTH);
    return run(async () => encode(params, salt, await derive(password, salt, params)));
  }

  function parse(stored: string): { p: ScryptParams; salt: Buffer; key: Buffer } | null {
    const m = stored.match(/^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9+/]{22,24}={0,2})\$([A-Za-z0-9+/]{43}=)$/);
    if (!m) return null;
    const p = { logN: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
    if (p.logN < 10 || p.logN > 16 || p.r < 1 || p.r > 16 || p.p < 1 || p.p > 8) return null;
    const salt = Buffer.from(m[4]!, 'base64');
    const key = Buffer.from(m[5]!, 'base64');
    return salt.length === SALT_LENGTH && key.length === KEY_LENGTH ? { p, salt, key } : null;
  }

  // Hash falso com os mesmos parâmetros, calculado já na criação e FORA da fila: uma recusa por fila cheia (503) nunca pode
  // ficar guardada nele, senão usuário inexistente daria 503 e existente 401 (oráculo de contas). Se falhar, recalcula.
  async function makeDummy(): Promise<string> {
    const salt = randomBytes(SALT_LENGTH);
    return encode(params, salt, await derive(randomBytes(16).toString('base64'), salt, params));
  }
  let dummy: Promise<string> | null = null;
  function dummyHash(): Promise<string> {
    const p = (dummy ??= makeDummy());
    p.catch(() => {
      if (dummy === p) dummy = null;
    });
    return p;
  }
  dummyHash().catch(() => {}); // aquece na criação

  async function verify(password: string, stored: string): Promise<boolean> {
    const parsed = parse(stored);
    if (!parsed) {
      await verifyDummy(password); // formato desconhecido: mesmo custo, resposta falsa
      return false;
    }
    try {
      const key = await run(() => derive(password, parsed.salt, parsed.p));
      return safeEqual(key, parsed.key);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return false; // parâmetros que o scrypt recusa (memória): hash inválido
    }
  }

  async function verifyDummy(password: string): Promise<void> {
    const parsed = parse(await dummyHash());
    if (parsed) await run(() => derive(password, parsed.salt, parsed.p));
  }

  return { params, hash, verify, verifyDummy };
}
