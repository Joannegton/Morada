import { UserError } from '../errors';
import { openVaultLock, type VaultHeaderV4 } from '../crypto/locks';
import { openVault, WrongPinError, type VaultKeys } from '../crypto/vault';
import { browserCoordinator, type TabCoordinator } from './coordination';
import { lockoutDelayMs, readLockout, writeLockout, type Db, type LockoutState } from './database';
import { assertNotDowngraded, readStoredHeader, type StoredVaultHeader } from './vault-header';

export type PinAttempt =
  | { ok: true; key: VaultKeys }
  | { ok: false; reason: 'wrong'; failures: number; lockedUntil: number }
  | { ok: false; reason: 'locked'; lockedUntil: number };

// Serializa o passo "ler bloqueio + gravar falha" por banco, para tentativas simultâneas não perderem contagem.
const reservations = new WeakMap<Db, Promise<unknown>>();
function serialized<T>(db: Db, task: () => Promise<T>): Promise<T> {
  const run = (reservations.get(db) ?? Promise.resolve()).then(task, task);
  reservations.set(db, run.catch(() => {}));
  return run;
}

// A fechadura que abriu fica amarrada às chaves devolvidas (opaco: só `Session.open` e a migração leem/gravam).
const openedLocks = new WeakMap<object, number>();

function bindOpenedLock<K extends object>(keys: K, lock: number): K {
  if (openedLocks.has(keys)) throw new Error('Chaves já amarradas a uma fechadura.');
  openedLocks.set(keys, lock);
  return keys;
}

/** Só para a migração (ID-057d) e a criação do cofre: amarra as chaves à fechadura nº 0. Recusa reamarrar. */
export function bindSharedLock<K extends object>(keys: K): K {
  return bindOpenedLock(keys, 0);
}

/**
 * Restauração em aparelho vazio (ID-058c): amarra as chaves à fechadura do síndico recém-criada. O número vem do próprio cabeçalho
 * (que precisa ter UMA fechadura, de 1 a 99), nunca de quem chama. Recusa reamarrar.
 */
export function bindNewLock<K extends object>(keys: K, header: Pick<VaultHeaderV4, 'locks'>): K {
  const only = header.locks[0];
  if (header.locks.length !== 1 || !only || !Number.isInteger(only.number) || only.number < 1 || only.number > 99) {
    throw new Error('Cabeçalho sem uma única fechadura de pessoa.');
  }
  return bindOpenedLock(keys, only.number);
}

/** Fechadura que abriu estas chaves (v4), ou undefined se as chaves não vieram de um desbloqueio por fechadura. */
export function openedLockOf(keys: object): number | undefined {
  return openedLocks.get(keys);
}

export interface AttemptOptions {
  /**
   * Número da fechadura (cofre v4). Ignorado no v1/v2. OBRIGATÓRIO no v4 (sem padrão): usuário desconhecido passa um número
   * inexistente (-1), que cai no caminho falso de `findLock`, e nunca na fechadura 0.
   */
  lock?: number;
}

/**
 * Confere o PIN contra o cabeçalho gravado, com bloqueio progressivo persistido.
 * A falha é gravada ANTES de derivar a chave (pessimista) e zerada se o PIN estiver certo.
 * Durante o bloqueio não deriva a chave nem soma falha.
 * Cofre v4 (fechaduras): `opts.lock` é o número da fechadura (obrigatório). O bloqueio continua GLOBAL (um contador por cofre).
 */
export async function attemptPin(
  db: Db,
  pin: string,
  now: () => number = Date.now,
  coord: TabCoordinator = browserCoordinator(),
  opts: AttemptOptions = {},
): Promise<PinAttempt> {
  const r = await attemptWith(
    db,
    pin,
    async (p, h, lock, bind) => (h.version === 4 ? bind(await openVaultLock(h, lock, p)) : openVault(p, h)),
    now,
    coord,
    opts,
  );
  return r.ok ? { ok: true, key: r.value } : r;
}

/**
 * Mesmo bloqueio progressivo, mas com o que fazer com o PIN à escolha (`open` lança WrongPinError se errado). Serve para
 * quem precisa do resultado da própria derivação (ex.: M para o pareamento) sem derivar o PBKDF2 duas vezes.
 */
