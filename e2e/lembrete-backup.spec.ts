import { expect, test } from '@playwright/test';
import { criarPinEOperador, informarOperador, PIN } from './helpers';

test('lembrete de backup: aparece, some após baixar e volta após 8 dias', async ({ page }) => {
  await page.clock.install({ time: new Date() });
  await criarPinEOperador(page);

  await page.getByRole('button', { name: /Receber/ }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('LEMB001');
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill('302');
  await page.getByLabel('Bloco').fill('A');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText(/Bl\. .* · Apto/).first()).toBeVisible();

  const faixa = page.getByText('Faça o backup semanal');
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(faixa).toBeVisible();

  await page.getByRole('button', { name: 'Ir para Ajustes' }).click();
  await expect(page.getByRole('heading', { name: 'Trocar senha' })).toBeVisible();
  await expect(page.getByText('Nenhum backup feito')).toBeVisible();

  const c = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Backup' }) });
  await c.getByPlaceholder('Senha atual').fill(PIN);
  const [download] = await Promise.all([page.waitForEvent('download'), c.getByRole('button', { name: 'Baixar backup' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^backup-portaria_.*\.json$/);

  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  await expect(page.getByText(`Último backup: ${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`)).toBeVisible();

  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(faixa).toHaveCount(0);

  await page.clock.fastForward(8 * 24 * 3600 * 1000);
  // 8 dias parado: o app bloqueia sozinho. Entra de novo.
  await page.getByPlaceholder('Senha da portaria').fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await informarOperador(page);
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(faixa).toBeVisible();
});
