import { expect, test } from '@playwright/test';
import { aba, addUser, ageDays, entrar, naPortaria, seed } from './sc-helpers';

async function preparar(request: Parameters<typeof seed>[0], role: 'sindico' | 'porteiro' = 'sindico') {
  const u = await seed(request, {
    role,
    packages: [['BP0201', '201'], ['BP0202', '202'], ['BP0203', '203'], ['BP0110', '110']],
  });
  await ageDays(request, u, 'BP0201', 10);
  await ageDays(request, u, 'BP0202', 10);
  await ageDays(request, u, 'BP0203', 9);
  return u;
}

test('devolver em lote: marca por apto e por encomenda, pede o motivo e confirma com a contagem', async ({ page, request }) => {
  const u = await preparar(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByTestId('pending-total')).toHaveText('4');
  await expect(page.getByRole('button', { name: 'Marcar como devolvidas' })).toHaveCount(0);
  await page.getByLabel('Só paradas há 7+ dias').check();
  await expect(page.getByTestId('pending-total')).toHaveText('3');
  const marcar = page.getByRole('button', { name: 'Marcar como devolvidas' });
  await expect(marcar).toBeDisabled();

  await page.getByRole('group', { name: 'Apto 201' }).getByLabel(/Todas do apto/).check();
  await page.getByLabel(/BP0203/).check();
  await expect(page.getByTestId('return-count')).toHaveText('2');
  await marcar.click();
  await expect(page.getByRole('heading', { name: 'Devolver 2 encomendas?' })).toBeVisible();
  const devolver = page.getByRole('button', { name: 'Devolver', exact: true });
  await expect(devolver).toBeDisabled();
  await page.getByLabel('Motivo').fill('Esquecidas pelo morador');
  await devolver.click();
  await expect(page.getByText('2 encomendas devolvidas.')).toBeVisible();
  await expect(page.getByText(/encomendas? em/)).toBeFocused();
  await page.getByLabel('Só paradas há 7+ dias').uncheck();
  await expect(page.getByTestId('pending-total')).toHaveText('2'); // 202 e 110

  await aba(page, 'Histórico');
  await page.locator('li').filter({ hasText: 'BP0201' }).getByRole('button').click();
  await expect(page.locator('.timeline li').filter({ hasText: 'Devolvida' })).toContainText('Esquecidas pelo morador');
});

test('devolver em lote: clique duplo grava uma vez só, sem erro', async ({ page, request }) => {
  const u = await preparar(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await page.getByLabel('Só paradas há 7+ dias').check();
  await page.getByLabel(/BP0201/).check();
  await page.getByRole('button', { name: 'Marcar como devolvidas' }).click();
  await page.getByLabel('Motivo').fill('Esquecida');
  await page.getByRole('button', { name: 'Devolver', exact: true }).dblclick();
  await expect(page.getByText('1 encomenda devolvida.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await aba(page, 'Histórico');
  await page.locator('li').filter({ hasText: 'BP0201' }).getByRole('button').click();
  await expect(page.locator('.timeline li').filter({ hasText: 'Devolvida' })).toHaveCount(1);
});

test('devolver em lote: baixa em outro aparelho recusa tudo, com a mensagem dentro do diálogo', async ({ browser, page, request }) => {
  const u = await preparar(request);
  const o = await addUser(request, u, 'subsindico', 'Outra Subsindica');
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await page.getByLabel('Só paradas há 7+ dias').check();
  await page.getByLabel(/BP0201/).check();
  await page.getByLabel(/BP0202/).check();
  await page.getByRole('button', { name: 'Marcar como devolvidas' }).click();
  await expect(page.getByRole('heading', { name: 'Devolver 2 encomendas?' })).toBeVisible();

  const ctx = await browser.newContext({ baseURL: page.url(), viewport: { width: 412, height: 915 } });
  const p2 = await ctx.newPage();
  await entrar(p2, o.username, o.password);
  await naPortaria(p2);
  await aba(p2, 'Histórico');
  await p2.locator('li').filter({ hasText: 'BP0202' }).getByRole('button').click();
  await p2.getByRole('button', { name: 'Devolvida à transportadora' }).click();
  await p2.getByLabel('Motivo').fill('Outra aba');
  await p2.getByRole('button', { name: 'Confirmar' }).click();
  await expect(p2.getByText('Alteração registrada.')).toBeVisible();
  await ctx.close();

  await page.getByLabel('Motivo').fill('Esquecidas');
  await page.getByRole('button', { name: 'Devolver', exact: true }).click();
  await expect(page.locator('dialog').getByRole('alert')).toContainText('já foi baixada');
  await expect(page.locator('dialog')).toBeVisible();
});

test('porteiro não vê devolução em lote e o resumo dele é só das últimas 24 h', async ({ page, request }) => {
  const u = await preparar(request, 'porteiro');
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByLabel('Só paradas há 7+ dias')).toHaveCount(0);
  await expect(page.getByTestId('resumo')).toBeVisible();
  await expect(page.getByTestId('resumo').getByLabel('Período do resumo')).toHaveCount(0);
});

test('resumo da administração: números do período vindos do servidor', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico', packages: [['RS0001', '1'], ['RS0002', '2'], ['RS0003', '3'], ['RS0004', '4']] });
  await ageDays(request, u, 'RS0004', 9);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const resumo = page.getByTestId('resumo');
  const valor = (rotulo: string) => resumo.locator('dt', { hasText: rotulo }).locator('xpath=following-sibling::dd[1]');
  await expect(valor('Recebidas')).toHaveText('3');
  await expect(valor('Entregues')).toHaveText('0');
  await expect(valor('Ainda na portaria')).toHaveText('4');
  await expect(valor('Paradas há 7+ dias')).toHaveText('1');
  await resumo.getByLabel('Período do resumo').selectOption('30');
  await expect(valor('Recebidas')).toHaveText('4');
  await expect(resumo).not.toContainText('Fulana');
});
