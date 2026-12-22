import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

async function receber(page: Page, codigo: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill('101');
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('Bl. A · Apto 101');
}

test('histórico: foco vai ao título ao abrir e volta ao item ao fechar', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'FOCO123');

  await page.getByRole('button', { name: /Histórico/ }).click();
  const item = page.locator('.list__button');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('Situação: Na portaria');
  await expect(page.getByRole('status').filter({ hasText: '1 encomenda encontrada' })).toBeAttached();

  await item.click();
  await expect(page.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(page.locator('.timeline')).toContainText('Recebida');

  await page.getByRole('button', { name: /Voltar/ }).click();
  await expect(page.locator('.list__button')).toBeFocused();
});

test('histórico: com filtro, devolver e voltar leva o foco a um item ou à busca', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'FILT001');
  await page.getByRole('button', { name: /Histórico/ }).click();
  await page.getByLabel('Situação', { exact: true }).selectOption({ label: 'Na portaria' });
  await page.locator('.list__button').click();
  await page.getByRole('button', { name: 'Devolvida à transportadora' }).click();
  await page.getByLabel('Motivo').fill('Recusada');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.locator('.timeline')).toContainText('Devolvida');

  await page.getByRole('button', { name: /Voltar/ }).click();
  // A encomenda saiu do filtro: sem item, o foco cai na busca.
  await expect(page.getByLabel('Buscar no histórico')).toBeFocused();
});

test('histórico: a contagem é anunciada sem tirar o foco da busca', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'LIVE001');
  await page.getByRole('button', { name: /Histórico/ }).click();
  const busca = page.getByLabel('Buscar no histórico');
  const regiao = page.locator('p.sr-only[role="status"]');
  await expect(regiao).toHaveText('1 encomenda encontrada.');

  await busca.focus();
  await busca.pressSequentially('ZZZ');
  await expect(regiao).toHaveText('Nenhuma encomenda encontrada.');
  await expect(busca).toBeFocused();

  await busca.fill('LIVE');
  await expect(regiao).toHaveText('1 encomenda encontrada.');
  await expect(busca).toBeFocused();
});
