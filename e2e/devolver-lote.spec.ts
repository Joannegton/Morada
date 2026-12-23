import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { PIN } from './helpers';
import { semearPorBackup, encomendaSintetica } from './seed-backup';

test.setTimeout(120_000);

/** Semeia por backup 3 encomendas paradas (201, 202, 203) e uma recente (110) e abre o filtro "Só paradas". */
async function prepararParadas(page: Page, testInfo: TestInfo) {
  await semearPorBackup(page, [
    encomendaSintetica({ code: 'BP0201', unit: '201', daysAgo: 10 }),
    encomendaSintetica({ code: 'BP0202', unit: '202', daysAgo: 10 }),
    encomendaSintetica({ code: 'BP0203', unit: '203', daysAgo: 9 }),
    encomendaSintetica({ code: 'BP0110', unit: '110', daysAgo: 1 }),
  ], testInfo.outputPath('backup.json'));
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await page.getByLabel('Só paradas há 7+ dias').check();
}

test('ID-047: devolver em lote as encomendas paradas', async ({ page }, testInfo) => {
  await prepararParadas(page, testInfo);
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

test('ID-047: clique duplo em Devolver grava uma vez só, sem erro', async ({ page }, testInfo) => {
  await prepararParadas(page, testInfo);
  await page.getByLabel(/BP0201/).check();
  await page.getByRole('button', { name: 'Marcar como devolvidas' }).click();
  await page.getByLabel('Motivo').fill('Esquecida');
  await page.getByRole('button', { name: 'Devolver', exact: true }).dblclick();
  await expect(page.getByText('1 encomenda devolvida.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  await page.getByRole('button', { name: /Histórico/ }).click();
  await page.getByRole('button', { name: /BP0201/ }).click();
  await expect(page.locator('.timeline li').filter({ hasText: 'Devolvida' })).toHaveCount(1);
});

test('ID-047: encomenda baixada em outra aba é recusada com a mensagem dentro do diálogo', async ({ context }, testInfo) => {
  const p1 = await context.newPage();
  await prepararParadas(p1, testInfo);
  await p1.getByLabel(/BP0201/).check();
  await p1.getByLabel(/BP0202/).check();
  await p1.getByRole('button', { name: 'Marcar como devolvidas' }).click();
  await expect(p1.getByRole('heading', { name: 'Devolver 2 encomendas?' })).toBeVisible();

  // Outra aba devolve a BP0202 pelo Histórico enquanto o diálogo está aberto.
  const p2 = await context.newPage();
  await p2.goto('/');
  // O aparelho foi semeado com o acesso do síndico (usuário e senha): a outra aba entra do mesmo jeito.
  await p2.getByPlaceholder('Usuário', { exact: true }).fill('porteiro.teste');
  await p2.getByPlaceholder('Senha', { exact: true }).fill(PIN);
  await p2.getByRole('button', { name: 'Entrar' }).click();
  await expect(p2.getByRole('button', { name: 'Ajustes', exact: true })).toBeVisible({ timeout: 120_000 });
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
