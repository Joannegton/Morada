import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptBytes, openVault, WrongPinError } from '../src/crypto/vault';
import {
  createCoordinator,
  passthroughCoordinator,
  type ClosableCoordinator,
  type TabCoordinator,
  type VaultChange,
} from '../src/db/coordination';
import { DB_VERSION, openDatabase, readLockout, watchClose, wipeAll, writeLockout, type Db } from '../src/db/database';
import { readVaultHeader } from './helpers/header';
import { DuplicatePackageError, initializeVault, Session } from '../src/db/session';
import { initializeVaultV2 } from './helpers/vault-v2';
import { attemptPin } from '../src/db/pin';
import { parseBackup, restoreBackup } from '../src/db/backup';
import { exportV3 } from './helpers/backup-fixtures';
import { sigContext } from '../src/db/contexts';
import { UserError, VaultChangedError } from '../src/errors';

let n = 0;
const freshDb = () => openDatabase(`tabs-${++n}`);
const PIN = 'Girassol azul 42!';
const NEW_PIN = 'Lua cheia 7301!';
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
const input = (code: string) => ({
  code,
  carrier: 'mercado_livre' as const,
  block: '',
  unit: '302',
  recipientName: 'Maria',
});

afterEach(() => vi.restoreAllMocks());

/** Coordenador em memória: um mutex e uma lista de ouvintes compartilhados; cada instância é uma "aba". */
function memoryBus() {
  let tail: Promise<unknown> = Promise.resolve();
  const listeners = new Set<{ id: string; cb: (c: VaultChange) => void }>();
  return (): TabCoordinator => {
    const id = crypto.randomUUID();
    return {
      withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
        const run = tail.then(fn);
        tail = run.catch(() => undefined);
        return run;
      },
      announce(change) {
        for (const l of [...listeners]) if (l.id !== id) l.cb(change);
      },
      listen(cb) {
        const entry = { id, cb };
        listeners.add(entry);
        return () => listeners.delete(entry);
      },
    };
  };
}

/** Duas "abas" no mesmo banco, com o mesmo PIN, ambas desbloqueadas e com operador. */
async function twoTabs(makeCoord: () => TabCoordinator = memoryBus()) {
  const coordA = makeCoord();
  const coordB = makeCoord();
  const db = await freshDb();
  const keyA = await initializeVaultV2(db, PIN, coordA);
  const a = await Session.open(db, keyA, coordA);
  await a.setOperator('Ana');
  const header = (await readVaultHeader(db))!;
  const b = await Session.open(db, await openVault(PIN, header), coordB);
  await b.setOperator('Beto');
  return { db, a, b, coordA, coordB };
}

async function openWith(db: Db, pin: string, coord: TabCoordinator = passthroughCoordinator) {
  return Session.open(db, await openVault(pin, (await readVaultHeader(db))!), coord);
}

/** Tudo no banco decifra com o PIN dado (encomendas, ajustes e assinaturas). */
async function expectAllReadable(db: Db, pin: string) {
  const key = await openVault(pin, (await readVaultHeader(db))!);
  const s = await Session.open(db, key, passthroughCoordinator);
  for (const sig of await db.getAll('signatures')) await decryptBytes(key.data, sig, sigContext(sig.id));
  return s;
}

function failNth(method: 'put' | 'delete', nth: number) {
  const original = IDBObjectStore.prototype[method] as (...a: unknown[]) => IDBRequest;
  let calls = 0;
  return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    if (++calls === nth) throw new Error('falha simulada');
    return original.apply(this, args);
  } as never);
}

