import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes } from './helpers';

async function abrirRecebimento(page: Page, codigo: string, apto: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  // Espera a tela de recebimento renderizar antes de olhar se o <details> já está aberto.
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill('A');
}

test('ID-009: lista de aptos pede confirmação só para apto fora dela', async ({ page }) => {
  await criarPinEOperador(page);

  // Sem lista, nada muda.
  await abrirRecebimento(page, 'LST000', '9999');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');

  await irParaAjustes(page);
  await page.getByLabel('Lista de apartamentos').fill('A-101\n###\n\nA 102\nA-101');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('2 aptos na lista', { exact: true })).toBeVisible();
  const ignorados = page.getByTestId('aptos-ignorados');
  await expect(ignorados).toContainText('1 linha(s) ignorada(s)');
  await expect(ignorados).toContainText('Linha 2: ###');

  // Apto da lista: salva direto.
  await abrirRecebimento(page, 'LST001', '101');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 101');

  // Fora da lista: confirmação; Corrigir volta ao campo.
  await abrirRecebimento(page, 'LST002', '1010');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.getByTestId('apto-fora')).toContainText('Bl. A · Apto 1010 não está na lista. Salvar mesmo assim?');
  await expect(page.getByTestId('apto-fora')).not.toContainText('Apto Bl.');
  await expect(page.getByRole('button', { name: 'Corrigir' })).toBeFocused();
  await page.getByRole('button', { name: 'Corrigir' }).click();
  await expect(page.getByTestId('apto-fora')).toHaveCount(0);
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill('102');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 102');

  // Salvar mesmo assim.
  await abrirRecebimento(page, 'LST003', '555');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await page.getByRole('button', { name: 'Salvar mesmo assim' }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 555');

  // Sem bloco: "Apto 1010 não está na lista..."
  await abrirRecebimento(page, 'LST005', '1010');
  await page.getByLabel('Bloco').fill('');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.getByTestId('apto-fora')).toContainText('Apto 1010 não está na lista. Salvar mesmo assim?');
  await page.getByRole('button', { name: 'Salvar mesmo assim' }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 1010');

  // Limpar a lista (com confirmação): volta a salvar direto.
  await irParaAjustes(page);
  await page.getByRole('button', { name: 'Limpar lista' }).click();
  await page.getByRole('button', { name: 'Apagar a lista' }).click();
  await expect(page.getByText('Sem lista', { exact: true })).toBeVisible();
  await abrirRecebimento(page, 'LST004', '7777');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 7777');
});
