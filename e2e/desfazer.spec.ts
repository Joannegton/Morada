import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

async function receber(page: Page, codigo: string, apto: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
}

test('ID-008: Desfazer cancela o registro e mantém no Histórico com o motivo', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'DES111', '302');

  const desfazer = page.getByRole('button', { name: 'Desfazer', exact: true });
  await expect(desfazer).toBeVisible();
  await expect(desfazer).not.toBeFocused();
  expect((await desfazer.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  await desfazer.click();

  await expect(page.locator('section.notice')).toHaveCount(0);
  await expect(page.getByText('Registro desfeito.')).toBeVisible();

  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText('Apto 302')).toHaveCount(0);

  await page.getByRole('button', { name: /Histórico/ }).click();
  await expect(page.getByText('Apto 302').first()).toBeVisible();
  const item = page.locator('li').filter({ hasText: 'DES111' });
  await expect(item).toContainText('Cancelado');
  await item.getByRole('button').click();
  await expect(page.getByText('Desfeito logo após o registro').first()).toBeVisible();
});

test('ID-008: Desfazer some depois de 10 segundos', async ({ page }) => {
  await page.clock.install();
  await criarPinEOperador(page);
  await receber(page, 'DES222', '101');
  await expect(page.getByRole('button', { name: 'Desfazer', exact: true })).toBeVisible();
  await page.clock.fastForward('00:11');
  await expect(page.getByRole('button', { name: 'Desfazer', exact: true })).toHaveCount(0);
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
});
