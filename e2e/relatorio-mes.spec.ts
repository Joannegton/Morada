import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes } from './helpers';

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

async function receber(page: Page, codigo: string, apto: string, bloco: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Salvar' }).click();
  // Espera o painel deste pacote: o toast do anterior (3 s) também casaria com /Bl. · Apto/.
  await expect(page.locator('section.notice')).toContainText(`Bl. ${bloco} · Apto ${apto}`);
}

test('relatório do mês: mês atual com números, mês anterior vazio e texto copiado sem dado pessoal', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');

  await page.getByRole('button', { name: /Retirar/ }).click();
  await page.getByLabel('Apartamento').fill('302');
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill('José Antônio');
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('sem canvas');
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();

  await irParaAjustes(page);
  const card = page.getByTestId('relatorio-mes');
  const valor = (rotulo: string) => card.locator('dt', { hasText: rotulo }).locator('xpath=following-sibling::dd[1]');

  // Padrão: mês anterior, sem registros.
  await expect(card.getByText('Sem encomendas neste mês')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Copiar relatório' })).toBeDisabled();

  // Mês atual (primeira opção).
  await card.getByLabel('Mês').selectOption({ index: 0 });
  await expect(valor('Recebidas')).toHaveText('1');
  await expect(valor('Entregues')).toHaveText('1');
  await expect(valor('Devolvidas')).toHaveText('0');
  await expect(valor('Canceladas')).toHaveText('0');
  await expect(valor('Aguardando no fim do mês')).toHaveText('0');

  await card.getByRole('button', { name: 'Copiar relatório' }).click();
  const texto = await page.evaluate(() => navigator.clipboard.readText());
  expect(texto).toContain('Relatório de encomendas -');
  expect(texto).toContain('Recebidas: 1');
  expect(texto).toContain('Entregues: 1');
  expect(texto).toContain('Bloco A: menos de 3');
  for (const proibido of ['José', 'Antônio', 'AAA111', '302', 'Porteiro']) expect(texto).not.toContain(proibido);
});
