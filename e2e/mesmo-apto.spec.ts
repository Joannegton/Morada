import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

async function ler(page: Page, codigo: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  // Espera a tela de recebimento renderizar antes de olhar se o <details> já está aberto.
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
}

test('ID-005: Mesmo apto repete o apto no 2º pacote e some após 2 minutos', async ({ page }) => {
  await page.clock.install();
  await criarPinEOperador(page);

  await ler(page, 'AAA111');
  await expect(page.getByRole('button', { name: /Mesmo apto/ })).toHaveCount(0);
  await page.getByLabel('Apartamento').fill('302');
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado: Bl. A · Apto 302');

  await ler(page, 'BBB222');
  await expect(page.getByLabel('Apartamento')).toHaveValue('');
  const botao = page.getByRole('button', { name: 'Mesmo apto (Bl. A · Apto 302)' });
  await expect(botao).toBeVisible();
  expect((await botao.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  await botao.click();
  await expect(page.getByLabel('Apartamento')).toHaveValue('302');
  await expect(page.getByLabel('Bloco')).toHaveValue('A');
  await expect(page.getByRole('button', { name: 'Salvar' })).toBeFocused();
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado: Bl. A · Apto 302');

  await page.clock.fastForward('02:01');
  await ler(page, 'CCC333');
  await expect(page.getByLabel('Apartamento')).toHaveValue('');
  await expect(page.getByRole('button', { name: /Mesmo apto/ })).toHaveCount(0);
});
