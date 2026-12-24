import { expect, test } from '@playwright/test';
import { aba, addUser, entrar, naPortaria, receber, seed } from './sc-helpers';

test('receber: digita o código, grava no servidor e aparece em Na portaria (apto normalizado)', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByText('Receber e retirar chegam na próxima versão')).toHaveCount(0);

  await receber(page, 'REC111', '0302', 'a');
  await expect(page.locator('section.notice')).toContainText('Bl. A · Apto 302');

  await aba(page, 'Na portaria');
  await expect(page.getByTestId('pending-total')).toHaveText('1');
  await expect(page.getByRole('button', { name: /Bl. A · Apto 302/ })).toBeVisible();
});

test('receber: transportadora escolhida e "mesmo apto" no recebimento seguinte', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await receber(page, 'REC201', '101', 'B');
  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('REC202');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Transportadora').selectOption('mercado_livre');
  await page.getByRole('button', { name: /Mesmo apto/ }).click();
  await expect(page.getByLabel('Apartamento')).toHaveValue('101');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('Bl. B · Apto 101');
  await aba(page, 'Na portaria');
  await expect(page.getByTestId('pending-total')).toHaveText('2');
});

test('desfazer: cancela o registro, mantém no Histórico com o motivo e some depois de 10 s', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await receber(page, 'DES111', '302');
  const desfazer = page.getByRole('button', { name: 'Desfazer', exact: true });
  await expect(desfazer).toBeVisible();
  await desfazer.click();
  await expect(page.getByText('Registro desfeito.')).toBeVisible();
  await expect(page.locator('section.notice')).toHaveCount(0);

  await aba(page, 'Na portaria');
  await expect(page.getByText('Apto 302')).toHaveCount(0);
  await aba(page, 'Histórico');
  const item = page.locator('li').filter({ hasText: 'DES111' });
  await expect(item).toContainText('Cancelado');
  await item.getByRole('button').click();
  await expect(page.getByText('Recebimento desfeito').first()).toBeVisible();
});

test('desfazer: o botão some depois de 10 segundos', async ({ page, request }) => {
  const u = await seed(request);
  await page.clock.install();
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await receber(page, 'DES222', '101');
  await expect(page.getByRole('button', { name: 'Desfazer', exact: true })).toBeVisible();
  await page.clock.fastForward('00:11');
  await expect(page.getByRole('button', { name: 'Desfazer', exact: true })).toHaveCount(0);
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
});

test('receber: etiqueta já na portaria é recusada com aviso', async ({ page, request }) => {
  const u = await seed(request, { packages: [['DUP001', '55']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('DUP001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill('9');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Essa encomenda já está na portaria.')).toBeVisible();
  await aba(page, 'Na portaria');
  await expect(page.getByTestId('pending-total')).toHaveText('1');
});

test('receber: resposta perdida e retry com o mesmo clientOpId não duplica', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const ids: string[] = [];
  let first = true;
  await page.route('**/api/v1/packages', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    ids.push((route.request().postDataJSON() as { clientOpId: string }).clientOpId);
    if (first) {
      first = false;
      await route.fetch(); // o servidor grava...
      return route.abort('failed'); // ...mas a resposta se perde
    }
    return route.continue();
  });
  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('RTY001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill('77');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Sem conexão. Nada foi salvo.')).toBeVisible();
  // O formulário continua como estava.
  await expect(page.getByLabel('Apartamento')).toHaveValue('77');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  await aba(page, 'Na portaria');
  await expect(page.getByTestId('pending-total')).toHaveText('1');
});

test('sem rede: "Sem conexão. Nada foi salvo.", formulário preservado e nada fica no aparelho', async ({ page, context, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('OFF001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill('12');
  await page.getByLabel('Nome na etiqueta (opcional)').fill('Maria da Silva');

  await context.setOffline(true);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Sem conexão. Nada foi salvo.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Salvar' })).toBeEnabled();
  await expect(page.getByLabel('Apartamento')).toHaveValue('12');
  await expect(page.getByLabel('Nome na etiqueta (opcional)')).toHaveValue('Maria da Silva');

  // Nada de dado pessoal no aparelho: sem localStorage, sem IndexedDB, sem /api/ no cache do SW.
  const stored = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) urls.push(r.url);
    return { ls: Object.keys(localStorage), idb: (await indexedDB.databases()).map((d) => d.name), urls };
  });
  expect(stored.ls).toEqual([]);
  expect(stored.idb).toEqual([]);
  expect(stored.urls.filter((x) => x.includes('/api/'))).toEqual([]);

  await context.setOffline(false);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
  await aba(page, 'Na portaria');
  await expect(page.getByTestId('pending-total')).toHaveText('1');
});

test('dois contextos: a pendência recebida por um aparece no outro pelo polling', async ({ browser, page, request }) => {
  const a = await seed(request);
  const b = await addUser(request, a, 'porteiro');
  await entrar(page, a.username, a.password);
  await naPortaria(page);
  await expect(page.getByTestId('pending-total')).toHaveText('0');

  const ctx = await browser.newContext({ baseURL: page.url(), viewport: { width: 412, height: 915 } });
  const other = await ctx.newPage();
  await entrar(other, b.username, b.password);
  await naPortaria(other);
  await receber(other, 'POL001', '808');

  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('pending-total')).toHaveText('1');
  await expect(page.getByText('Apto 808')).toBeVisible();
  await ctx.close();
});
