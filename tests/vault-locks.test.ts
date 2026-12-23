import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  addLock,
  changeAdminPin,
  changeLockPin,
  closeAdmin,
  createLockedVault,
  createSharedLockVault,
  grantAdmin,
  isVaultHeaderV4,
  openAdminLock,
  openVaultLock,
  removeLock,
  revokeAdmin,
  rewrapAllLocks,
  rotateAdminKey,
  sameVaultHeaderV4,
  unwrapLockMasterBytes,
  vaultEpoch,
  type VaultHeaderV4,
} from '../src/crypto/locks';
import { decryptJson, deriveKek, encryptJson, randomBytes, WrongPinError } from '../src/crypto/vault';
import { UserError, VaultTamperedError } from '../src/errors';

const PIN_A = 'Ponte de vidro 4829!';
const PIN_B = 'Sol de inverno 7301!';
const PIN_C = 'Chuva 9153728460!';
const PIN_D = 'Chuva 2618473950!';
const PIN_E = 'Chuva 5047291863!';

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

/** Cofre com as fechaduras 0 (admin, PIN_A), 7 (PIN_B) e 42 (PIN_C). */
async function threeLocks() {
  const { header, keys } = await createLockedVault(1, PIN_A);
  const admin = await openAdminLock(header, 1, PIN_A);
  try {
    const h2 = await addLock(header, admin, 7, PIN_B);
    const h3 = await addLock(h2, admin, 42, PIN_C);
    return { header: h3, keys };
  } finally {
    closeAdmin(admin);
  }
}

const clone = (h: VaultHeaderV4): VaultHeaderV4 => structuredClone(h);
const invalidEpoch = (h: VaultHeaderV4) => expect(isVaultHeaderV4({ ...h, epoch: -1 })).toBe(false);
const flip = (b: ArrayBuffer | Uint8Array, i = 0) => {
  const view = b instanceof Uint8Array ? b : new Uint8Array(b);
  view[i]! ^= 1;
};
/** Erro do tipo "cofre alterado/inválido": UserError que não é PIN errado. */
async function expectRefused(p: Promise<unknown>, type: typeof UserError = UserError) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(type);
  expect(err).not.toBeInstanceOf(WrongPinError);
}
const withAdmin = async <T>(h: VaultHeaderV4, n: number, pin: string, fn: (a: Awaited<ReturnType<typeof openAdminLock>>) => Promise<T>) => {
  const a = await openAdminLock(h, n, pin);
  try {
    return await fn(a);
  } finally {
    closeAdmin(a);
  }
};