const until = async (cond: () => boolean, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('tempo esgotado');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('troca de PIN em outra aba', () => {
  it('1. a outra aba não grava com a chave antiga e é descartada', async () => {
    const { db, a, b } = await twoTabs();
    const invalidated = vi.fn();
    b.onInvalidated(invalidated);
    await a.changePin(PIN, NEW_PIN);

    await expect(b.receive(input('K1'))).rejects.toBeInstanceOf(VaultChangedError);
    expect(invalidated).toHaveBeenCalledTimes(1);
    await expect(b.receive(input('K2'))).rejects.toThrow('Sessão encerrada.');
    expect(await db.count('packages')).toBe(0);

    const reopened = await expectAllReadable(db, NEW_PIN);
    expect(reopened.list()).toHaveLength(0);
    await a.receive(input('K3')); // a aba que trocou continua gravando
    expect((await expectAllReadable(db, NEW_PIN)).list()).toHaveLength(1);
  });

  it('2. encomenda recebida em A antes de B trocar o PIN continua legível com o PIN novo', async () => {
    const { db, a, b } = await twoTabs();
    const p = await a.receive(input('R1'));
    await b.changePin(PIN, NEW_PIN);

    const reopened = await expectAllReadable(db, NEW_PIN);
    expect(reopened.get(p.id)?.code).toBe('R1');
    await expect(openVault(PIN, (await readVaultHeader(db))!)).rejects.toBeInstanceOf(WrongPinError);
  });

  it('7. sem coordenador, só a conferência do cabeçalho já impede a gravação', async () => {
    const { db, a, b } = await twoTabs(() => passthroughCoordinator);
    await a.changePin(PIN, NEW_PIN);
    await expect(b.receive(input('P1'))).rejects.toBeInstanceOf(VaultChangedError);
    expect(await db.count('packages')).toBe(0);
    await expectAllReadable(db, NEW_PIN);
  });

  it('15. troca que falha no meio continua atômica e não avisa ninguém', async () => {
    const { db, a, b, coordA } = await twoTabs();
    const heard = vi.fn();
    b.onInvalidated(heard);
    const announce = vi.spyOn(coordA, 'announce');
    await a.receive(input('F1'));
    failNth('put', 1);
    await expect(a.changePin(PIN, NEW_PIN)).rejects.toThrow('falha simulada');
    vi.restoreAllMocks();

    expect(announce).not.toHaveBeenCalled();
    expect((await expectAllReadable(db, PIN)).list()).toHaveLength(1);
    await b.receive(input('F2')); // a outra aba segue válida
    expect(heard).not.toHaveBeenCalled();
  });
});

describe('conferência do cabeçalho dentro da transação', () => {
  it('17. PIN trocado entre a preparação e o commit de B: B rejeita e o banco fica consistente', async () => {
    const { db, a, b } = await twoTabs(() => passthroughCoordinator);
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    // Com bloco novo, o receive cifra a encomenda e depois os ajustes (já lidos do banco com a chave antiga).
    // Na 2ª cifragem B já passou pela conferência inicial e vai gravar; A conclui a troca de PIN nesse intervalo.
    let calls = 0;
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (++calls === 2) await a.changePin(PIN, NEW_PIN);
      return original(...args);
    });
    await expect(b.receive({ ...input('I1'), block: 'B' })).rejects.toBeInstanceOf(VaultChangedError);
    vi.restoreAllMocks();
    expect(await db.count('packages')).toBe(0);
    await expectAllReadable(db, NEW_PIN);
  }, 30_000);
});

