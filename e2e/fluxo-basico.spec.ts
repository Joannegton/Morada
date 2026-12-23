import { expect, test } from '@playwright/test';
import { criarPinEOperador } from './helpers';

test('cria PIN, recebe encomenda digitando o código e ela aparece na portaria', async ({ page }) => {
  await criarPinEOperador(page);

  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('BR123456789XX');
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();

  await page.getByLabel('Apartamento').fill('101');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Recebidas hoje:')).toContainText('1');

  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();
});

test('rejeita senha fraca', async ({ page }) => {
  await page.goto('/');
  await page.getByPlaceholder('Senha da portaria').fill('Portaria1!');
  await page.getByPlaceholder('Repita a senha').fill('Portaria1!');
  await page.getByRole('button', { name: 'Começar' }).click();
  await expect(page.getByRole('alert')).toContainText('Senha fácil de adivinhar');
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeHidden();
});
