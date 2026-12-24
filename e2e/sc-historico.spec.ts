import { expect, test } from '@playwright/test';
import { aba, ageDays, entrar, naPortaria, retirar, seed } from './sc-helpers';

test('histórico: busca por código, apto e quem retirou (no servidor)', async ({ page, request }) => {
  const u = await seed(request, { packages: [['HIS001', '101'], ['HIS002', '202'], ['OUT003', '303']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await retirar(page, '303', 'Zeferino Quintas');
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();

  await aba(page, 'Histórico');
  const busca = page.getByLabel('Buscar no histórico');
  await expect(page.locator('li')).toHaveCount(3);
  await busca.fill('HIS');
  await expect(page.locator('li')).toHaveCount(2);
  await busca.fill('202');
  await expect(page.locator('li')).toHaveCount(1);
  await expect(page.locator('li')).toContainText('HIS002');
  await busca.fill('zeferino');
  await expect(page.locator('li')).toHaveCount(1);
  await expect(page.locator('li')).toContainText('OUT003');
  await busca.fill('nadaassim');
  await expect(page.getByText('Nada encontrado.')).toBeVisible();
});

test('histórico: filtros de situação e de período', async ({ page, request }) => {
  const u = await seed(request, { packages: [['NOV001', '1'], ['VEL001', '2'], ['MED001', '3']] });
  await ageDays(request, u, 'VEL001', 40);
  await ageDays(request, u, 'MED001', 10);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await retirar(page, '1', 'Alguém');
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();

  await aba(page, 'Histórico');
  await expect(page.locator('li')).toHaveCount(3);
  await page.getByLabel('Período').selectOption('30d');
  await expect(page.locator('li')).toHaveCount(2);
  await page.getByLabel('Período').selectOption('7d');
  await expect(page.locator('li')).toHaveCount(1);
  await expect(page.locator('li')).toContainText('NOV001');
  await page.getByLabel('Período').selectOption('hoje');
  await expect(page.locator('li')).toHaveCount(1);
  await page.getByLabel('Período').selectOption('tudo');
  await page.getByLabel('Situação').selectOption('aguardando');
  await expect(page.locator('li')).toHaveCount(2);
  await page.getByLabel('Situação').selectOption('entregue');
  await expect(page.locator('li')).toHaveCount(1);
  await expect(page.locator('li')).toContainText('NOV001');
});

test('histórico pagina no servidor: 200 por página e "Mostrar mais" traz o resto sem repetir', async ({ page, request }) => {
  test.setTimeout(120_000);
  const codes: [string, string][] = Array.from({ length: 205 }, (_, i) => [`PG${String(i).padStart(4, '0')}`, String((i % 50) + 1)]);
  const u = await seed(request, { packages: codes });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Histórico');
  await expect(page.locator('li')).toHaveCount(200);
  await page.getByRole('button', { name: 'Mostrar mais' }).click();
  await expect(page.locator('li')).toHaveCount(205);
  await expect(page.getByRole('button', { name: 'Mostrar mais' })).toHaveCount(0);
  const ids = await page.locator('[data-package-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-package-id')));
  expect(new Set(ids).size).toBe(205);
});

test('detalhe: corrigir apto, devolver e cancelar com motivo; trilha registra tudo', async ({ page, request }) => {
  const u = await seed(request, { packages: [['DET001', '11'], ['DET002', '12'], ['DET003', '13']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Histórico');

  await page.locator('li').filter({ hasText: 'DET001' }).getByRole('button').click();
  await page.getByRole('button', { name: 'Corrigir apartamento' }).click();
  await page.getByLabel('Apartamento').fill('0911');
  await page.getByLabel('Bloco').fill('b');
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await expect(page.getByText('Alteração registrada.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bl. B · Apto 911' })).toBeVisible();
  await expect(page.locator('.timeline li').filter({ hasText: 'Apto corrigido' })).toContainText('→');
  // O aviso dura 3 s: espera sumir para o do próximo passo não se somar a ele.
  await expect(page.getByText('Alteração registrada.')).toHaveCount(0);
  await page.getByRole('button', { name: '← Voltar' }).click();

  await page.locator('li').filter({ hasText: 'DET002' }).getByRole('button').click();
  await page.getByRole('button', { name: 'Devolvida à transportadora' }).click();
  await expect(page.getByRole('button', { name: 'Confirmar' })).toBeDisabled();
  await page.getByLabel('Motivo').fill('Morador recusou');
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await expect(page.getByText('Alteração registrada.')).toBeVisible();
  await expect(page.locator('dd', { hasText: 'Devolvido' })).toBeVisible();
  await expect(page.locator('dd', { hasText: 'Morador recusou' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Corrigir apartamento' })).toHaveCount(0);
  await page.getByRole('button', { name: '← Voltar' }).click();

  await page.locator('li').filter({ hasText: 'DET003' }).getByRole('button').click();
  await page.getByRole('button', { name: /Cancelar registro/ }).click();
  await page.getByLabel('Motivo').fill('Lançada por engano');
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await expect(page.locator('dd', { hasText: 'Cancelado' })).toBeVisible();
  await page.getByRole('button', { name: '← Voltar' }).click();

  await expect(page.locator('li').filter({ hasText: 'DET001' })).toContainText('Na portaria');
  await expect(page.locator('li').filter({ hasText: 'DET002' })).toContainText('Devolvido');
  await expect(page.locator('li').filter({ hasText: 'DET003' })).toContainText('Cancelado');
});

test('detalhe: baixa feita por outra pessoa enquanto a tela estava aberta dá aviso, não grava', async ({ page, request }) => {
  const u = await seed(request, { packages: [['RAC001', '71']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Histórico');
  await page.locator('li').filter({ hasText: 'RAC001' }).getByRole('button').click();
  await page.getByRole('button', { name: 'Devolvida à transportadora' }).click();
  await page.getByLabel('Motivo').fill('Primeira');
  // Outra aba do mesmo usuário baixa antes.
  await page.evaluate(async () => {
    const h = await (await fetch('/api/v1/packages/history')).json();
    const id = (h.items[0] as { id: string }).id;
    await fetch(`/api/v1/packages/${id}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'Outra aba' }) });
  });
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await expect(page.getByText('Essa encomenda já foi baixada.')).toBeVisible();
});
