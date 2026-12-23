import { expect, test } from '@playwright/test';

/**
 * Espera o app estar de fato pronto para offline, sem depender de timing:
 * SW ativo (install concluído = pré-cache gravado), página controlada e shell presente no cache.
 * O comportamento com resposta de erro do servidor é coberto em tests/service-worker.test.ts
 * (o Playwright não intercepta a rede do service worker).
 */
async function esperaPronto(page: import('@playwright/test').Page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, { timeout: 15_000 });
  await expect
    .poll(() => page.evaluate(async () => !!(await caches.match('./index.html'))), { timeout: 15_000 })
    .toBe(true);
}

test('abre offline depois de uma visita online', async ({ page, context }) => {
  await page.goto('/');
  await esperaPronto(page);
  await expect(page.getByPlaceholder('Senha da portaria')).toBeVisible();

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByPlaceholder('Senha da portaria')).toBeVisible();
});
