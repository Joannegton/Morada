import { expect, test } from '@playwright/test';
import { informarOperador, PIN_V2 as PIN } from './helpers';
import { encomendasDeSemente, estadoDoCofre, semearCofreV2 } from './seed-v2';

// A migração roda PBKDF2 (600k) duas vezes a mais no navegador, e cada entrada com PIN roda mais uma.
test.setTimeout(240_000);

test('cofre v2 existente migra para v4 no primeiro desbloqueio, com o mesmo PIN e sem perder dados', async ({ page }) => {
  await semearCofreV2(page, encomendasDeSemente(3));
  expect(await estadoDoCofre(page)).toEqual({ version: 2, canario: false, falhas: 0, pacotes: 3 });

  await page.getByPlaceholder('Senha da portaria').fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  await informarOperador(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  for (const apto of ['201', '202', '203']) await expect(page.getByText(new RegExp(apto)).first()).toBeVisible();
  expect(await estadoDoCofre(page)).toEqual({ version: 4, canario: true, falhas: 0, pacotes: 3 });

  // Recarrega: a tela de PIN é a de sempre (sem campo de número) e o mesmo PIN abre o cofre v4.
  await page.reload();
  await expect(page.getByPlaceholder('Senha da portaria')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByPlaceholder('Número')).toHaveCount(0);
  await page.getByPlaceholder('Senha da portaria').fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 60_000 });
  await informarOperador(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/203/).first()).toBeVisible();
  expect((await estadoDoCofre(page)).version).toBe(4);
});
