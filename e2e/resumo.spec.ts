import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes } from './helpers';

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

test('resumo: números do período em Ajustes', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');
  await receber(page, 'BBB222', '303', 'B');

  await page.getByRole('button', { name: /Retirar/ }).click();
  await page.getByLabel('Apartamento').fill('303');
  await page.getByLabel('Bloco').fill('B');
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
  const resumo = page.getByTestId('resumo');
  const valor = (rotulo: string) => resumo.locator('dt', { hasText: rotulo }).locator('xpath=following-sibling::dd[1]');
  await expect(valor('Recebidas')).toHaveText('2');
  await expect(valor('Entregues')).toHaveText('1');
  await expect(valor('Devolvidas')).toHaveText('0');
  await expect(valor('Canceladas')).toHaveText('0');
  await expect(valor('Ainda na portaria')).toHaveText('1');
  await expect(valor('Paradas há 7+ dias')).toHaveText('0');
  await expect(valor('Tempo médio')).toHaveText('menos de 1 min');
  await expect(resumo).not.toContainText('José');
});
