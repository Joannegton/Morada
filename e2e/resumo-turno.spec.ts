import { expect, test } from '@playwright/test';
import { criarPinEOperador, informarOperador } from './helpers';

test('ID-046: card "Seu turno" conta o recebido e zera ao trocar de turno', async ({ page }) => {
  await criarPinEOperador(page);
  await page.getByPlaceholder('Código da etiqueta').or(page.getByText('Etiqueta não lê? Digite o código')).first().click();
  await page.getByPlaceholder('Código da etiqueta').fill('RT0001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill('301');
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 301');

  await page.getByRole('button', { name: /Na portaria/ }).click();
  const card = page.getByRole('region', { name: 'Seu turno' });
  await expect(card).toContainText('Recebidas: 1');
  await expect(card).toContainText('Entregues: 0');

  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await page.getByRole('button', { name: 'Trocar de turno' }).click();
  await informarOperador(page, 'Porteiro Teste');
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByRole('region', { name: 'Seu turno' })).toContainText('Recebidas: 0');
});