describe('estado mais novo vem do banco', () => {
  it('purgeExpired usa a retenção do banco: outra aba aumentou, nada é apagado', async () => {
    const { db, a, b } = await twoTabs();
    const x = await a.receive(input('E1'));
    await a.deliver([x.id], 'João', PNG);
    await a.updateSettings({ retentionDays: 3650 }); // B ainda tem 180 em memória
    const future = new Date(Date.now() + 400 * 86_400_000);
    expect(await b.purgeExpired(future)).toBe(0);
    expect(await db.count('packages')).toBe(1);
    expect(await db.count('signatures')).toBe(1);
    expect(b.settings.retentionDays).toBe(3650);
  });

  it('purgeExpired mantém a assinatura ainda usada por registro que só existe no banco', async () => {
    const { db, a, b } = await twoTabs();
    const x = await a.receive(input('E2'));
    const y = await a.receive(input('E3'));
    await a.deliver([x.id, y.id], 'João', PNG); // mesma assinatura
    await a.updateSettings({ retentionDays: 30 });
    const stored = (await openWith(db, PIN)).get(y.id)!;
    expect(stored.signatureId).toBeDefined();
    // y deixa de estar expirado no banco (entrega mais recente), x segue expirado
    const future = new Date(Date.now() + 31 * 86_400_000);
    await db.delete('packages', x.id);
    expect(await b.purgeExpired(future)).toBe(1); // só y; a assinatura sai junto, pois nada mais a usa
    expect(await db.count('signatures')).toBe(0);
  });

  it('duas abas recebendo a mesma etiqueta: a segunda rejeita como duplicada', async () => {
    const { db, a, b } = await twoTabs();
    await a.receive(input('DUP1'));
    expect(b.findPendingByCode('DUP1')).toBeUndefined(); // B ainda não sabe
    await expect(b.receive(input('DUP1'))).rejects.toBeInstanceOf(DuplicatePackageError);
    expect(await db.count('packages')).toBe(1);
    expect(b.findPendingByCode('DUP1')).toBeDefined(); // e agora sabe
  });

  it('receive sem mudar de bloco também atualiza os ajustes em memória', async () => {
    const { a, b } = await twoTabs();
    await a.updateSettings({ retentionDays: 90 });
    await b.receive(input('H1'));
    expect(b.settings.retentionDays).toBe(90);
  });

  it('3. encomenda já baixada em outra aba não é baixada de novo', async () => {
    const { db, a, b } = await twoTabs();
    const x = await a.receive(input('D1'));
    await a.deliver([x.id], 'João', PNG);

    await expect(b.deliver([x.id], 'Outro', PNG)).rejects.toThrow('já foi baixada');
    const stored = (await openWith(db, PIN)).get(x.id)!;
    expect(stored.status).toBe('entregue');
    expect(stored.pickedUpBy).toBe('João');
    expect(stored.deliveredBy).toBe('Ana');
    expect(await db.count('signatures')).toBe(1);
    expect(b.get(x.id)?.status).toBe('entregue'); // a memória de B se corrigiu
  });

  it('close de uma encomenda que sumiu do banco: "não encontrada" e sai do mapa', async () => {
    const { db, a } = await twoTabs();
    const x = await a.receive(input('G1'));
    const b = await openWith(db, PIN);
    await b.setOperator('Beto');
    expect(b.get(x.id)).toBeDefined();
    await db.delete('packages', x.id);
    await expect(b.close(x.id, 'devolvido', 'sumiu')).rejects.toThrow('Encomenda não encontrada.');
    expect(b.get(x.id)).toBeUndefined();
  });

  it('4. ajustes mudados em outra aba não são perdidos', async () => {
    const { db, a, b } = await twoTabs();
    await a.updateSettings({ retentionDays: 90 });
    await b.updateSettings({ autoLockMinutes: 10 });
    const s = (await openWith(db, PIN)).settings;
    expect(s.retentionDays).toBe(90);
    expect(s.autoLockMinutes).toBe(10);
    expect(b.settings.retentionDays).toBe(90);
  });

  it('último bloco do receive preserva ajustes de outra aba', async () => {
    const { db, a, b } = await twoTabs();
    await a.updateSettings({ retentionDays: 90 });
    await b.receive({ ...input('L1'), block: 'B' });
    const s = (await openWith(db, PIN)).settings;
    expect(s.retentionDays).toBe(90);
    expect(s.lastBlock).toBe('B');
  });
});

