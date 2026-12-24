import { expect, test } from '@playwright/test';
import { addPackage, entrar, naPortaria, seed } from './sc-helpers';

test('Na portaria lista as pendentes semeadas e atualiza com a ETag (304 quando nada mudou)', async ({ page, request }) => {
  const u = await seed(request, { packages: [['BR1', '101'], ['BR2', '101'], ['BR3', '20']] });
  const pendingStatuses: number[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/api/v1/packages/pending')) pendingStatuses.push(r.status());
  });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByTestId('pending-total')).toHaveText('3');
  await expect(page.getByText('Apto 101')).toBeVisible();
  await expect(page.getByText('2 encomendas')).toBeVisible();

  // Nada mudou: o foco volta e o servidor responde 304; a lista continua.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => pendingStatuses).toContain(304);
  await expect(page.getByTestId('pending-total')).toHaveText('3');

  // Chegou uma encomenda: a próxima leitura traz 200 e a lista muda.
  await addPackage(request, u, 'BR4', '505');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('pending-total')).toHaveText('4');
  await expect(page.getByText('Apto 505')).toBeVisible();

  // Busca por apto.
  await page.getByPlaceholder('Apto ou bloco').fill('20');
  await expect(page.getByText('Apto 20', { exact: true })).toBeVisible();
  await expect(page.getByText('Apto 101')).toHaveCount(0);
});

test('lista vazia', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByText('Nenhuma encomenda aguardando retirada.')).toBeVisible();
});

test('atividade: só a interação renova (1 a cada 30 s); ler a lista não chama /auth/activity', async ({ page, request }) => {
  const u = await seed(request);
  const activity: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/v1/auth/activity')) activity.push(r.method());
  });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  // Leituras repetidas (foco) não são interação.
  const before = activity.length;
  for (let i = 0; i < 3; i++) await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(activity.length).toBe(before);

  // Vários toques seguidos: um único envio.
  await page.mouse.click(10, 300);
  await page.mouse.click(12, 300);
  await page.mouse.click(14, 300);
  await expect.poll(() => activity.length).toBeGreaterThan(before);
  // Um pedido depois dos toques: o evento de request dele sai depois do de qualquer atividade já disparada (sem esperar tempo).
  await page.evaluate(() => fetch('/api/v1/auth/me').then(() => undefined));
  expect(activity.length - before).toBe(1);
});
