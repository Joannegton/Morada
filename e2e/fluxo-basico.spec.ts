import { expect, test, type Page } from '@playwright/test';

const PIN = '482915';

async function criarPinEOperador(page: Page) {
  await page.goto('/');
  await page.getByPlaceholder('Novo PIN').fill(PIN);
  await page.getByPlaceholder('Repita o PIN').fill(PIN);
  await page.getByRole('button', { name: 'Começar' }).click();

  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await page.locator('main.auth input').fill('Porteiro Teste');
  await page.getByRole('button', { name: 'Continuar' }).click();
}

test('cria PIN, recebe encomenda digitando o código e ela aparece na portaria', async ({ page }) => {
  await criarPinEOperador(page);

  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('BR123456789XX');
  await page.getByRole('button', { name: 'Usar' }).click();

  await page.getByLabel('Apartamento').fill('101');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Recebidas hoje:')).toContainText('1');

  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();
});

test('rejeita PIN fraco', async ({ page }) => {
  await page.goto('/');
  await page.getByPlaceholder('Novo PIN').fill('123456');
  await page.getByPlaceholder('Repita o PIN').fill('123456');
  await page.getByRole('button', { name: 'Começar' }).click();
  await expect(page.getByRole('status')).toContainText('Não use sequências');
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeHidden();
});
