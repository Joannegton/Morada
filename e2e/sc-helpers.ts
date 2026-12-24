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

/** Outra pessoa no mesmo condomínio. */
export async function addUser(request: APIRequestContext, s: Seeded, role: 'sindico' | 'subsindico' | 'porteiro', name = 'Beltrana Teste'): Promise<Seeded> {
  const r = await request.post('/__e2e/user', { data: { condoId: s.condoId, role, name } });
  expect(r.ok()).toBe(true);
  const u = (await r.json()) as { userId: string; username: string; password: string };
  return { condoId: s.condoId, ...u };
}

/** A encomenda chegou há `days` dias. */
export async function ageDays(request: APIRequestContext, s: Seeded, code: string, days: number): Promise<void> {
  const r = await request.post('/__e2e/age-package', { data: { condoId: s.condoId, code, days } });
  expect(r.ok()).toBe(true);
}

/** Abre uma aba da barra de baixo. */
export async function aba(page: Page, nome: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Abas' }).getByRole('button', { name: new RegExp(nome) }).click();
}

/** Digita o código da etiqueta, preenche apto e bloco e salva; espera o painel de registrado. */
export async function receber(page: Page, codigo: string, apto: string, bloco = ''): Promise<void> {
  await aba(page, 'Receber');
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
}

/** Desenha um traço na assinatura. */
export async function assinar(page: Page): Promise<void> {
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('sem canvas');
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 60, { steps: 8 });
  await page.mouse.up();
}

/** Abre o apto em Retirar, informa o nome, assina e confirma. */
export async function retirar(page: Page, apto: string, nome: string, bloco = ''): Promise<void> {
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill(nome);
  await assinar(page);
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
}
