import { expect, type Page } from '@playwright/test';

export const PIN = 'Girassol azul 42!';
/** PIN numérico antigo (cofre v2 e backup v3 semeados): a migração aceita o PIN de hoje, só dígitos. */
export const PIN_V2 = '482915';

/** Abre o app, cria o PIN e espera a tela "Quem está no turno?". */
export async function criarPin(page: Page) {
  await page.goto('/');
  await page.getByPlaceholder('Senha da portaria').fill(PIN);
  await page.getByPlaceholder('Repita a senha').fill(PIN);
  await page.getByRole('button', { name: 'Começar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
}

/** Informa o operador na tela "Quem está no turno?". */
export async function informarOperador(page: Page, nome = 'Porteiro Teste') {
  await page.locator('main.auth input').fill(nome);
  await page.getByRole('button', { name: 'Continuar' }).click();
}

export async function criarPinEOperador(page: Page) {
  await criarPin(page);
  await informarOperador(page);
}

/** Abre a aba "Ajustes" (depois do operador informado). */
export async function irParaAjustes(page: Page) {
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Trocar senha' })).toBeVisible();
}