export async function attemptWith<T>(
  db: Db,
  pin: string,
  open: (pin: string, header: StoredVaultHeader, lock: number, bind: <K extends object>(keys: K) => K) => Promise<T>,
  now: () => number = Date.now,
  coord: TabCoordinator = browserCoordinator(),
  opts: AttemptOptions = {},
): Promise<{ ok: true; value: T } | Exclude<PinAttempt, { ok: true }>> {
  const reserved = await reserve(db, now, coord, opts, 1);
  if (reserved.locked) return { ok: false, reason: 'locked', lockedUntil: reserved.lockedUntil };

  try {
    const lock = opts.lock ?? 0; // só v1/v2 (ignorado lá); no v4 já foi exigido acima
    // `bind` amarra chaves à fechadura que este PIN abre; só quem recebe o resultado da abertura o usa (nunca um número solto).
    const value = await open(pin, reserved.header, lock, (keys) => bindOpenedLock(keys, lock));
    await resetLockout(db, coord);
    return { ok: true, value };
  } catch (e) {
    if (!(e instanceof WrongPinError)) {
      // Falha interna (não é PIN errado): devolve só a falha que esta tentativa reservou.
      await releaseReservation(db, reserved, coord).catch(() => {});
      throw e;
    }
    return { ok: false, reason: 'wrong', failures: reserved.failures, lockedUntil: reserved.lockedUntil };
  }
}

/** Reserva `count` falhas de uma vez (uma só checagem de bloqueio), na trava entre abas; o PBKDF2 roda fora dela. */
async function reserve(db: Db, now: () => number, coord: TabCoordinator, opts: AttemptOptions, count: number) {
  return serialized(db, () => coord.withWriteLock(async () => {
    const state = await readLockout(db);
    if (state.lockedUntil > now()) return { locked: true as const, lockedUntil: state.lockedUntil };
    const header = await readStoredHeader(db);
    if (!header) throw new UserError('Dados não encontrados. Feche e abra o app.');
    await assertNotDowngraded(db, header);
    // Erro de programação, antes de gravar a falha: no v4 quem chama diz a fechadura (nunca um padrão 0).
    if (header.version === 4 && opts.lock === undefined) throw new Error('Cofre v4: informe a fechadura.');
    const failures = state.failures + count;
    const lockedUntil = now() + lockoutDelayMs(failures);
    await writeLockout(db, { failures, lockedUntil });
    return { locked: false as const, header, failures, lockedUntil, previous: state, count };
  }));
}

/**
 * Rodada com várias fechaduras (modo degradado do login): reserva as N falhas ANTES, com uma só checagem de bloqueio, e roda as N
 * derivações sem checar de novo. Sucesso zera o bloqueio; erro interno devolve as N reservas; tudo errado deixa as N contadas.
 * `open` lança WrongPinError para a fechadura que não vale (conta e segue).
 */
export async function attemptRound<T>(
  db: Db,
  pin: string,
  locks: readonly number[],
  open: (pin: string, header: StoredVaultHeader, lock: number, bind: <K extends object>(keys: K) => K) => Promise<T>,
  now: () => number = Date.now,
  coord: TabCoordinator = browserCoordinator(),
): Promise<{ ok: true; value: T } | Exclude<PinAttempt, { ok: true }>> {
  const reserved = await reserve(db, now, coord, { lock: locks[0] }, Math.max(1, locks.length));
  if (reserved.locked) return { ok: false, reason: 'locked', lockedUntil: reserved.lockedUntil };
  try {
    for (const lock of locks) {
      try {
        const value = await open(pin, reserved.header, lock, (keys) => bindOpenedLock(keys, lock));
        await resetLockout(db, coord);
        return { ok: true, value };
      } catch (e) {
        if (!(e instanceof WrongPinError)) throw e;
      }
    }
  } catch (e) {
    await releaseReservation(db, reserved, coord).catch(() => {});
    throw e;
  }
  return { ok: false, reason: 'wrong', failures: reserved.failures, lockedUntil: reserved.lockedUntil };
}

/** Zera o bloqueio (PIN certo ou backup restaurado), na trava entre abas. */
export function resetLockout(db: Db, coord: TabCoordinator = browserCoordinator()): Promise<void> {
  return coord.withWriteLock(() => writeLockout(db, { failures: 0, lockedUntil: 0 }));
}

/** Desfaz a reserva desta tentativa sobre o estado ATUAL (outra aba pode ter somado falhas desde então). */
function releaseReservation(
  db: Db,
  r: { failures: number; lockedUntil: number; previous: LockoutState; count: number },
  coord: TabCoordinator,
): Promise<void> {
  return coord.withWriteLock(async () => {
    const now = await readLockout(db);
    await writeLockout(db, {
      failures: Math.max(0, now.failures - r.count),
      lockedUntil: now.lockedUntil === r.lockedUntil ? r.previous.lockedUntil : now.lockedUntil,
    });
  });
}

export async function lockedUntil(db: Db): Promise<number> {
  return (await readLockout(db)).lockedUntil;
}

/** Erro para mostrar quando `attemptWith`/`attemptPin` não abriu: PIN errado (já contado) ou bloqueio em andamento. */
export function pinFailure(r: Exclude<PinAttempt, { ok: true }>): Error {
  return r.reason === 'wrong' ? new WrongPinError() : new UserError('Muitas tentativas. Aguarde.');
}
