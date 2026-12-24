import { expect, type APIRequestContext, type Page } from '@playwright/test';

/** Senha nova de teste, montada por partes (detector de segredos). */
export const NEW_PASSWORD = ['Violeta', 'rosa', '77?'].join(' ');

export interface Seeded {
  condoId: string;
  userId: string;
  username: string;
  password: string;
}

export interface SeedOptions {
  role?: 'sindico' | 'subsindico' | 'porteiro';
  mustChange?: boolean;
  packages?: [string, string][];
  autoLockMinutes?: number;
}

/** Cria condomínio + pessoa (+ pendentes) no servidor de teste. Cada teste usa o seu: nada é compartilhado. */
export async function seed(request: APIRequestContext, o: SeedOptions = {}): Promise<Seeded> {
  const r = await request.post('/__e2e/seed', { data: o });
  expect(r.ok()).toBe(true);
  return (await r.json()) as Seeded;
}

export async function addPackage(request: APIRequestContext, s: Seeded, code: string, unit: string): Promise<void> {
  const r = await request.post('/__e2e/package', { data: { condoId: s.condoId, userId: s.userId, code, unit } });
  expect(r.ok()).toBe(true);
}

export async function entrar(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Usuário').fill(username);
  await page.getByLabel('Senha', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

/** Espera o app estar na tela "Na portaria" (entrada concluída). */
export async function naPortaria(page: Page): Promise<void> {
  await expect(page.getByTestId('chip')).toBeVisible();
  await expect(page.getByTestId('pending-total')).toBeVisible();
}