describe('trava de escrita', () => {
  async function serializesChangePin(makeCoord: () => TabCoordinator) {
    const { db, a, b } = await twoTabs(makeCoord);
    const original = IDBObjectStore.prototype.put;
    let late: Promise<unknown> | undefined;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      // A já está dentro da seção crítica, gravando o cabeçalho novo; B tenta gravar agora.
      if (args[1] === 'vault' && !late) late = b.receive(input('S1')).catch((e: unknown) => e);
      return original.apply(this, args as Parameters<typeof original>);
    });
    await a.changePin(PIN, NEW_PIN);
    expect(await late).toBeInstanceOf(VaultChangedError);
    expect(await db.count('packages')).toBe(0);
    await expectAllReadable(db, NEW_PIN);
  }

  it('6. B só roda depois do commit de A e rejeita', () => serializesChangePin(memoryBus()));

  it.skipIf(!globalThis.navigator?.locks)('6b. o mesmo com navigator.locks e BroadcastChannel reais', async () => {
    const made: ClosableCoordinator[] = [];
    try {
      await serializesChangePin(() => {
        const c = createCoordinator();
        made.push(c);
        return c;
      });
    } finally {
      made.forEach((c) => c.close());
    }
  });

  it('11. dispose enquanto espera a trava: rejeita sem gravar', async () => {
    const makeCoord = memoryBus();
    const { db, a } = await twoTabs(makeCoord);
    const outsider = makeCoord();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let holdingNow!: () => void;
    const holdingStarted = new Promise<void>((r) => (holdingNow = r));
    const holding = outsider.withWriteLock(() => {
      holdingNow();
      return gate;
    });
    await holdingStarted; // a trava já está com o outsider

    const pending = a.receive(input('W1')).catch((e: unknown) => e);
    a.dispose();
    release();
    await holding;
    expect(((await pending) as Error).message).toBe('Sessão encerrada.');
    expect(await db.count('packages')).toBe(0);
  });

  it.skipIf(!globalThis.navigator?.locks)('14. estouro do prazo da trava: UserError e nada gravado', async () => {
    const holder = createCoordinator();
    const waiter = createCoordinator({ lockTimeoutMs: 50 });
    try {
      const db = await freshDb();
      const s = await Session.open(db, await initializeVaultV2(db, PIN, passthroughCoordinator), waiter);
      await s.setOperator('Ana');
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let holdingNow!: () => void;
      const holdingStarted = new Promise<void>((r) => (holdingNow = r));
      const holding = holder.withWriteLock(() => {
        holdingNow();
        return gate;
      });
      await holdingStarted; // a trava já está com o holder

      const err = await s.receive(input('T1')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserError);
      expect((err as Error).message).toBe('Outra janela do app está gravando. Tente de novo.');
      release();
      await holding;
      expect(await db.count('packages')).toBe(0);
      await s.receive(input('T2')); // depois de liberada, volta a gravar
      expect(await db.count('packages')).toBe(1);
    } finally {
      holder.close();
      waiter.close();
    }
  });
});

