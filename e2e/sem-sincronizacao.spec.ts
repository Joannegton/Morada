import { expect, test } from '@playwright/test';
import { criarPinEOperador, irParaAjustes } from './helpers';

/** Build sem VITE_SYNC_ORIGIN: nenhuma requisição sai da origem do app e não há cartão de sincronização. */
test('sem VITE_SYNC_ORIGIN o app não faz requisição externa e não mostra sincronização', async ({ page, baseURL }) => {
  const externas: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith('http') && u.origin !== new URL(baseURL!).origin) externas.push(r.url());
  });
  await criarPinEOperador(page);
  await irParaAjustes(page);
  await expect(page.getByTestId('sync-card')).toHaveCount(0);
  await page.waitForTimeout(1500);
  expect(externas).toEqual([]);
});
