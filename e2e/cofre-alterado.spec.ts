import { expect, test } from '@playwright/test';
import { criarPinEOperador, PIN } from './helpers';

test.setTimeout(120_000);

test('cabeçalho do cofre alterado: aviso para chamar o síndico, sem contar tentativa e sem pedir PIN', async ({ page }) => {
  await criarPinEOperador(page);
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  await expect(page.getByPlaceholder('PIN', { exact: true })).toBeVisible();

  // Altera 1 byte da assinatura do cabeçalho (a assinatura deixa de conferir; o app trata como cofre alterado).
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('meta', 'readwrite');
          const store = tx.objectStore('meta');
          const get = store.get('vault');
          get.onsuccess = () => {
            const h = get.result as { signature: Uint8Array };
            h.signature[10] = h.signature[10]! ^ 0xff;
            store.put(h, 'vault');
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );

  await page.getByPlaceholder('PIN', { exact: true }).fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Chame o síndico' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByPlaceholder('PIN', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Restaurar backup' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Apagar tudo e recomeçar' })).toBeVisible();

  // Nenhuma tentativa foi contada.
  const failures = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('portaria-encomendas');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('meta').objectStore('meta').get('lockout');
          get.onsuccess = () => resolve((get.result as { failures: number } | undefined)?.failures ?? 0);
          get.onerror = () => reject(get.error);
        };
      }),
  );
  expect(failures).toBe(0);
});
