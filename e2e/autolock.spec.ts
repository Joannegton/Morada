import { expect, test, type Page } from '@playwright/test';
import { criarPin, informarOperador, PIN } from './helpers';

const MIN = 60_000;

async function esperaTelaDePin(page: Page) {
  await expect(page.getByPlaceholder('PIN', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.clock.install();
});

test('bloqueia por inatividade na tela "Quem está no turno?" e desbloqueia de novo', async ({ page }) => {
  await criarPin(page);

  await page.clock.runFor(5 * MIN + 30_000);
  await esperaTelaDePin(page);

  await page.getByPlaceholder('PIN', { exact: true }).fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });

  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();
});

test('continua bloqueando por inatividade com o operador informado (fase ready)', async ({ page }) => {
  await criarPin(page);
  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();

  await page.clock.runFor(5 * MIN + 30_000);
  await esperaTelaDePin(page);
});

test('atividade adia o bloqueio', async ({ page }) => {
  await criarPin(page);

  await page.clock.runFor(4 * MIN);
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible();

  const campo = page.locator('main.auth input');
  await campo.click();
  await campo.pressSequentially('Ana');

  await page.clock.runFor(4 * MIN);
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible();
  await expect(page.getByPlaceholder('PIN', { exact: true })).toBeHidden();
});
