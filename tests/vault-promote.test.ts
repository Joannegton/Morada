import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addAdminLock,
  addLock,
  changeAdminPin,
  closeAdmin,
  createLockedVault,
  createSharedLockVault,
  isVaultHeaderV4,
  openAdminLock,
  openVaultLock,
  promoteFromShared,
  removeLock,
  rewrapAllLocks,
  type VaultHeaderV4,
} from '../src/crypto/locks';
import { decryptJson, encryptJson, isGuessablePin, randomBytes, WrongPinError } from '../src/crypto/vault';
import { UserError, VaultTamperedError } from '../src/errors';

const SHARED = 'Chuva 583907!';
const SHARED_NEW = 'Chuva 916254!';
const SIND = 'Ponte de vidro 4829!';
const OTHER = 'Sol de inverno 7301!';
const THIRD = 'Chuva 9153728460!';

// Poucas iterações só aqui; o cabeçalho continua dizendo 600 mil (produção).
const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
beforeAll(() => {
  crypto.subtle.deriveKey = ((algorithm: Pbkdf2Params, ...rest: unknown[]) =>
    (originalDeriveKey as (...a: unknown[]) => Promise<CryptoKey>)(
      algorithm.name === 'PBKDF2' ? { ...algorithm, iterations: 1000 } : algorithm,
      ...rest,
    )) as typeof crypto.subtle.deriveKey;
});
afterAll(() => {
  crypto.subtle.deriveKey = originalDeriveKey;
});

it('os PINs de teste passam no R4', () => {
  for (const p of [SHARED, SHARED_NEW, SIND, OTHER, THIRD]) expect(isGuessablePin(p)).toBe(false);
});

async function sharedVault() {
  return createSharedLockVault(SHARED);
}

/** Roda `fn` com a administração da 0 aberta e zera M no fim. */
async function withZero<T>(header: VaultHeaderV4, fn: (a: Awaited<ReturnType<typeof openAdminLock>>) => Promise<T>): Promise<T> {
  const admin = await openAdminLock(header, 0, SHARED);
  try {
    return await fn(admin);
  } finally {
    closeAdmin(admin);
  }
}

