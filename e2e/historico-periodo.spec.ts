import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';
import { semearPorBackup, loteSintetico } from './seed-backup';

async function receber(page: Page, codigo: string, apto: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText(`Bl. A · Apto ${apto}`);
}

test('histórico: período, ordem e padrão "Tudo"', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'PER001', '101');
  await receber(page, 'PER002', '102');
  await page.getByRole('button', { name: /Histórico/ }).click();

  const periodo = page.getByLabel('Período', { exact: true });
  await expect(periodo).toHaveValue('tudo');
  const itens = page.locator('.list__button');
  await expect(itens).toHaveCount(2);
  // Mais recente primeiro.
  await expect(itens.first()).toContainText('PER002');

  await periodo.selectOption({ label: 'Hoje' });
  await expect(itens).toHaveCount(2);
  await periodo.selectOption({ label: '7 dias' });
  await expect(itens).toHaveCount(2);

  await page.getByLabel('Buscar no histórico').fill('A 101');
  await expect(itens).toHaveCount(1);
  await expect(itens.first()).toContainText('PER001');
});

test('histórico: Mostrar mais 100 leva o foco ao primeiro item novo', async ({ page }, testInfo) => {
  await semearPorBackup(page, loteSintetico(101), testInfo.outputPath('backup-101.json'));
  await page.getByRole('button', { name: /Histórico/ }).click();

  const itens = page.locator('.list__button');
  await expect(itens).toHaveCount(100);
  await expect(itens.first()).toContainText('LOTE101');
  await expect(page.locator('p.sr-only[role="status"]')).toHaveText('101 encomendas encontradas. Mostrando 100 de 101.');

  await page.getByRole('button', { name: 'Mostrar mais 100' }).click();
  await expect(itens).toHaveCount(101);
  // O 101º item é o mais antigo.
  await expect(itens.nth(100)).toContainText('LOTE001');
  await expect(itens.nth(100)).toBeFocused();
  await expect(page.getByRole('button', { name: 'Mostrar mais 100' })).toHaveCount(0);

  // Foco ao voltar do detalhe continua funcionando para um item além dos 100 primeiros.
  await itens.nth(100).click();
  await page.getByRole('button', { name: /Voltar/ }).click();
  await expect(itens.nth(100)).toBeFocused();

  // Mudar a busca volta para a primeira página.
  await page.getByLabel('Buscar no histórico').fill('LOTE');
  await expect(itens).toHaveCount(100);
  await expect(page.getByRole('button', { name: 'Mostrar mais 100' })).toBeVisible();
});
