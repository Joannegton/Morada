import { UserError } from '../errors';
import { openVault, WrongPinError, type VaultHeader, type VaultKeys } from '../crypto/vault';
import { browserCoordinator, type TabCoordinator } from './coordination';
import { lockoutDelayMs, readLockout, readVaultHeader, writeLockout, type Db, type LockoutState } from './database';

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

/**
 * Confere o PIN contra o cabeçalho gravado, com bloqueio progressivo persistido.
 * A falha é gravada ANTES de derivar a chave (pessimista) e zerada se o PIN estiver certo.
 * Durante o bloqueio não deriva a chave nem soma falha.
 */
export async function attemptPin(
  db: Db,
  pin: string,
  now: () => number = Date.now,
  coord: TabCoordinator = browserCoordinator(),
): Promise<PinAttempt> {
  const r = await attemptWith(db, pin, openVault, now, coord);
  return r.ok ? { ok: true, key: r.value } : r;
}

/**
 * Mesmo bloqueio progressivo, mas com o que fazer com o PIN à escolha (`open` lança WrongPinError se errado). Serve para
 * quem precisa do resultado da própria derivação (ex.: M para o pareamento) sem derivar o PBKDF2 duas vezes.
 */
export async function attemptWith<T>(
  db: Db,
  pin: string,
  open: (pin: string, header: VaultHeader) => Promise<T>,
  now: () => number = Date.now,
  coord: TabCoordinator = browserCoordinator(),
): Promise<{ ok: true; value: T } | Exclude<PinAttempt, { ok: true }>> {
  // Só a reserva (ler/gravar bloqueio) fica na trava entre abas; o PBKDF2 roda fora dela.
  const reserved = await serialized(db, () => coord.withWriteLock(async () => {
    const state = await readLockout(db);
    if (state.lockedUntil > now()) return { locked: true as const, lockedUntil: state.lockedUntil };
    const header = await readVaultHeader(db);
    if (!header) throw new UserError('Dados não encontrados. Feche e abra o app.');
    // Cabeçalho de versão que este código não conhece (app mais novo em outra aba): não conta tentativa errada.
    if ((header.version as number) !== 1 && (header.version as number) !== 2) {
      throw new UserError('O app foi atualizado. Recarregue a página.');
    }
    const failures = state.failures + 1;
    const lockedUntil = now() + lockoutDelayMs(failures);
    await writeLockout(db, { failures, lockedUntil });
    return { locked: false as const, header, failures, lockedUntil, previous: state };
  }));
  if (reserved.locked) return { ok: false, reason: 'locked', lockedUntil: reserved.lockedUntil };

  try {
    const value = await open(pin, reserved.header);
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

/** Zera o bloqueio (PIN certo ou backup restaurado), na trava entre abas. */
export function resetLockout(db: Db, coord: TabCoordinator = browserCoordinator()): Promise<void> {
  return coord.withWriteLock(() => writeLockout(db, { failures: 0, lockedUntil: 0 }));
}

/** Desfaz a reserva desta tentativa sobre o estado ATUAL (outra aba pode ter somado falhas desde então). */
function releaseReservation(
  db: Db,
  r: { failures: number; lockedUntil: number; previous: LockoutState },
  coord: TabCoordinator,
): Promise<void> {
  return coord.withWriteLock(async () => {
    const now = await readLockout(db);
    await writeLockout(db, {
      failures: Math.max(0, now.failures - 1),
      lockedUntil: now.lockedUntil === r.lockedUntil ? r.previous.lockedUntil : now.lockedUntil,
    });
  });
}

export async function lockedUntil(db: Db): Promise<number> {
  return (await readLockout(db)).lockedUntil;
}