describe('cofre com várias fechaduras', () => {
  it('round-trip: cada pessoa abre com o seu número e PIN, e todas chegam ao mesmo M', async () => {
    const { header, keys } = await threeLocks();
    expect(header.version).toBe(4);
    expect(header.locks.map((l) => l.number)).toEqual([1, 7, 42]);
    const blob = await encryptJson(keys.data, { ok: 1 }, 'ctx');
    for (const [n, pin] of [[1, PIN_A], [7, PIN_B], [42, PIN_C]] as const) {
      const k = await openVaultLock(header, n, pin);
      expect(await decryptJson(k.data, blob, 'ctx')).toEqual({ ok: 1 });
      expect(Array.from(k.keyId)).toEqual(Array.from(keys.keyId));
    }
    expect(isVaultHeaderV4(header)).toBe(true);
  });

  it('PIN errado e número errado falham do mesmo jeito', async () => {
    const { header } = await threeLocks();
    await expect(openVaultLock(header, 7, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVaultLock(header, 1, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVaultLock(header, 8, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVaultLock(header, 100, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVaultLock(header, -1, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('adicionar e remover não mudam M nem recifram nada; a removida não abre mais', async () => {
    const { header, keys } = await threeLocks();
    const blob = await encryptJson(keys.data, { a: 2 }, 'ctx');
    const less = await withAdmin(header, 1, PIN_A, (a) => removeLock(header, a, 7));
    expect(less.locks.map((l) => l.number)).toEqual([1, 42]);
    expect(Array.from(less.keyId)).toEqual(Array.from(header.keyId));
    await expect(openVaultLock(less, 7, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    const k = await openVaultLock(less, 42, PIN_C);
    expect(await decryptJson(k.data, blob, 'ctx')).toEqual({ a: 2 });
    expect(header.locks.length).toBe(3); // o original não foi alterado
  });

  it('remover não corta quem guardou o cabeçalho antigo; reinserir a fechadura no novo quebra a assinatura', async () => {
    const { header } = await threeLocks();
    const less = await withAdmin(header, 1, PIN_A, (a) => removeLock(header, a, 7));
    await openVaultLock(header, 7, PIN_B); // cópia antiga continua abrindo o M antigo
    const back: VaultHeaderV4 = { ...less, locks: [...less.locks, header.locks[1]!].sort((a, b) => a.number - b.number) };
    await expectRefused(openVaultLock(back, 1, PIN_A), VaultTamperedError);
  });

  it('regras: número repetido, fora da faixa, PIN curto, remover inexistente, a última e o último admin', async () => {
    const { header } = await createLockedVault(5, PIN_A);
    await withAdmin(header, 5, PIN_A, async (a) => {
      await expect(addLock(header, a, 5, PIN_B)).rejects.toBeInstanceOf(UserError);
      await expect(addLock(header, a, 100, PIN_B)).rejects.toBeInstanceOf(UserError);
      await expect(addLock(header, a, 1.5, PIN_B)).rejects.toBeInstanceOf(UserError);
      await expect(addLock(header, a, 6, '')).rejects.toBeInstanceOf(UserError);
      await expect(addLock(header, a, 6, '1234')).rejects.toBeInstanceOf(UserError);
      await expect(removeLock(header, a, 9)).rejects.toBeInstanceOf(UserError);
      await expect(removeLock(header, a, 5)).rejects.toBeInstanceOf(UserError);
      await expect(changeLockPin(header, a, 5, PIN_D)).rejects.toBeInstanceOf(UserError); // admin usa changeAdminPin
      await expect(revokeAdmin(header, a, 5)).rejects.toBeInstanceOf(UserError);
    });
    await expect(createLockedVault(100, PIN_A)).rejects.toBeInstanceOf(UserError);
    await expect(createLockedVault(1, '')).rejects.toBeInstanceOf(UserError);
    await expect(createLockedVault(1, '12')).rejects.toBeInstanceOf(UserError);
    await expect(changeAdminPin(header, 5, PIN_A, '12')).rejects.toBeInstanceOf(UserError);
    // Dois admins: ainda assim não dá para remover o último administrador se o outro for comum.
    const two = await withAdmin(header, 5, PIN_A, (a) => addLock(header, a, 6, PIN_B));
    await withAdmin(two, 5, PIN_A, async (a) => {
      await expect(removeLock(two, a, 5)).rejects.toBeInstanceOf(UserError);
    });
  });

  it('quem não é de administração não consegue assinar nem abrir como administrador', async () => {
    const { header } = await threeLocks();
    await expectRefused(openAdminLock(header, 7, PIN_B));
    await expect(openAdminLock(header, 7, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('redefinir o PIN de uma fechadura comum vale só para ela e deixa as outras iguais byte a byte', async () => {
    const { header } = await threeLocks();
    const next = await withAdmin(header, 1, PIN_A, (a) => changeLockPin(header, a, 7, PIN_D));
    await expect(openVaultLock(next, 7, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    await openVaultLock(next, 7, PIN_D);
    await openVaultLock(next, 1, PIN_A);
    const only = (h: VaultHeaderV4, n: number): VaultHeaderV4 => ({ ...h, signature: header.signature, epoch: header.epoch, locks: h.locks.filter((l) => l.number === n) });
    for (const n of [1, 42]) expect(sameVaultHeaderV4(only(header, n), only(next, n))).toBe(true);
    expect(sameVaultHeaderV4(only(header, 7), only(next, 7))).toBe(false);
  });

  it('administrador troca o próprio PIN e continua administrando', async () => {
    const { header } = await threeLocks();
    const next = await changeAdminPin(header, 1, PIN_A, PIN_D);
    await expect(openVaultLock(next, 1, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
    await openVaultLock(next, 7, PIN_B);
    await withAdmin(next, 1, PIN_D, async (a) => {
      expect((await addLock(next, a, 9, PIN_B)).locks.length).toBe(4);
    });
    await expect(changeAdminPin(header, 1, PIN_B, PIN_D)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('conceder e retirar administração', async () => {
    const { header } = await threeLocks();
    const granted = await grantAdmin(header, 1, PIN_A, 7, PIN_B);
    await expect(grantAdmin(header, 1, PIN_A, 7, PIN_C)).rejects.toBeInstanceOf(WrongPinError);
    await expect(grantAdmin(granted, 1, PIN_A, 7, PIN_B)).rejects.toBeInstanceOf(UserError);
    await withAdmin(granted, 7, PIN_B, async (a7) => {
      const added = await addLock(granted, a7, 9, PIN_D); // o 7 também assina
      await openVaultLock(added, 9, PIN_D);
    });
    const revoked = await withAdmin(granted, 1, PIN_A, (a) => revokeAdmin(granted, a, 7));
    await expectRefused(openAdminLock(revoked, 7, PIN_B));
    await openVaultLock(revoked, 7, PIN_B);
  });

  it('rewrapAllLocks: M novo para as fechaduras da lista, sem nenhum PIN; as de fora saem', async () => {
    const { header, keys } = await threeLocks();
    const oldBlob = await encryptJson(keys.data, { velho: 1 }, 'ctx');
    const newM = randomBytes(32);
    const next = await withAdmin(header, 1, PIN_A, (a) => rewrapAllLocks(header, a, newM, { keep: [1, 42] }));
    newM.fill(0);
    expect(isVaultHeaderV4(next.header)).toBe(true);
    expect(next.header.locks.map((l) => l.number)).toEqual([1, 42]);
    expect(Array.from(next.header.keyId)).not.toEqual(Array.from(header.keyId));
    const fresh = await encryptJson(next.keys.data, { novo: 1 }, 'ctx');
    for (const [n, pin] of [[1, PIN_A], [42, PIN_C]] as const) {
      const k = await openVaultLock(next.header, n, pin);
      expect(await decryptJson(k.data, fresh, 'ctx')).toEqual({ novo: 1 });
      await expect(decryptJson(k.data, oldBlob, 'ctx')).rejects.toBeDefined();
    }
    await expect(openVaultLock(next.header, 7, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    // Quem guardou a fechadura 7 e reinsere no cabeçalho novo não ganha o M novo: a assinatura quebra.
    const reinserted: VaultHeaderV4 = {
      ...next.header,
      locks: [next.header.locks[0]!, header.locks[1]!, next.header.locks[1]!],
    };
    await expectRefused(openVaultLock(reinserted, 1, PIN_A), VaultTamperedError);
    next.header.locks.forEach((l) => {
      const before = header.locks.find((x) => x.number === l.number)!;
      expect(Array.from(l.publicKey)).toEqual(Array.from(before.publicKey));
    });
  });

  it('rewrapAllLocks recusa lista inválida e cabeçalho inválido', async () => {
    const { header } = await threeLocks();
    await withAdmin(header, 1, PIN_A, async (a) => {
      const m = randomBytes(32);
      await expect(rewrapAllLocks(header, a, m, { keep: [] })).rejects.toBeInstanceOf(UserError);
      await expect(rewrapAllLocks(header, a, m, { keep: [0, 0] })).rejects.toBeInstanceOf(UserError);
      await expect(rewrapAllLocks(header, a, m, { keep: [0, 55] })).rejects.toBeInstanceOf(UserError);
      await expect(rewrapAllLocks(header, a, m, { keep: [7, 42] })).rejects.toBeInstanceOf(UserError); // sem admin
      const bad = clone(header);
      bad.locks[0]!.iterations = 50_000_000;
      await expectRefused(rewrapAllLocks(bad, a, m, { keep: [1] }));
      m.fill(0);
    });
  });

  it('rotateAdminKey: recria as fechaduras com PIN novo; o ex-administrador não volta com a âncora nem a fechadura antiga', async () => {
    const { header } = await threeLocks();
    const old = await openAdminLock(header, 1, PIN_A);
    try {
      const pins = [
        { number: 1, currentPin: PIN_A, newPin: PIN_D },
        { number: 42, currentPin: PIN_C, newPin: PIN_E },
      ];
      await expect(rotateAdminKey(header, old, [{ number: 1, currentPin: PIN_B, newPin: PIN_D }])).rejects.toBeInstanceOf(WrongPinError);
      await expect(rotateAdminKey(header, old, [{ number: 1, currentPin: PIN_A, newPin: PIN_A }])).rejects.toBeInstanceOf(UserError); // mesmo PIN
      await expect(rotateAdminKey(header, old, [{ number: 7, currentPin: PIN_B, newPin: PIN_E }])).rejects.toBeInstanceOf(UserError); // sem admin
      const next = await rotateAdminKey(header, old, pins);
      expect(next.locks.map((l) => l.number)).toEqual([1, 42]);
      // Salt e par novos em cada fechadura que ficou.
      for (const l of next.locks) {
        const before = header.locks.find((x) => x.number === l.number)!;
        expect(Array.from(l.salt)).not.toEqual(Array.from(before.salt));
        expect(Array.from(l.publicKey)).not.toEqual(Array.from(before.publicKey));
      }
      await openVaultLock(next, 42, PIN_E);
      await openVaultLock(next, 1, PIN_D);
      await expect(openVaultLock(next, 1, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
      await expect(openVaultLock(next, 42, PIN_C)).rejects.toBeInstanceOf(WrongPinError);
      await expectRefused(addLock(next, old, 9, PIN_D), VaultTamperedError); // a chave de assinatura antiga não vale mais
      await withAdmin(next, 1, PIN_D, async (a) => {
        expect((await addLock(next, a, 7, PIN_B)).locks.map((l) => l.number)).toEqual([1, 7, 42]);
      });

      // Cenário da PoC: o ex-administrador repõe no cabeçalho novo a âncora ou a fechadura antiga.
      const backAnchor = clone(next);
      backAnchor.locks[0]!.wrappedAnchor = header.locks[0]!.wrappedAnchor;
      await expect(openVaultLock(backAnchor, 1, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
      await expect(openVaultLock(backAnchor, 1, PIN_D)).rejects.toBeInstanceOf(WrongPinError);
      const backLock = clone(next);
      backLock.locks[0] = structuredClone(header.locks[0]!);
      await expectRefused(openVaultLock(backLock, 1, PIN_A), VaultTamperedError); // assinatura nova x âncora velha
      await expect(openVaultLock(backLock, 1, PIN_D)).rejects.toBeInstanceOf(WrongPinError);
      // E um cabeçalho antigo reassinado com a chave antiga: quem mudou de PIN não abre nele.
      const forged = await removeLock(header, old, 7);
      await expect(openVaultLock(forged, 42, PIN_E)).rejects.toBeInstanceOf(WrongPinError);
    } finally {
      closeAdmin(old);
    }
  });

  it('epoch sobe em toda operação, é assinada, e a adulterada quebra a assinatura', async () => {
    const { header } = await createLockedVault(1, PIN_A);
    expect(vaultEpoch(header)).toBe(1);
    const admin = await openAdminLock(header, 1, PIN_A);
    try {
      const h2 = await addLock(header, admin, 7, PIN_B);
      const h3 = await changeLockPin(h2, admin, 7, PIN_C);
      const h4 = await removeLock(h3, admin, 7);
      expect([h2, h3, h4].map(vaultEpoch)).toEqual([2, 3, 4]);
      const m = randomBytes(32);
      const re = await rewrapAllLocks(h4, admin, m, { keep: [1] });
      m.fill(0);
      expect(vaultEpoch(re.header)).toBe(5);
      const h6 = await rotateAdminKey(h4, admin, [{ number: 1, currentPin: PIN_A, newPin: PIN_D }]);
      expect(vaultEpoch(h6)).toBe(5);
      const back = clone(h3);
      back.epoch = 99; // epoch adulterada
      await expectRefused(openVaultLock(back, 1, PIN_A), VaultTamperedError);
      const bad = clone(h4);
      bad.epoch = (h4.epoch - 1) as number;
      await expectRefused(openVaultLock(bad, 1, PIN_A), VaultTamperedError);
      invalidEpoch(h4);
    } finally {
      closeAdmin(admin);
    }
  });

  it('administração exige senha de 12 caracteres ou mais (exceto a fechadura 0, provisória)', async () => {
    await expect(createLockedVault(5, 'rio azul 7')).rejects.toBeInstanceOf(UserError);
    await expect(createLockedVault(5, '4829153076')).rejects.toBeInstanceOf(UserError);
    const { header } = await threeLocks();
    await expect(grantAdmin(header, 1, PIN_A, 7, 'rio azul 7')).rejects.toBeInstanceOf(UserError);
    // Fechadura comum continua com 8 caracteres.
    const admin = await openAdminLock(header, 1, PIN_A);
    try {
      await addLock(header, admin, 9, 'Lua cheia 7301!');
    } finally {
      closeAdmin(admin);
    }
  });

  it('exceção da fechadura 0: administração com senha comum (8+), só para o nº 0', async () => {
    const { header } = await createSharedLockVault('Girassol azul 42!');
    await expect(openVaultLock(header, 0, 'Girassol azul 42!')).resolves.toBeDefined();
    // changeAdminPin(0) com 6 dígitos funciona; o PIN comum ainda passa pelas regras de PIN (validateNewPin).
    const changed = await changeAdminPin(header, 0, 'Girassol azul 42!', 'Lua cheia 7301!');
    await expect(openVaultLock(changed, 0, 'Lua cheia 7301!')).resolves.toBeDefined();
    await expect(changeAdminPin(header, 0, 'Girassol azul 42!', '12345')).rejects.toBeInstanceOf(UserError);
    // Outro número de administração: 12 caracteres.
    const other = await createLockedVault(5, PIN_A);
    await expect(changeAdminPin(other.header, 5, PIN_A, 'rio azul 7')).rejects.toBeInstanceOf(UserError);
    await expect(changeAdminPin(other.header, 5, PIN_A, PIN_B)).resolves.toBeDefined();
  });

  it('nº 0 reservado: grantAdmin e addLock recusam; a fechadura 0 de administração é a única fechadura', async () => {
    const { header } = await createLockedVault(5, PIN_A);
    await expect(grantAdmin(header, 5, PIN_A, 0, PIN_C)).rejects.toBeInstanceOf(UserError);
    await withAdmin(header, 5, PIN_A, async (admin) => {
      await expect(addLock(header, admin, 0, 'Lua cheia 7301!')).rejects.toBeInstanceOf(UserError);
    });
    // Invariante: com a fechadura 0 de administração, nenhuma outra fechadura nasce.
    const shared = await createSharedLockVault('Girassol azul 42!');
    await withAdmin(shared.header, 0, 'Girassol azul 42!', async (admin) => {
      await expect(addLock(shared.header, admin, 7, 'Lua cheia 7301!')).rejects.toBeInstanceOf(UserError);
    });
    // E um cabeçalho com 0 administrador + outras fechaduras não passa no formato.
    const { header: three } = await threeLocks();
    const forged = clone(three);
    forged.locks[0]!.number = 0;
    expect(isVaultHeaderV4(forged)).toBe(false);
  });

  it('rotateAdminKey: senha de 10 caracteres recusada no nº 1 e aceito no nº 0 (exceção provisória)', async () => {
    const { header } = await threeLocks();
    await withAdmin(header, 1, PIN_A, async (a) => {
      await expect(rotateAdminKey(header, a, [{ number: 1, currentPin: PIN_A, newPin: 'rio azul 7' }])).rejects.toBeInstanceOf(UserError);
    });
    const shared = await createSharedLockVault('Girassol azul 42!');
    await withAdmin(shared.header, 0, 'Girassol azul 42!', async (a) => {
      const next = await rotateAdminKey(shared.header, a, [{ number: 0, currentPin: 'Girassol azul 42!', newPin: 'Lua cheia 7301!' }]);
      await expect(openVaultLock(next, 0, 'Lua cheia 7301!')).resolves.toBeDefined();
    });
  });

  it('createSharedLockVault: nº 0 com M dado, PIN existente sem regras novas', async () => {
    const created = await createSharedLockVault('Girassol azul 42!');
    expect(created.header.locks.map((l) => l.number)).toEqual([0]);
    await expect(openVaultLock(created.header, 0, 'Girassol azul 42!')).resolves.toBeDefined();
    await expect(createSharedLockVault('12345')).rejects.toBeInstanceOf(UserError);

    // Migração: mesmo M => mesmo keyId; PIN antigo (fora das regras novas) com existingPin.
    const m = randomBytes(32);
    const copy = new Uint8Array(m);
    const a = await createSharedLockVault('121212', { m, existingPin: true });
    expect(m).toEqual(copy); // não zera o M do chamador
    const b = await createSharedLockVault('Girassol azul 42!', { m });
    expect(a.header.keyId).toEqual(b.header.keyId);
    expect(a.header.epoch).toBe(1);
    const keys = await openVaultLock(a.header, 0, '121212');
    const blob = await encryptJson(keys.data, { x: 1 }, 'ctx');
    expect(await decryptJson(b.keys.data, blob, 'ctx')).toEqual({ x: 1 }); // a mesma chave de dados
    const bytes = await unwrapLockMasterBytes(a.header, 0, '121212');
    expect(bytes).toEqual(copy);
    bytes.fill(0);
    await expect(createSharedLockVault('', { existingPin: true })).rejects.toBeInstanceOf(UserError);
    await expect(createSharedLockVault('Girassol azul 42!', { m: new Uint8Array(8) })).rejects.toThrow();
  });

  it('assinatura low-s: toda assinatura sai normalizada e a de s alto é recusada', async () => {
    const { header } = await createLockedVault(1, PIN_A);
    const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const sOf = (sig: Uint8Array) => BigInt('0x' + Array.from(sig.subarray(32), (b) => b.toString(16).padStart(2, '0')).join(''));
    const admin = await openAdminLock(header, 1, PIN_A);
    try {
      for (let i = 0; i < 16; i++) expect(sOf((await addLock(header, admin, 9, PIN_B)).signature)).toBeLessThanOrEqual(N >> 1n);
      // Forma maleável (n - s): ECDSA a aceitaria, a conferência não.
      const next = await addLock(header, admin, 9, PIN_B);
      const mall = clone(next);
      const flipped = N - sOf(next.signature);
      const hexS = flipped.toString(16).padStart(64, '0');
      mall.signature.set(Uint8Array.from(hexS.match(/../g)!.map((x) => parseInt(x, 16))), 32);
      expect(sOf(mall.signature)).toBeGreaterThan(N >> 1n);
      await expectRefused(openVaultLock(mall, 1, PIN_A), VaultTamperedError);
      await openVaultLock(next, 1, PIN_A);
    } finally {
      closeAdmin(admin);
    }
  });

  it('A1: quem escreve no cabeçalho sem PIN nem M não consegue impor um M', async () => {
    const { header } = await threeLocks();
    const attacker = await createLockedVault(1, PIN_D);
    const aAdmin = await openAdminLock(attacker.header, 1, PIN_D);
    try {
      // Usando o próprio administrador contra o cabeçalho da vítima.
      const m = randomBytes(32);
      await expectRefused(rewrapAllLocks(header, aAdmin, m, { keep: [1, 7, 42] }), VaultTamperedError);
      m.fill(0);
      await expectRefused(addLock(header, aAdmin, 9, PIN_D), VaultTamperedError);
    } finally {
      closeAdmin(aAdmin);
    }
    // Trocando keyId, verificador e assinatura pelos do atacante.
    const forged: VaultHeaderV4 = {
      ...clone(header),
      keyId: attacker.header.keyId,
      verifier: attacker.header.verifier,
      signature: attacker.header.signature,
    };
    await expectRefused(openVaultLock(forged, 1, PIN_A), VaultTamperedError);
  });

  it('A2: fechadura injetada no cabeçalho invalida a assinatura e não recebe o M novo', async () => {
    const { header } = await threeLocks();
    const attacker = await createLockedVault(5, PIN_D);
    const injected: VaultHeaderV4 = {
      ...clone(header),
      locks: [...clone(header).locks, structuredClone(attacker.header.locks[0]!)].sort((a, b) => a.number - b.number),
    };
    expect(isVaultHeaderV4(injected)).toBe(true);
    await expectRefused(openVaultLock(injected, 1, PIN_A), VaultTamperedError);
    await withAdmin(header, 1, PIN_A, async (a) => {
      const m = randomBytes(32);
      await expectRefused(rewrapAllLocks(injected, a, m, { keep: [1, 5, 7, 42] }), VaultTamperedError);
      m.fill(0);
    });
  });

  it('trocar fechaduras entre números, ou renumerar, é detectado', async () => {
    const { header } = await threeLocks();
    const swapped = clone(header);
    const l7 = swapped.locks.find((l) => l.number === 7)!;
    const l42 = swapped.locks.find((l) => l.number === 42)!;
    l7.number = 42;
    l42.number = 7;
    swapped.locks.sort((a, b) => a.number - b.number);
    await expect(openVaultLock(swapped, 42, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
    await expect(openVaultLock(swapped, 7, PIN_C)).rejects.toBeInstanceOf(WrongPinError);
    const renamed = clone(header);
    renamed.locks.find((l) => l.number === 7)!.number = 8;
    await expect(openVaultLock(renamed, 8, PIN_B)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('fechadura de outro cofre no cabeçalho não abre', async () => {
    const { header } = await threeLocks();
    const other = await createLockedVault(7, PIN_B);
    const mixed = clone(header);
    mixed.locks[1] = structuredClone(other.header.locks[0]!);
    expect(isVaultHeaderV4(mixed)).toBe(true);
    await expectRefused(openVaultLock(mixed, 7, PIN_B), VaultTamperedError); // a âncora é de outro cofre
    await expectRefused(openVaultLock(mixed, 1, PIN_A), VaultTamperedError);
  });

  it('adulterar qualquer parte assinada do cabeçalho é detectado (VaultTamperedError)', async () => {
    const { header } = await threeLocks();
    const parts: Array<(h: VaultHeaderV4) => void> = [
      (h) => flip(h.locks[1]!.wrappedM.data),
      (h) => flip(h.locks[1]!.wrappedPrivate.data, 3),
      (h) => flip(h.locks[1]!.wrappedAnchor.data, 3),
      (h) => flip(h.locks[1]!.salt),
      (h) => (h.locks[1]!.iterations += 1),
      (h) => flip(h.locks[0]!.wrappedSigning!.data, 3),
      (h) => flip(h.keyId),
      (h) => flip(h.verifier.data),
      (h) => flip(h.signature, 10),
    ];
    for (const tamper of parts) {
      const bad = clone(header);
      tamper(bad);
      await expectRefused(openVaultLock(bad, 1, PIN_A), VaultTamperedError);
    }
    // Âncora trocada na própria fechadura (pela de outra): o PIN deixa de abrir.
    const swapAnchor = clone(header);
    swapAnchor.locks[0]!.wrappedAnchor = swapAnchor.locks[1]!.wrappedAnchor;
    await expect(openVaultLock(swapAnchor, 1, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
    // Retirar o poder de administração de fora (apagar o campo) também quebra a assinatura.
    const noSign = clone(header);
    delete noSign.locks[0]!.wrappedSigning;
    await expect(openVaultLock(noSign, 1, PIN_A)).rejects.toBeInstanceOf(UserError);
  });

  it('abre com uma única derivação de PBKDF2 (também como administrador)', async () => {
    const { header } = await threeLocks();
    const track = () => {
      const dk = vi.spyOn(crypto.subtle, 'deriveKey');
      const db = vi.spyOn(crypto.subtle, 'deriveBits');
      const named = (calls: unknown[][]) => calls.filter((c) => (c[0] as { name: string }).name === 'PBKDF2').length;
      return {
        count: () => named(dk.mock.calls) + named(db.mock.calls),
        done: () => (dk.mockRestore(), db.mockRestore()),
      };
    };
    const s = track();
    await openVaultLock(header, 42, PIN_C);
    expect(s.count()).toBe(1);
    s.done();
    const s2 = track();
    await expect(openVaultLock(header, 42, PIN_A)).rejects.toBeInstanceOf(WrongPinError);
    expect(s2.count()).toBe(1);
    s2.done();
    const s3 = track();
    closeAdmin(await openAdminLock(header, 1, PIN_A));
    expect(s3.count()).toBe(1);
    s3.done();
  });

  it('nada de PIN ou M em claro no cabeçalho; chaves não extraíveis', async () => {
    const { header, keys } = await threeLocks();
    const encoder = new TextEncoder();
    const flat = (v: unknown): number[] => {
      const out: number[] = [];
      const walk = (x: unknown) => {
        if (x instanceof Uint8Array) out.push(...x);
        else if (x instanceof ArrayBuffer) out.push(...new Uint8Array(x));
        else if (typeof x === 'string') out.push(...encoder.encode(x));
        else if (typeof x === 'number') out.push(...encoder.encode(String(x)));
        else if (x && typeof x === 'object') Object.entries(x).forEach(([k, v]) => (walk(k), walk(v)));
      };
      walk(v);
      return out;
    };
    const has = (hay: number[], needle: ArrayLike<number>) => {
      for (let i = 0; i + needle.length <= hay.length; i++) {
        let j = 0;
        while (j < needle.length && hay[i + j] === needle[j]) j++;
        if (j === needle.length) return true;
      }
      return false;
    };
    const bytes = flat(header);
    const m = await unwrapLockMasterBytes(header, 1, PIN_A);
    const admin = await openAdminLock(header, 1, PIN_A);
    try {
      expect(has(bytes, m)).toBe(false);
      expect(has(bytes, admin.anchorRaw)).toBe(false); // a âncora também fica selada
      expect(admin.signingKey.extractable).toBe(false);
      await expect(crypto.subtle.exportKey('pkcs8', admin.signingKey)).rejects.toBeDefined();
    } finally {
      m.fill(0);
      closeAdmin(admin);
    }
    for (const pin of [PIN_A, PIN_B, PIN_C]) expect(has(bytes, encoder.encode(pin))).toBe(false);
    expect(Object.keys(header).sort()).toEqual(['epoch', 'keyId', 'locks', 'signature', 'verifier', 'version']);
    expect(Object.keys(header.locks[0]!).sort()).toEqual([
      'iterations', 'number', 'publicKey', 'salt', 'wrappedAnchor', 'wrappedM', 'wrappedPrivate', 'wrappedSigning',
    ]);
    expect(Object.keys(header.locks[1]!)).not.toContain('wrappedSigning');
    const kek = await deriveKek(PIN_A, header.locks[0]!.salt, 1000, ['decrypt']);
    expect(kek.extractable).toBe(false);
    expect(keys.data.extractable).toBe(false);
    expect(keys.rid.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', keys.data)).rejects.toBeDefined();
  });

  it('recusa cabeçalho inválido ou ponto fora da curva antes de derivar o PBKDF2', async () => {
    const { header } = await threeLocks();
    const bad = clone(header);
    bad.locks[0]!.iterations = 50_000_000;
    const badPoint = clone(header);
    badPoint.locks[1]!.wrappedM.ephemeral.fill(7, 1); // 0x04 seguido de bytes fora da curva
    badPoint.locks[1]!.wrappedM.ephemeral[0] = 4;
    const dk = vi.spyOn(crypto.subtle, 'deriveKey');
    for (const h of [bad, badPoint]) {
      await expectRefused(openVaultLock(h, 1, PIN_A));
      await expectRefused(openAdminLock(h, 1, PIN_A));
      await expectRefused(unwrapLockMasterBytes(h, 1, PIN_A));
    }
    expect(dk).not.toHaveBeenCalled();
    dk.mockRestore();
  });

  it('valida o formato e compara cabeçalhos', async () => {
    const { header } = await threeLocks();
    const invalid = (edit: (h: VaultHeaderV4) => void) => {
      const h = clone(header);
      edit(h);
      expect(isVaultHeaderV4(h)).toBe(false);
    };
    expect(isVaultHeaderV4(header)).toBe(true);
    expect(isVaultHeaderV4(null)).toBe(false);
    expect(isVaultHeaderV4({ ...header, version: 3 })).toBe(false);
    invalid((h) => (h.locks = []));
    invalid((h) => (h.locks = [h.locks[0]!, h.locks[0]!]));
    invalid((h) => h.locks.reverse()); // fora de ordem
    invalid((h) => (h.locks[0]!.iterations = 1000));
    invalid((h) => (h.locks[0]!.iterations = 10_000_001));
    invalid((h) => (h.locks[0]!.number = 100));
    invalid((h) => (h.locks[1]!.salt = new Uint8Array(8)));
    invalid((h) => (h.locks[1]!.publicKey = new Uint8Array(64)));
    invalid((h) => (h.locks[1]!.wrappedPrivate.data = new ArrayBuffer(10)));
    invalid((h) => (h.locks[1]!.wrappedPrivate.data = new ArrayBuffer(1000)));
    invalid((h) => (h.locks[1]!.wrappedM.data = new ArrayBuffer(47)));
    invalid((h) => (h.locks[1]!.wrappedM.ephemeral = new Uint8Array(33)));
    invalid((h) => (h.locks[1]!.wrappedAnchor.data = new ArrayBuffer(80)));
    invalid((h) => (h.locks[0]!.wrappedSigning!.data = new ArrayBuffer(10)));
    invalid((h) => (h.signature = new Uint8Array(63)));
    invalid((h) => (h.epoch = -1));
    invalid((h) => (h.epoch = 2 ** 32));
    invalid((h) => (h.epoch = 1.5));
    invalid((h) => (h.verifier.data = new ArrayBuffer(5)));
    invalid((h) => (h.keyId = new Uint8Array(15)));
    invalid((h) => delete (h.locks[0] as { wrappedSigning?: unknown }).wrappedSigning); // sem nenhum administrador
    invalid((h) => ((h as unknown as Record<string, unknown>).nome = 'x'));
    invalid((h) => ((h.locks[0] as unknown as Record<string, unknown>).papel = 'x'));
    invalid((h) => ((h.locks[0]!.wrappedM as unknown as Record<string, unknown>).extra = 1));
    // Mais de 100 fechaduras (a ordem estrita já impede repetir números).
    invalid((h) => (h.locks = Array.from({ length: 101 }, (_, i) => ({ ...h.locks[0]!, number: i }))));
    expect(sameVaultHeaderV4(header, clone(header))).toBe(true);
    const flipped = clone(header);
    flip(flipped.locks[2]!.wrappedM.data, 5);
    expect(sameVaultHeaderV4(header, flipped)).toBe(false);
    const flippedPub = clone(header);
    flip(flippedPub.locks[2]!.publicKey, 9);
    expect(sameVaultHeaderV4(header, flippedPub)).toBe(false);
    const flippedSig = clone(header);
    flip(flippedSig.signature, 3);
    expect(sameVaultHeaderV4(header, flippedSig)).toBe(false);
    const noSign = clone(header);
    delete noSign.locks[0]!.wrappedSigning;
    expect(sameVaultHeaderV4(header, noSign)).toBe(false);
    expect(sameVaultHeaderV4(header, { ...clone(header), epoch: header.epoch + 1 })).toBe(false);
    expect(sameVaultHeaderV4(header, { ...clone(header), version: 5 as unknown as 4 })).toBe(false);
  });
});
