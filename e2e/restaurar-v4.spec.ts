import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { criarPinEOperador, informarOperador, PIN, PIN_V2 } from './helpers';
import { encomendaSintetica, montarBackup } from './seed-backup';

test.setTimeout(240_000);

test('restaurar com cofre v4 pede o PIN atual do aparelho e distingue os dois PINs', async ({ page }, testInfo) => {
  const arquivo = testInfo.outputPath('backup.json');
  writeFileSync(arquivo, await montarBackup([encomendaSintetica({ code: 'BKP01', unit: '808' })]));
  const errado = String((Number(PIN_V2) + 111_111) % 1_000_000).padStart(6, '0'); // PIN diferente do certo, gerado na hora

  await criarPinEOperador(page);
  await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
  await page.getByRole('button', { name: 'Esqueci a senha' }).click();
  await expect(page.getByText(/senha atual do aparelho/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Restaurar backup' }).click();
  await page.locator('input[type="file"]').setInputFiles(arquivo);
  await expect(page.getByPlaceholder('Senha atual do aparelho')).toBeVisible();

  // PIN do aparelho errado: mensagem própria.
  await page.getByPlaceholder('Senha atual do aparelho').fill(errado);
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(PIN_V2);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Senha atual do aparelho incorreta', { timeout: 60_000 });

  // PIN do backup errado: outra mensagem.
  await page.getByPlaceholder('Senha atual do aparelho').fill(PIN);
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(errado);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Senha do backup incorreta', { timeout: 60_000 });

  // Os dois certos: restaura e entra.
  await page.getByPlaceholder('Senha do backup (ou PIN antigo)').fill(PIN_V2);
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  await informarOperador(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/808/).first()).toBeVisible();
});
