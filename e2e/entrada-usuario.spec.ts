import { expect, test } from '@playwright/test';
import { addLock, closeAdmin, createSharedLockVault, openAdminLock, promoteFromShared, type VaultHeaderV4 } from '../src/crypto/locks';
import { encryptJson } from '../src/crypto/vault';
import { staffContext } from '../src/db/contexts';
import { sealVaultEpoch } from '../src/db/vault-header';
import type { StaffRecord } from '../src/domain/staff';

test.setTimeout(240_000);

const PORTARIA = 'Chuva 583907!';
const SINDICO = 'Ponte de vidro 4829!';
const BRUNO = 'Lua cheia 7301!';

/**
 * Cofre v4 com fechaduras pessoais (a 0 comum, o síndico na 3, o porteiro na 5), montado com as mesmas primitivas do app e
 * gravado direto no IndexedDB. Sem índice de entrada de propósito: a entrada passa pelo modo degradado e o refaz.
 */
async function cofrePessoal() {
  const shared = await createSharedLockVault(PORTARIA);
  const admin0 = await openAdminLock(shared.header, 0, PORTARIA);
  let header: VaultHeaderV4;
  try {
    header = await promoteFromShared(shared.header, admin0, PORTARIA, { number: 3, pin: SINDICO }, { newPin: 'Chuva 916254!' });
  } finally {
    closeAdmin(admin0);
  }
  const sind = await openAdminLock(header, 3, SINDICO);
  try {
    header = await addLock(header, sind, 5, BRUNO);
  } finally {
    closeAdmin(sind);
  }
  const pessoa = (number: number, name: string, username: string, role: StaffRecord['role']): StaffRecord => ({
    id: crypto.randomUUID(),
    name,
    role,
    number,
    active: true,
    updatedAt: new Date().toISOString(),
    username,
  });
  const staff = await Promise.all(
    [pessoa(3, 'Ana Lima', 'ana.lima', 'sindico'), pessoa(5, 'Bruno Reis', 'bruno.reis', 'porteiro')].map(async (s) => ({
      id: s.id,
      ...(await encryptJson(shared.keys.data, s, staffContext(s.id))),
    })),
  );
  return { header, epoch: await sealVaultEpoch(shared.keys.data, header), staff };
}

/** JSON com bytes em base64 (a serialização do Playwright não preserva ArrayBuffer/Uint8Array do jeito que o app confere). */
function emJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (x instanceof ArrayBuffer) return { __ab: Buffer.from(x).toString('base64') };
    if (ArrayBuffer.isView(x)) return { __u8: Buffer.from(x.buffer, x.byteOffset, x.byteLength).toString('base64') };
    return x;
  });
}

test('cofre com fechaduras pessoais: entra com usuário e senha, sem pedir número', async ({ page }) => {
  const seed = emJson(await cofrePessoal());
  await page.goto('/');
  await expect(page.getByPlaceholder('Senha da portaria')).toBeVisible();
  await page.evaluate(
    (json) =>
      new Promise<void>((resolve, reject) => {
        const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const s = JSON.parse(json, (_k, x: unknown) => {
          const o = x as { __u8?: string; __ab?: string } | null;
          if (o && typeof o === 'object' && typeof o.__u8 === 'string') return bytes(o.__u8);
          if (o && typeof o === 'object' && typeof o.__ab === 'string') return bytes(o.__ab).buffer;
          return x;
        }) as { header: unknown; epoch: unknown; staff: unknown[] };
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(['meta', 'staff'], 'readwrite');
          tx.objectStore('meta').put(s.header, 'vault');
          tx.objectStore('meta').put(s.epoch, 'vault-epoch');
          for (const r of s.staff) tx.objectStore('staff').put(r);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    seed,
  );
  await page.reload();

  const usuario = page.getByPlaceholder('Usuário', { exact: true });
  const senha = page.getByPlaceholder('Senha', { exact: true });
  await expect(usuario).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Seu número/)).toHaveCount(0);
  await expect(usuario).toHaveAttribute('autocomplete', 'off');
  await expect(senha).toHaveAttribute('type', 'password');
  await expect(senha).not.toHaveAttribute('autocomplete', 'current-password');

  // Mostrar/Ocultar alterna o tipo no mesmo campo e mantém o foco nele.
  await senha.fill('abc');
  await page.getByRole('button', { name: 'Mostrar senha' }).click();
  await expect(senha).toHaveAttribute('type', 'text');
  await expect(senha).toBeFocused();
  await page.getByRole('button', { name: 'Mostrar senha' }).click();
  await expect(senha).toHaveAttribute('type', 'password');
  await expect(senha).toBeFocused();
  await expect(senha).toHaveValue('abc');

  // Usuário desconhecido com a senha certa de outra pessoa: mesma mensagem.
  await usuario.fill('fulano.tal');
  await senha.fill(BRUNO);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 60_000 });

  // Usuário certo (com maiúscula e acento: normaliza): entra direto, sem "Quem está no turno?".
  await usuario.fill('Bruno.Reis');
  await senha.fill(BRUNO);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toHaveCount(0);
  // Bloqueia, recarrega e entra de novo, agora pelo índice: um erro conta UMA falha (uma derivação, não a busca degradada).
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  await page.reload();
  await expect(usuario).toBeVisible({ timeout: 30_000 });
  await usuario.fill('fulano.tal');
  await senha.fill(BRUNO);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toContainText('Usuário ou senha incorretos.', { timeout: 60_000 });
  const falhas = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const req = open.result.transaction('meta').objectStore('meta').get('lockout');
          req.onsuccess = () => resolve((req.result as { failures: number }).failures);
          req.onerror = () => reject(req.error);
        };
      }),
  );
  expect(falhas).toBe(1);
  await usuario.fill('bruno.reis');
  await senha.fill(BRUNO);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });

  // O modo degradado refez o índice (chave HMAC não extraível guardada no IndexedDB) e o usuário não está em claro.
  const indice = await page.evaluate(
    () =>
      new Promise<{ extraivel: boolean; entradas: number; mencionaUsuario: boolean }>((resolve, reject) => {
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const req = open.result.transaction('meta').objectStore('meta').get('login-index');
          req.onsuccess = () => {
            const v = req.result as { key: CryptoKey; entries: unknown[] };
            resolve({ extraivel: v.key.extractable, entradas: v.entries.length, mencionaUsuario: JSON.stringify(v.entries).includes('bruno') });
          };
          req.onerror = () => reject(req.error);
        };
      }),
  );
  expect(indice).toEqual({ extraivel: false, entradas: 2, mencionaUsuario: false });
});
