import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

async function receber(page: Page, codigo: string, apto: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText(`Apto ${apto}`);
}

test('ID-044: buscar apto, ordenar e filtrar paradas em "Na portaria"', async ({ page }) => {
  await criarPinEOperador(page);
  const agora = await page.evaluate(() => Date.now());
  const DIA = 86_400_000;
  await page.clock.setSystemTime(agora - 10 * DIA);
  await receber(page, 'BP0201', '201');
  await page.clock.setSystemTime(agora - 3 * DIA);
  await receber(page, 'BP0101', '101');
  await page.clock.setSystemTime(agora - 2 * DIA);
  await receber(page, 'BP0102', '102');
  await page.clock.setSystemTime(agora - 1 * DIA);
  await receber(page, 'BP0110', '110');
  await page.clock.setSystemTime(agora);

  await page.getByRole('button', { name: /Na portaria/ }).click();
  const linhas = page.locator('.list__button');
  await expect(linhas).toHaveCount(4);

  const busca = page.getByLabel('Buscar apto');
  await busca.fill('10');
  await expect(linhas).toHaveCount(3);
  await expect(page.locator('.card strong').first()).toHaveText('3');
  await expect(linhas.nth(0)).toContainText('Apto 101');
  await expect(linhas.nth(2)).toContainText('Apto 110');

  await busca.fill('');
  await busca.pressSequentially('10');
  await busca.pressSequentially('-');
  await expect(busca).toHaveValue('10');
  await busca.fill('');

  await page.getByLabel('Ordem').selectOption('antigas');
  await expect(linhas.nth(0)).toContainText('Apto 201');
  await expect(linhas.nth(1)).toContainText('Apto 101');
  await expect(linhas.nth(2)).toContainText('Apto 102');
  await expect(linhas.nth(3)).toContainText('Apto 110');

  await page.getByLabel('Só paradas há 7+ dias').check();
  await expect(linhas).toHaveCount(1);
  await expect(linhas.first()).toContainText('Apto 201');
  await busca.fill('110');
  await expect(linhas).toHaveCount(0);
  await expect(page.getByText('Nada encontrado com esse filtro.')).toBeVisible();
  // A lista de paradas ignora a busca.
  await expect(page.getByRole('button', { name: 'Copiar lista de paradas' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Copiar lista geral' })).toBeEnabled();
});
