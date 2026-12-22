import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes, PIN } from './helpers';

test.setTimeout(120_000);

const card = (page: Page) => page.locator('.card', { hasText: 'Telefones dos apartamentos (opcional)' });

async function cadastrar(page: Page, bloco: string, apto: string, telefone: string, rotulo = '') {
  const c = card(page);
  await c.getByRole('button', { name: 'Adicionar telefone' }).click();
  await c.getByLabel('Bloco (opcional)').fill(bloco);
  await c.getByLabel('Apartamento').fill(apto);
  await c.getByLabel('Telefone', { exact: true }).fill(telefone);
  if (rotulo) await c.getByLabel(/Rótulo/).fill(rotulo);
  await c.getByRole('button', { name: 'Salvar' }).click();
}

async function bloquearEDesbloquear(page: Page) {
  await page.getByRole('button', { name: 'Bloquear agora' }).click();
  await page.getByPlaceholder('PIN', { exact: true }).fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await page.locator('main.auth input').fill('Porteiro Teste');
  await page.getByRole('button', { name: 'Continuar' }).click();
  await irParaAjustes(page);
}

test('telefones: cadastrar 2, editar, apagar um, bloquear e desbloquear, inválido, apagar todos', async ({ page }) => {
  await criarPinEOperador(page);
  await irParaAjustes(page);
  const c = card(page);

  await expect(c.getByText('Nenhum telefone cadastrado.')).toBeVisible();
  await expect(c.getByText('Só use com autorização do morador. Ele pode pedir para remover a qualquer momento.')).toBeVisible();

  // inválido não grava
  await cadastrar(page, 'A', '302', '123');
  await expect(c.getByRole('alert')).toHaveText('Telefone inválido. Use DDD + número.');
  await expect(c.getByLabel('Telefone', { exact: true })).toHaveAttribute('inputmode', 'tel');
  await expect(c.getByLabel('Telefone', { exact: true })).toHaveAttribute('autocomplete', 'off');
  await c.getByRole('button', { name: 'Cancelar' }).click();
  await expect(c.getByText('Nenhum telefone cadastrado.')).toBeVisible();

  // cadastrar 2
  await cadastrar(page, 'A', '302', '(11) 98765-4321', 'Ana');
  await expect(c.getByText('Ana · (11) 98765-4321')).toBeVisible();
  await cadastrar(page, '', '101', '1134567890');
  await expect(c.getByText('(11) 3456-7890')).toBeVisible();
  const toast = page.getByRole('status').filter({ hasText: 'Telefone salvo.' });
  await expect(toast).toBeVisible();
  expect(await toast.innerText()).not.toMatch(/\d{4}/);

  // apto existente digitado como novo e Salvar direto: não sobrescreve, carrega o cadastro
  await cadastrar(page, 'A', '302', '11 95555-4444');
  await expect(c.getByText('Este apto já tem cadastro. Você está editando.')).toBeVisible();
  await expect(c.getByLabel('Telefone', { exact: true })).toHaveValue('11987654321');
  await c.getByRole('button', { name: 'Cancelar' }).click();
  await expect(c.getByText('Ana · (11) 98765-4321')).toBeVisible();
  await expect(c.getByText('95555-4444')).toHaveCount(0);

  // editar o primeiro
  await c.getByRole('button', { name: 'Editar Ana Bl. A · Apto 302' }).click();
  await c.getByLabel('Telefone', { exact: true }).fill('11 91234-5678');
  await c.getByRole('button', { name: 'Salvar' }).click();
  await expect(c.getByText('Ana · (11) 91234-5678')).toBeVisible();
  await expect(c.getByText('98765-4321')).toHaveCount(0);

  // bloquear e desbloquear: continuam lá
  await bloquearEDesbloquear(page);
  await expect(c.getByText('Ana · (11) 91234-5678')).toBeVisible();
  await expect(c.getByText('(11) 3456-7890')).toBeVisible();

  // apagar um (cancelar primeiro, depois confirmar)
  await c.getByRole('button', { name: 'Apagar telefone 1 Apto 101' }).click();
  await expect(c.getByText('Apagar este telefone? O apto sai da lista.')).toBeVisible();
  await c.getByRole('button', { name: 'Cancelar' }).click();
  await expect(c.getByText('(11) 3456-7890')).toBeVisible();
  await c.getByRole('button', { name: 'Apagar telefone 1 Apto 101' }).click();
  await c.getByRole('group', { name: 'Confirmar exclusão' }).getByRole('button', { name: 'Apagar' }).click();
  await expect(c.getByText('(11) 3456-7890')).toHaveCount(0);
  await expect(c.getByText('Ana · (11) 91234-5678')).toBeVisible();

  await bloquearEDesbloquear(page);
  await expect(c.getByText('Ana · (11) 91234-5678')).toBeVisible();

  // apagar todos exige o PIN
  await c.locator('summary').click();
  await c.getByPlaceholder('PIN atual').fill(PIN);
  await c.getByRole('button', { name: 'Apagar todos os telefones' }).click();
  await expect(c.getByText('Nenhum telefone cadastrado.')).toBeVisible({ timeout: 30_000 });
});
