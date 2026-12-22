import { expect, test } from '@playwright/test';
import { semearPorBackup, encomendaSintetica } from './seed-backup';

test('ID-044: buscar apto, ordenar e filtrar paradas em "Na portaria"', async ({ page }, testInfo) => {
  await semearPorBackup(page, [
    encomendaSintetica({ code: 'BP0201', unit: '201', daysAgo: 10 }),
    encomendaSintetica({ code: 'BP0101', unit: '101', daysAgo: 3 }),
    encomendaSintetica({ code: 'BP0102', unit: '102', daysAgo: 2 }),
    encomendaSintetica({ code: 'BP0110', unit: '110', daysAgo: 1 }),
  ], testInfo.outputPath('backup.json'));

  await page.getByRole('button', { name: /Na portaria/ }).click();
  const linhas = page.locator('.list__button');
  await expect(linhas).toHaveCount(4);

  const busca = page.getByLabel('Buscar apto');
  await busca.fill('10');
  await expect(linhas).toHaveCount(3);
  await expect(page.getByTestId('pending-total')).toHaveText('3');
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