describe('promoteFromShared', () => {
  it('a 0 sai: só o síndico, mesmo M, epoch + 1, formato válido', async () => {
    const { header, keys } = await sharedVault();
    const next = await withZero(header, (a) => promoteFromShared(header, a, SHARED, { number: 3, pin: SIND }));
    expect(isVaultHeaderV4(next)).toBe(true);
    expect(next.epoch).toBe(header.epoch + 1);
    expect(next.locks.map((l) => [l.number, l.wrappedSigning !== undefined])).toEqual([[3, true]]);
    expect(next.keyId).toEqual(header.keyId);
    const opened = await openVaultLock(next, 3, SIND);
    expect(opened.keyId).toEqual(keys.keyId);
    const blob = await encryptJson(keys.data, { x: 1 }, 'aad');
    expect(await decryptJson(opened.data, blob, 'aad')).toEqual({ x: 1 });
    await expect(openVaultLock(next, 0, SHARED)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('com a 0 mantida: sem administração, PIN novo, o antigo não abre', async () => {
    const { header } = await sharedVault();
    const next = await withZero(header, (a) => promoteFromShared(header, a, SHARED, { number: 3, pin: SIND }, { newPin: SHARED_NEW }));
    expect(isVaultHeaderV4(next)).toBe(true);
    expect(next.locks.map((l) => [l.number, l.wrappedSigning !== undefined])).toEqual([
      [0, false],
      [3, true],
    ]);
    await openVaultLock(next, 0, SHARED_NEW);
    await expect(openVaultLock(next, 0, SHARED)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openAdminLock(next, 0, SHARED_NEW)).rejects.toBeInstanceOf(UserError);
    const admin = await openAdminLock(next, 3, SIND);
    closeAdmin(admin);
  });

  it('a chave de assinatura antiga não vale no cabeçalho novo', async () => {
    const { header } = await sharedVault();
    let oldKey!: CryptoKey;
    const next = await withZero(header, (a) => {
      oldKey = a.signingKey;
      return promoteFromShared(header, a, SHARED, { number: 3, pin: SIND });
    });
    // Assinatura do cabeçalho antigo no corpo novo.
    await expect(openVaultLock({ ...next, signature: header.signature }, 3, SIND)).rejects.toBeInstanceOf(VaultTamperedError);
    // Assinatura feita pela chave antiga sobre outro conteúdo qualquer.
    const forged = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, oldKey, new Uint8Array([1, 2, 3])));
    await expect(openVaultLock({ ...next, signature: forged }, 3, SIND)).rejects.toBeInstanceOf(VaultTamperedError);
    // O cabeçalho antigo continua válido só para a âncora antiga: o PIN da 0 não abre o novo.
    await expect(openVaultLock(next, 0, SHARED)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('a administração aberta ANTES da promoção não opera o cabeçalho novo', async () => {
    const { header } = await sharedVault();
    const oldAdmin = await openAdminLock(header, 0, SHARED);
    try {
      const next = await promoteFromShared(header, oldAdmin, SHARED, { number: 3, pin: SIND }, { newPin: SHARED_NEW });
      await expect(addLock(next, oldAdmin, 8, OTHER)).rejects.toBeInstanceOf(VaultTamperedError);
      await expect(removeLock(next, oldAdmin, 0)).rejects.toBeInstanceOf(VaultTamperedError);
      await expect(rewrapAllLocks(next, oldAdmin, randomBytes(32), { keep: [3] })).rejects.toBeInstanceOf(VaultTamperedError);
    } finally {
      closeAdmin(oldAdmin);
    }
  });

  it('síndico com a mesma senha da 0 (cofre compartilhado de 10+ dígitos) é recusado', async () => {
    const { header } = await createSharedLockVault(SIND);
    const admin = await openAdminLock(header, 0, SIND);
    try {
      await expect(promoteFromShared(header, admin, SIND, { number: 3, pin: SIND })).rejects.toBeInstanceOf(UserError);
      await promoteFromShared(header, admin, SIND, { number: 3, pin: OTHER });
    } finally {
      closeAdmin(admin);
    }
  });

  it('PIN compartilhado novo fácil (R4) é recusado', async () => {
    const { header } = await sharedVault();
    await withZero(header, async (a) => {
      await expect(promoteFromShared(header, a, SHARED, { number: 3, pin: SIND }, { newPin: '123456' })).rejects.toBeInstanceOf(UserError);
    });
  });

  it('confere o PIN atual da 0 dentro da primitiva', async () => {
    const { header } = await sharedVault();
    await withZero(header, async (a) => {
      await expect(promoteFromShared(header, a, SHARED_NEW, { number: 3, pin: SIND })).rejects.toBeInstanceOf(WrongPinError);
    });
  });

  it('recusa PINs iguais e números fora da faixa', async () => {
    const { header } = await sharedVault();
    await withZero(header, async (a) => {
      const bad = (s: { number: number; pin: string }, sh?: { newPin: string }, cur = SHARED) =>
        expect(promoteFromShared(header, a, cur, s, sh)).rejects.toBeInstanceOf(UserError);
      await bad({ number: 3, pin: SIND }, { newPin: SHARED });
      await bad({ number: 3, pin: SIND }, { newPin: SIND });
      await bad({ number: 3, pin: SHARED_NEW }, { newPin: SHARED_NEW });
      await bad({ number: 0, pin: SIND });
      await bad({ number: 100, pin: SIND });
      await bad({ number: -1, pin: SIND });
      await bad({ number: 1.5, pin: SIND });
      await bad({ number: 3, pin: '482915307' }); // 9 dígitos (administração pede 12)
      await bad({ number: 3, pin: SIND }, { newPin: '12' });
    });
  });

  it('recusa cabeçalho que não é exatamente [0 admin]', async () => {
    const { header: oneAdmin } = await createLockedVault(1, SIND);
    const admin1 = await openAdminLock(oneAdmin, 1, SIND);
    try {
      await expect(promoteFromShared(oneAdmin, admin1, SIND, { number: 3, pin: OTHER })).rejects.toBeInstanceOf(UserError);
      const two = await addLock(oneAdmin, admin1, 7, OTHER);
      await expect(promoteFromShared(two, admin1, SIND, { number: 3, pin: THIRD })).rejects.toBeInstanceOf(UserError);
    } finally {
      closeAdmin(admin1);
    }
    // Já promovido (0 comum + síndico): não promove de novo.
    const { header } = await sharedVault();
    const promoted = await withZero(header, (a) => promoteFromShared(header, a, SHARED, { number: 3, pin: SIND }, { newPin: SHARED_NEW }));
    const admin3 = await openAdminLock(promoted, 3, SIND);
    try {
      await expect(promoteFromShared(promoted, admin3, SIND, { number: 4, pin: OTHER })).rejects.toBeInstanceOf(UserError);
    } finally {
      closeAdmin(admin3);
    }
  });

  it('recusa administração de outro cofre', async () => {
    const { header } = await sharedVault();
    const other = await createSharedLockVault(SHARED);
    const adminOther = await openAdminLock(other.header, 0, SHARED);
    try {
      await expect(promoteFromShared(header, adminOther, SHARED, { number: 3, pin: SIND })).rejects.toBeInstanceOf(VaultTamperedError);
    } finally {
      closeAdmin(adminOther);
    }
  });
});

describe('addAdminLock', () => {
  async function promoted() {
    const { header } = await sharedVault();
    return withZero(header, (a) => promoteFromShared(header, a, SHARED, { number: 3, pin: SIND }));
  }

  it('cria já de administração, na âncora atual', async () => {
    const h = await promoted();
    const next = await addAdminLock(h, 3, SIND, 5, OTHER);
    expect(isVaultHeaderV4(next)).toBe(true);
    expect(next.epoch).toBe(h.epoch + 1);
    expect(next.locks.map((l) => [l.number, l.wrappedSigning !== undefined])).toEqual([
      [3, true],
      [5, true],
    ]);
    const admin = await openAdminLock(next, 5, OTHER);
    closeAdmin(admin);
    await openVaultLock(next, 3, SIND);
  });

  it('recusas', async () => {
    const h = await promoted();
    await expect(addAdminLock(h, 3, SIND, 5, '482915307')).rejects.toBeInstanceOf(UserError); // 9 dígitos (administração pede 12)
    await expect(addAdminLock(h, 3, SIND, 0, OTHER)).rejects.toBeInstanceOf(UserError);
    await expect(addAdminLock(h, 3, SIND, 100, OTHER)).rejects.toBeInstanceOf(UserError);
    await expect(addAdminLock(h, 3, SIND, 3, OTHER)).rejects.toBeInstanceOf(UserError); // já existe
    await expect(addAdminLock(h, 3, OTHER, 5, THIRD)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('recusa enquanto a 0 for de administração', async () => {
    const { header } = await sharedVault();
    await expect(addAdminLock(header, 0, SHARED, 5, OTHER)).rejects.toBeInstanceOf(UserError);
  });
});

describe('createLockedVault e changeAdminPin', () => {
  it('createLockedVault recusa o nº 0 (só createSharedLockVault)', async () => {
    await expect(createLockedVault(0, SIND)).rejects.toBeInstanceOf(UserError);
  });

  it('baseEpoch: epoch = base + 1 e valida a faixa', async () => {
    const { header } = await createLockedVault(2, SIND, { baseEpoch: 41 });
    expect(header.epoch).toBe(42);
    const edge = await createLockedVault(2, SIND, { baseEpoch: 1_000_000 });
    expect(edge.header.epoch).toBe(1_000_001);
    for (const bad of [-1, 1.5, 1_000_001, Number.NaN, Infinity]) {
      await expect(createLockedVault(2, SIND, { baseEpoch: bad })).rejects.toThrow();
    }
    expect((await createLockedVault(2, SIND)).header.epoch).toBe(1);
  });

  it('changeAdminPin recusa PIN novo igual ao atual', async () => {
    const { header } = await createLockedVault(2, SIND);
    await expect(changeAdminPin(header, 2, SIND, SIND)).rejects.toBeInstanceOf(UserError);
    const next = await changeAdminPin(header, 2, SIND, OTHER);
    await openVaultLock(next, 2, OTHER);
  });
});