describe('trava sem AbortSignal.timeout (navegadores antigos)', () => {
  it.skipIf(!globalThis.navigator?.locks)('16. a trava e o prazo funcionam sem AbortSignal.timeout', async () => {
    const original = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true });
    const holder = createCoordinator();
    const waiter = createCoordinator({ lockTimeoutMs: 50 });
    try {
      expect(typeof AbortSignal.timeout).toBe('undefined');
      expect(await waiter.withWriteLock(async () => 'ok')).toBe('ok');

      let holdingNow!: () => void;
      const holdingStarted = new Promise<void>((r) => (holdingNow = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const holding = holder.withWriteLock(() => {
        holdingNow();
        return gate;
      });
      await holdingStarted;
      const err = await waiter.withWriteLock(async () => 'x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserError);
      expect((err as Error).message).toBe('Outra janela do app está gravando. Tente de novo.');
      release();
      await holding;
      expect(await waiter.withWriteLock(async () => 'de novo')).toBe('de novo');
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', { value: original, configurable: true, writable: true });
      holder.close();
      waiter.close();
    }
  });
});

describe('tentativas de PIN entre abas', () => {
  it('falha interna devolve só a falha reservada, preservando as somadas por outra aba', async () => {
    const db = await freshDb();
    await initializeVaultV2(db, PIN, passthroughCoordinator);
    await writeLockout(db, { failures: 2, lockedUntil: 0 });
    vi.spyOn(crypto.subtle, 'deriveKey').mockImplementationOnce(async () => {
      await writeLockout(db, { failures: 4, lockedUntil: 0 }); // outra aba errou enquanto derivávamos
      throw new Error('falha interna');
    });
    await expect(attemptPin(db, PIN, () => 1000, passthroughCoordinator, { lock: 0 })).rejects.toThrow('falha interna');
    expect((await readLockout(db)).failures).toBe(3); // 4 - 1 (e não 2, o valor de antes)
  }, 30_000);
});

describe('restauração, apagar tudo e configuração em outra aba', () => {
  it('8. restauração gera M novo: a outra aba detecta e, depois de entrar de novo, grava', async () => {
    const { db, a, b, coordA } = await twoTabs();
    await a.receive(input('B1'));
    const backup = parseBackup(await (await exportV3(db, PIN)).text());
    await restoreBackup(db, backup, PIN, coordA);
    await expect(b.receive(input('B2'))).rejects.toBeInstanceOf(VaultChangedError);
    const again = await Session.open(db, await openVault(PIN, (await readVaultHeader(db))!), passthroughCoordinator);
    const rec = await again.receive(input('B2'));
    expect((await expectAllReadable(db, PIN)).get(rec.id)?.code).toBe('B2');
  });

  it('restauração avisa as outras abas', async () => {
    const make = memoryBus();
    const { db, coordA } = await twoTabs(make);
    const listener = make();
    const heard = vi.fn();
    listener.listen(heard);
    const backup = parseBackup(await (await exportV3(db, PIN)).text());
    await restoreBackup(db, backup, PIN, coordA);
    expect(heard).toHaveBeenCalledWith('restored');
  });

  it('9. apagar tudo e novo setup em outra aba: chave antiga não abre sessão', async () => {
    const { db, coordB } = await twoTabs();
    const oldKey = await openVault(PIN, (await readVaultHeader(db))!);
    await wipeAll(db, coordB);
    await expect(Session.open(db, oldKey, passthroughCoordinator)).rejects.toBeInstanceOf(VaultChangedError);

    await initializeVaultV2(db, NEW_PIN, coordB);
    await expect(Session.open(db, oldKey, passthroughCoordinator)).rejects.toBeInstanceOf(VaultChangedError);
    await expectAllReadable(db, NEW_PIN);
  });

  it('apagar tudo: a outra aba não grava mais', async () => {
    const { db, a, b } = await twoTabs();
    await a.wipe();
    await expect(b.receive(input('Z1'))).rejects.toBeInstanceOf(VaultChangedError);
    expect(await db.count('packages')).toBe(0);
  });

  it('10. initializeVault duas vezes: a segunda rejeita e não troca o cabeçalho', async () => {
    const db = await freshDb();
    const coord = memoryBus()();
    await initializeVault(db, PIN, coord);
    const first = await db.get('meta', 'vault');
    await expect(initializeVault(db, 'Lua cheia 7301!', coord)).rejects.toThrow('O app já foi configurado em outra janela.');
    expect(await db.get('meta', 'vault')).toEqual(first);
    expect((await attemptPin(db, PIN, Date.now, coord, { lock: 0 })).ok).toBe(true);
  });
});

describe('avisos entre abas (BroadcastChannel)', () => {
  it('5. a mensagem chega à outra instância e não à própria', async () => {
    const x = createCoordinator();
    const y = createCoordinator();
    try {
      const atX = vi.fn();
      const atY = vi.fn();
      x.listen(atX);
      y.listen(atY);
      x.announce('wiped');
      x.announce('created'); // sentinela: chega depois; se algo fosse duplicado, já teria chegado antes
      await until(() => atY.mock.calls.length >= 2);
      expect(atY.mock.calls).toEqual([['wiped'], ['created']]);
      y.announce('restored'); // sentinela no sentido contrário: x só ouve o que y enviou
      await until(() => atX.mock.calls.length >= 1);
      expect(atX.mock.calls).toEqual([['restored']]);
    } finally {
      x.close();
      y.close();
    }
  });

  it('12. mensagens malformadas são ignoradas', async () => {
    const c = createCoordinator();
    const raw = new BroadcastChannel('portaria');
    try {
      const heard = vi.fn();
      c.listen(heard);
      const ok = { v: 1, type: 'vault-changed', change: 'wiped', sender: 'outra-aba' };
      const bad: unknown[] = [
        null,
        'texto',
        42,
        [],
        {},
        { ...ok, v: 2 },
        { ...ok, type: 'outro' },
        { ...ok, change: 'apagar-tudo' },
        { ...ok, sender: '' },
        { ...ok, sender: 7 },
        { ...ok, sender: 'x'.repeat(65) },
        { ...ok, extra: 'PIN' },
        { v: 1, type: 'vault-changed', change: 'wiped' },
      ];
      for (const m of bad) raw.postMessage(m);
      raw.postMessage(ok);
      raw.postMessage({ ...ok, change: 'created' }); // sentinela: as inválidas, se aceitas, apareceriam antes
      await until(() => heard.mock.calls.length >= 2);
      expect(heard.mock.calls).toEqual([['wiped'], ['created']]);
    } finally {
      raw.close();
      c.close();
    }
  });
});

describe('watchClose', () => {
  it('13. upgrade em outra conexão chama cb, fecha a conexão e não bloqueia', async () => {
    const name = `tabs-watch-${++n}`;
    const db = await openDatabase(name);
    const cb = vi.fn();
    const stop = watchClose(db, cb);
    const upgraded = await openDB(name, DB_VERSION + 1, { upgrade() {} });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(upgraded.version).toBe(DB_VERSION + 1);
    upgraded.close();
    stop();
  });
});

describe('telefones por apartamento em várias abas', () => {
  const PHONE_A = '11987654321';
  const PHONE_B = '1134567890';

  it('salvo em A aparece em B', async () => {
    const { a, b } = await twoTabs();
    await a.saveContact('', '302', [{ phone: PHONE_A }]);
    expect((await b.getContact('', '302'))?.entries).toEqual([{ phone: PHONE_A }]);
    expect(await b.listContacts()).toHaveLength(1);
  });

  it('duas abas salvando o mesmo apto terminam com 1 registro', async () => {
    const { db, a, b } = await twoTabs();
    await Promise.all([a.saveContact('', '302', [{ phone: PHONE_A }]), b.saveContact('', '302', [{ phone: PHONE_B }])]);
    expect(await db.count('contacts')).toBe(1);
    expect(await a.listContacts()).toHaveLength(1);
  });

  it('PIN trocado em A: saveContact em B rejeita sem gravar', async () => {
    const { db, a, b } = await twoTabs();
    await a.changePin(PIN, NEW_PIN);
    await expect(b.saveContact('', '302', [{ phone: PHONE_A }])).rejects.toBeInstanceOf(VaultChangedError);
    expect(await db.count('contacts')).toBe(0);
  });

  it('contato salvo por outra aba entre a leitura e o commit da recifragem (M local novo) não fica na chave antiga', async () => {
    const { db, a, b } = await twoTabs(() => passthroughCoordinator);
    await a.saveContact('', '1', [{ phone: PHONE_A }]);
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let fired = false;
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: Parameters<typeof original>) => {
      const aad = (args[0] as AesGcmParams).additionalData;
      const context = aad ? new TextDecoder().decode(aad as BufferSource) : '';
      if (!fired && context.startsWith('contact:')) {
        fired = true; // A já leu tudo e está recifrando: B grava com a chave antiga agora
        await b.saveContact('', '9', [{ phone: PHONE_B }]);
      }
      return original(...args);
    });
    await a.renewLocalMaster(PIN);
    vi.restoreAllMocks();
    expect(fired).toBe(true);

    const reopened = await expectAllReadable(db, PIN);
    expect((await reopened.listContacts()).map((c) => c.unit)).toEqual(['1', '9']);
  }, 30_000);
});
