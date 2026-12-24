import { expect, test } from '@playwright/test';
import { aba, addUser, assinar, entrar, naPortaria, receber, retirar, seed } from './sc-helpers';

test('retirar com assinatura: baixa as encomendas do apto e o síndico vê a assinatura e a trilha no detalhe', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico', packages: [['RET001', '303'], ['RET002', '303'], ['RET003', '404']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await retirar(page, '303', 'José Antônio');
  await expect(page.getByRole('heading', { name: /Retirada registrada: Apto 303, 2 encomendas/ })).toBeVisible();

  await aba(page, 'Na portaria');
  await expect(page.getByTestId('pending-total')).toHaveText('1');
  await expect(page.getByRole('button', { name: /Apto 303/ })).toHaveCount(0);

  await aba(page, 'Histórico');
  await page.locator('li').filter({ hasText: 'RET001' }).getByRole('button').click();
  await expect(page.getByText('José Antônio').first()).toBeVisible();
  const img = page.getByAltText('Assinatura de quem retirou');
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await expect(page.locator('.timeline li').filter({ hasText: 'Entregue' })).toContainText('Retirado por José Antônio');
  await expect(page.locator('.timeline li').filter({ hasText: 'Recebida' })).toBeVisible();
});

test('retirar: botão só liga com nome e assinatura; a assinatura vai dentro do teto 600x220 / 128 KiB', async ({ page, request }) => {
  const u = await seed(request, { packages: [['SIG001', '12']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const bodies: { signaturePng: string; ids: string[]; pickedUpBy: string }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/v1/deliveries')) bodies.push(r.postDataJSON());
  });
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('12');
  await page.getByRole('button', { name: 'Buscar' }).click();
  const confirmar = page.getByRole('button', { name: /Confirmar retirada/ });
  await expect(confirmar).toBeDisabled();
  await page.getByLabel('Nome de quem está retirando').fill('Ana');
  await expect(confirmar).toBeDisabled();
  await assinar(page);
  await expect(confirmar).toBeEnabled();
  await confirmar.click();
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();
  expect(bodies).toHaveLength(1);
  const png = Buffer.from(bodies[0]!.signaturePng, 'base64');
  expect(png.length).toBeLessThanOrEqual(128 * 1024);
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  expect(png.readUInt32BE(16)).toBe(600);
  expect(png.readUInt32BE(20)).toBe(220);
});

test('retirar: resposta perdida e retry com o mesmo clientOpId não duplica nem dá erro', async ({ page, request }) => {
  const u = await seed(request, { packages: [['RTY101', '21'], ['RTY102', '21']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const ids: string[] = [];
  const pngs: string[] = [];
  let first = true;
  await page.route('**/api/v1/deliveries', async (route) => {
    const b = route.request().postDataJSON() as { clientOpId: string; signaturePng: string };
    ids.push(b.clientOpId);
    pngs.push(b.signaturePng);
    if (first) {
      first = false;
      await route.fetch();
      return route.abort('failed');
    }
    return route.continue();
  });
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('21');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill('Carlos');
  await assinar(page);
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByText('Sem conexão. Nada foi salvo.')).toBeVisible();
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByRole('heading', { name: /Retirada registrada: Apto 21, 2 encomendas/ })).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  expect(pngs[0]).toBe(pngs[1]); // os mesmos bytes da assinatura
  await aba(page, 'Histórico');
  await expect(page.locator('li').filter({ hasText: 'Entregue' })).toHaveCount(2);
});

test('retirar: sem rede nada é gravado e o formulário (nome e assinatura) fica para tentar de novo', async ({ page, context, request }) => {
  const u = await seed(request, { packages: [['OFF101', '31']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('31');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill('Paulo');
  await assinar(page);
  await context.setOffline(true);
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByText('Sem conexão. Nada foi salvo.')).toBeVisible();
  await expect(page.getByLabel('Nome de quem está retirando')).toHaveValue('Paulo');
  await expect(page.getByRole('button', { name: /Confirmar retirada/ })).toBeEnabled();
  await context.setOffline(false);
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();
});

test('retirar: encomenda baixada por outra pessoa dá aviso (409) e a lista é relida', async ({ browser, page, request }) => {
  const a = await seed(request, { packages: [['CNF001', '41']] });
  const b = await addUser(request, a, 'porteiro');
  await entrar(page, a.username, a.password);
  await naPortaria(page);
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('41');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill('Primeiro');
  await assinar(page);

  const ctx = await browser.newContext({ baseURL: page.url(), viewport: { width: 412, height: 915 } });
  const other = await ctx.newPage();
  await entrar(other, b.username, b.password);
  await naPortaria(other);
  await retirar(other, '41', 'Segundo');
  await expect(other.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();
  await ctx.close();

  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByText('Essa encomenda já foi baixada.')).toBeVisible();
  await expect(page.getByText('Nenhuma encomenda aguardando para este apartamento.')).toBeVisible();
});

test('porteiro não vê a assinatura de retirada registrada por outro; a administração vê', async ({ browser, page, request }) => {
  const a = await seed(request, { packages: [['SGA001', '51']] });
  const b = await addUser(request, a, 'porteiro', 'Outro Porteiro');
  const s = await addUser(request, a, 'sindico', 'Sindica Teste');
  await entrar(page, a.username, a.password);
  await naPortaria(page);
  await retirar(page, '51', 'Quem Retirou');
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();
  // O próprio porteiro que registrou a retirada vê.
  await aba(page, 'Histórico');
  await page.locator('li').filter({ hasText: 'SGA001' }).getByRole('button').click();
  await expect(page.getByAltText('Assinatura de quem retirou')).toBeVisible();

  const ctx = await browser.newContext({ baseURL: page.url(), viewport: { width: 412, height: 915 } });
  const other = await ctx.newPage();
  await entrar(other, b.username, b.password);
  await naPortaria(other);
  await aba(other, 'Histórico');
  await other.locator('li').filter({ hasText: 'SGA001' }).getByRole('button').click();
  await expect(other.getByText('Quem Retirou').first()).toBeVisible();
  await expect(other.getByRole('heading', { name: 'Apto 51' })).toBeVisible();
  await expect(other.getByAltText('Assinatura de quem retirou')).toHaveCount(0);
  // Direto na API: 403 (S12).
  const id = await other.evaluate(async () => {
    const h = await (await fetch('/api/v1/packages/history')).json();
    return (h.items[0] as { id: string }).id;
  });
  const status = await other.evaluate(async (pid) => (await fetch(`/api/v1/packages/${pid}/signature`)).status, id);
  expect(status).toBe(403);

  await ctx.close();
  const ctx2 = await browser.newContext({ baseURL: page.url(), viewport: { width: 412, height: 915 } });
  const adm = await ctx2.newPage();
  await entrar(adm, s.username, s.password);
  await naPortaria(adm);
  await aba(adm, 'Histórico');
  await adm.locator('li').filter({ hasText: 'SGA001' }).getByRole('button').click();
  await expect(adm.getByAltText('Assinatura de quem retirou')).toBeVisible();
  await ctx2.close();
});

test('receber e retirar de ponta a ponta com dois recebimentos no mesmo apto', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await receber(page, 'E2E001', '102', 'C');
  await receber(page, 'E2E002', '102', 'C');
  await retirar(page, '102', 'Dona Maria', 'C');
  await expect(page.getByRole('heading', { name: /Retirada registrada: Bl. C · Apto 102, 2 encomendas/ })).toBeVisible();
  await aba(page, 'Na portaria');
  await expect(page.getByText('Nenhuma encomenda aguardando retirada.')).toBeVisible();
});

test('retirar: envio que falhou e assinatura refeita sai com PNG e clientOpId novos', async ({ page, request }) => {
  const u = await seed(request, { packages: [['INK001', '61']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const sent: { clientOpId: string; signaturePng: string }[] = [];
  let first = true;
  await page.route('**/api/v1/deliveries', async (route) => {
    sent.push(route.request().postDataJSON());
    if (first) {
      first = false;
      return route.abort('failed'); // nunca chegou ao servidor
    }
    return route.continue();
  });
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('61');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill('Rita');
  await assinar(page);
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByText('Sem conexão. Nada foi salvo.')).toBeVisible();
  // Traço novo por cima: outra assinatura, outra operação.
  const box = (await page.locator('canvas').boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + 120);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 150, { steps: 8 });
  await page.mouse.up();
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]!.clientOpId).not.toBe(sent[0]!.clientOpId);
  expect(sent[1]!.signaturePng).not.toBe(sent[0]!.signaturePng);
});

test('retirar: 409 operacao_divergente tem mensagem própria e relê a lista', async ({ page, request }) => {
  const u = await seed(request, { packages: [['DIV001', '62']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  let lists = 0;
  page.on('request', (r) => {
    if (r.url().includes('/api/v1/packages/pending')) lists++;
  });
  await page.route('**/api/v1/deliveries', (route) =>
    route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'operacao_divergente' }) }),
  );
  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('62');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByLabel('Nome de quem está retirando').fill('Davi');
  await assinar(page);
  const antes = lists;
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByText('Essa retirada mudou desde o primeiro envio')).toBeVisible();
  await expect.poll(() => lists).toBeGreaterThan(antes);
});

test('sessão que cai durante a gravação: volta à entrada e nenhum aviso aparece depois', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await page.route('**/api/v1/packages', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await new Promise((r) => setTimeout(r, 500));
    return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'nao_autenticado' }) });
  });
  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('CAI001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill('5');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByTestId('aviso-entrada')).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.locator('.toast')).toHaveCount(0);
  await expect(page.getByText('Apartamento')).toHaveCount(0);
});
