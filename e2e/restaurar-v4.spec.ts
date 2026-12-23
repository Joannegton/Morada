import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { criarPinEOperador, informarOperador, PIN } from './helpers';
import { encomendaSintetica, montarBackup } from './seed-backup';

test.setTimeout(240_000);

test('restaurar com cofre v4 pede o PIN atual do aparelho e distingue os dois PINs', async ({ page }, testInfo) => {
  const arquivo = testInfo.outputPath('backup.json');
  writeFileSync(arquivo, await montarBackup([encomendaSintetica({ code: 'BKP01', unit: '808' })]));
  const errado = String((Number(PIN) + 111_111) % 1_000_000).padStart(6, '0'); // PIN diferente do certo, gerado na hora

  await criarPinEOperador(page);
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  await page.getByRole('button', { name: 'Esqueci o PIN' }).click();
  await expect(page.getByText(/PIN atual do aparelho/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Restaurar backup' }).click();
  await page.locator('input[type="file"]').setInputFiles(arquivo);
  await expect(page.getByPlaceholder('PIN atual do aparelho')).toBeVisible();

  // PIN do aparelho errado: mensagem própria.
  await page.getByPlaceholder('PIN atual do aparelho').fill(errado);
  await page.getByPlaceholder('PIN do backup').fill(PIN);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('PIN atual do aparelho incorreto', { timeout: 60_000 });

  // PIN do backup errado: outra mensagem.
  await page.getByPlaceholder('PIN atual do aparelho').fill(PIN);
  await page.getByPlaceholder('PIN do backup').fill(errado);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('PIN do backup incorreto', { timeout: 60_000 });

  // Os dois certos: restaura e entra.
  await page.getByPlaceholder('PIN do backup').fill(PIN);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  await informarOperador(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/808/).first()).toBeVisible();
});
