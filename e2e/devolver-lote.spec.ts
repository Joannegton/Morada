import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, informarOperador, PIN } from './helpers';

test.setTimeout(120_000);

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
  await expect(page.locator('section.notice')).toContainText(`Apto ${apto}`);
}

const DIA = 86_400_000;

/** Recebe 3 encomendas paradas (201, 202, 203) e uma recente (110) e abre o filtro "Só paradas". */
async function prepararParadas(page: Page) {
  await criarPinEOperador(page);
  const agora = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(agora - 10 * DIA);
  await receber(page, 'BP0201', '201');
  await receber(page, 'BP0202', '202');
  await page.clock.setSystemTime(agora - 9 * DIA);
  await receber(page, 'BP0203', '203');
  await page.clock.setSystemTime(agora - 1 * DIA);
  await receber(page, 'BP0110', '110');
  await page.clock.setSystemTime(agora);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await page.getByLabel('Só paradas há 7+ dias').check();
}

test('ID-047: devolver em lote as encomendas paradas', async ({ page }) => {
  await prepararParadas(page);
  await page.getByLabel('Só paradas há 7+ dias').uncheck();
  await expect(page.getByRole('button', { name: 'Marcar como devolvidas' })).toHaveCount(0);
  await page.getByLabel('Só paradas há 7+ dias').check();
  const marcar = page.getByRole('button', { name: 'Marcar como devolvidas' });
  await expect(marcar).toBeDisabled();

  await page.getByRole('group', { name: 'Bl. A · Apto 201' }).getByLabel(/Todas do apto/).check();
  await page.getByLabel(/BP0203/).check();
  await expect(page.getByTestId('return-count')).toHaveText('2');
  await expect(marcar).toBeEnabled();
  await marcar.click();

  await expect(page.getByRole('heading', { name: 'Devolver 2 encomendas?' })).toBeVisible();
  const devolver = page.getByRole('button', { name: 'Devolver', exact: true });
  await expect(devolver).toBeDisabled();
  await page.getByLabel('Motivo').fill('Esquecidas pelo morador');
  await devolver.click();
  await expect(page.getByText('2 encomendas devolvidas.')).toBeVisible();

  await expect(page.getByText(/encomendas? em/)).toBeFocused();
  await page.getByLabel('Só paradas há 7+ dias').uncheck();
  await expect(page.getByTestId('pending-total')).toHaveText('2'); // 202 e 110
});

test('ID-047: clique duplo em Devolver grava uma vez só, sem erro', async ({ page }) => {
  await prepararParadas(page);
  await page.getByLabel(/BP0201/).check();
  await page.getByRole('button', { name: 'Marcar como devolvidas' }).click();
  await page.getByLabel('Motivo').fill('Esquecida');
  await page.getByRole('button', { name: 'Devolver', exact: true }).dblclick();
  await expect(page.getByText('1 encomenda devolvida.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  await page.getByRole('button', { name: /Histórico/ }).click();
  await page.getByRole('button', { name: /BP0201/ }).click();
  await expect(page.locator('.timeline li').filter({ hasText: 'devolvido' })).toHaveCount(1);
});

test('ID-047: encomenda baixada em outra aba é recusada com a mensagem dentro do diálogo', async ({ context }) => {
  const p1 = await context.newPage();
  await prepararParadas(p1);
  await p1.getByLabel(/BP0201/).check();
  await p1.getByLabel(/BP0202/).check();
  await p1.getByRole('button', { name: 'Marcar como devolvidas' }).click();
  await expect(p1.getByRole('heading', { name: 'Devolver 2 encomendas?' })).toBeVisible();

  // Outra aba devolve a BP0202 pelo Histórico enquanto o diálogo está aberto.
  const p2 = await context.newPage();
  await p2.goto('/');
  await p2.getByPlaceholder('PIN', { exact: true }).fill(PIN);
  await p2.getByRole('button', { name: 'Entrar' }).click();
  await expect(p2.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await informarOperador(p2, 'Outro Porteiro');
  await p2.getByRole('button', { name: /Histórico/ }).click();
  await p2.getByRole('button', { name: /BP0202/ }).click();
  await p2.getByRole('button', { name: 'Devolvida à transportadora' }).click();
  await p2.getByLabel('Motivo').fill('Outra aba');
  await p2.getByRole('button', { name: 'Confirmar' }).click();
  await expect(p2.getByText('Alteração registrada.')).toBeVisible();

  await p1.bringToFront();
  await p1.getByLabel('Motivo').fill('Esquecidas');
  await p1.getByRole('button', { name: 'Devolver', exact: true }).click();
  const alerta = p1.locator('dialog').getByRole('alert');
  await expect(alerta).toContainText('BP0202');
  await expect(alerta).toContainText('já foi baixada');
  await expect(p1.locator('dialog')).toBeVisible();
});
