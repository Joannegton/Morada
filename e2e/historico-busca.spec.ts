import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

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

test('histórico: busca por quem retirou e filtro por bloco', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');
  await receber(page, 'BBB222', '302', 'B');

  // Retirada do pacote do bloco B.
  await page.getByRole('button', { name: /Retirar/ }).click();
  await page.getByLabel('Apartamento').fill('302');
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

  await page.getByRole('button', { name: /Histórico/ }).click();
  const busca = page.getByPlaceholder('Código, apto, nome ou quem retirou');
  const itens = page.locator('.list__button');
  await expect(itens).toHaveCount(2);

  await busca.fill('jose antonio');
  await expect(itens).toHaveCount(1);
  await expect(itens.first()).toContainText('BBB222');

  await busca.fill('302');
  await expect(itens).toHaveCount(2);
  await busca.fill('A-302');
  await expect(itens).toHaveCount(1);
  await expect(itens.first()).toContainText('AAA111');

  await busca.fill('');
  await page.getByLabel('Bloco', { exact: true }).selectOption('B');
  await expect(itens).toHaveCount(1);
  await expect(itens.first()).toContainText('BBB222');
});
