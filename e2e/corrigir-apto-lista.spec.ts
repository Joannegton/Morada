import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes } from './helpers';

async function receber(page: Page, codigo: string, apto: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');
}

test('ID-048: corrigir apartamento confere a lista de aptos', async ({ page }) => {
  await criarPinEOperador(page);

  await irParaAjustes(page);
  await page.getByLabel('Lista de apartamentos').fill('A-101\nA-102');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('2 aptos na lista', { exact: true })).toBeVisible();

  await receber(page, 'COR001', '101');

  await page.getByRole('button', { name: /Histórico/ }).click();
  await page.getByRole('button', { name: /COR001/ }).click();
  await page.getByRole('button', { name: 'Corrigir apartamento' }).click();

  // Mesmo apto e bloco: desabilitado.
  await expect(page.getByRole('button', { name: 'Confirmar', exact: true })).toBeDisabled();

  // Fora da lista: pede confirmação e ainda não grava.
  await page.getByLabel('Apartamento').fill('999');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  const aviso = page.getByTestId('apto-fora');
  await expect(aviso).toContainText('Apto fora da lista. Confirmar mesmo assim?');
  await expect(page.locator('.timeline')).not.toContainText('Apto corrigido');

  // Corrigir volta ao formulário; apto da lista grava direto.
  await page.getByRole('button', { name: 'Corrigir', exact: true }).click();
  await expect(aviso).toHaveCount(0);
  await page.getByLabel('Apartamento').fill('102');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.locator('.timeline')).toContainText('Apto corrigido');
  await expect(page.getByRole('heading', { name: /102/ })).toBeVisible();

  // Fora da lista, depois de confirmar, grava.
  await page.getByRole('button', { name: 'Corrigir apartamento' }).click();
  await page.getByLabel('Apartamento').fill('777');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.getByTestId('apto-fora')).toBeVisible();
  await expect(page.locator('.timeline li')).toHaveCount(2);
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.locator('.timeline li')).toHaveCount(3);
  await expect(page.getByRole('heading', { name: /777/ })).toBeVisible();
});

test('ID-048: sem lista grava direto; bloco e entrada não normalizada', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'COR010', '101');
  await page.getByRole('button', { name: /Histórico/ }).click();
  await page.getByRole('button', { name: /COR010/ }).click();
  await page.getByRole('button', { name: 'Corrigir apartamento' }).click();

  // Sem lista: grava direto, sem aviso.
  await page.getByLabel('Apartamento').fill('555');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.locator('.timeline li')).toHaveCount(2);
  await expect(page.getByTestId('apto-fora')).toHaveCount(0);

  // Agora com lista: só mudar o bloco para um fora da lista pede confirmação.
  await page.getByRole('button', { name: /Ajustes/ }).click();
  await page.getByLabel('Lista de apartamentos').fill('A-102\nB-555');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('2 aptos na lista', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Histórico/ }).click();
  await page.getByRole('button', { name: /COR010/ }).click();
  await page.getByRole('button', { name: 'Corrigir apartamento' }).click();

  // Mesmo apto com bloco diferente fica habilitado; "B" + 555 está na lista e grava direto.
  await expect(page.getByRole('button', { name: 'Confirmar', exact: true })).toBeDisabled();
  await page.getByLabel('Bloco').fill('B');
  await expect(page.getByRole('button', { name: 'Confirmar', exact: true })).toBeEnabled();
  await page.getByLabel('Bloco').fill('C');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.getByTestId('apto-fora')).toBeVisible();
  await expect(page.locator('.timeline li')).toHaveCount(2);
  await page.getByRole('button', { name: 'Corrigir', exact: true }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();

  // Entrada não normalizada: "0102" e "a-102" viram A / 102 e estão na lista.
  await page.getByLabel('Apartamento').fill('0102');
  await page.getByLabel('Bloco').fill('a');
  await page.getByRole('button', { name: 'Confirmar', exact: true }).click();
  await expect(page.getByTestId('apto-fora')).toHaveCount(0);
  await expect(page.locator('.timeline li')).toHaveCount(3);
  await expect(page.getByRole('heading', { name: 'Bl. A · Apto 102' })).toBeVisible();
});
