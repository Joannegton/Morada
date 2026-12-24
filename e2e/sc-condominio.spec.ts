import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { aba, addUser, entrar, naPortaria, receber, retirar, seed } from './sc-helpers';

async function conta(page: Page, tab: string): Promise<void> {
  const aberta = await page.getByRole('tab', { name: tab, exact: true }).isVisible();
  if (!aberta) await page.getByRole('button', { name: 'Conta', exact: true }).click();
  await page.getByRole('tab', { name: tab, exact: true }).click();
}

/** Sai da Conta e volta às abas do dia a dia. */
async function voltar(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Voltar', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Abas' })).toBeVisible();
}

async function cadastrarTelefone(page: Page, apto: string, telefone: string, rotulo = ''): Promise<void> {
  await conta(page, 'Telefones');
  await page.getByRole('button', { name: 'Cadastrar telefone' }).click();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Telefone', { exact: true }).fill(telefone);
  if (rotulo) await page.getByLabel(/^Rótulo/).first().fill(rotulo);
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.getByText('Telefone salvo.')).toBeVisible();
  await voltar(page);
}

test('ajustes: a administração muda retenção e bloqueio, o valor fica no servidor e a auditoria mostra', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await conta(page, 'Ajustes');
  await expect(page.getByRole('button', { name: 'Salvar ajustes' })).toBeDisabled();
  await page.getByLabel('Apagar registros baixados após').selectOption('90');
  await page.getByLabel('Sair sozinho após').selectOption('10');
  await page.getByRole('button', { name: 'Salvar ajustes' }).click();
  await expect(page.getByText('Ajustes salvos.')).toBeVisible();

  // Outra sessão (recarregar sai e entra de novo) lê o que o servidor guardou.
  await page.context().clearCookies();
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await conta(page, 'Ajustes');
  await expect(page.getByLabel('Apagar registros baixados após')).toHaveValue('90');
  await expect(page.getByLabel('Sair sozinho após')).toHaveValue('10');
  await conta(page, 'Auditoria');
  await expect(page.getByTestId('auditoria-linha').first()).toContainText('mudou os ajustes do condomínio');
});

test('aptos: a administração importa a lista, o Receber sugere e recusa apto de fora, e limpar libera de novo', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await conta(page, 'Aptos');
  await expect(page.getByTestId('aptos-total')).toHaveText('Sem lista');
  await page.getByLabel('Lista de apartamentos').fill('101\n102\nA-201\nA 202\nisto não é apto\n101');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('4 aptos na lista.')).toBeVisible();
  await expect(page.getByTestId('aptos-ignorados')).toContainText('1 linha(s) ignorada(s)');
  await expect(page.getByTestId('aptos-total')).toHaveText('4 aptos na lista');

  // Receber: apto de fora é barrado antes de enviar; apto da lista passa e aparece nas sugestões.
  await voltar(page);
  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('LST001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill('999');
  await expect(page.getByText('Esse apartamento não está na lista do condomínio.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Salvar', exact: true })).toBeDisabled();
  await expect(page.locator('#aptos-lista option')).toHaveCount(2); // sem bloco: 101 e 102
  await page.getByLabel('Apartamento').fill('101');
  await expect(page.getByRole('button', { name: 'Salvar', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('Apto 101');
  await page.getByRole('button', { name: 'Pronto' }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('LST002');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Bloco').fill('A');
  await page.getByLabel('Apartamento').fill('0201');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('Bl. A · Apto 201');

  await conta(page, 'Aptos');
  await page.getByRole('button', { name: 'Limpar lista' }).click();
  await page.getByRole('button', { name: 'Apagar a lista' }).click();
  await expect(page.getByTestId('aptos-total')).toHaveText('Sem lista');
  await voltar(page);
  await receber(page, 'LST003', '999');
});

test('telefone e Avisar: o link do WhatsApp sai com o número e o texto certos, sem tocar a rede externa', async ({ page, request }) => {
  const externos: string[] = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'localhost') {
      externos.push(url.hostname);
      return route.abort();
    }
    return route.continue();
  });
  const u = await seed(request, { role: 'sindico' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await cadastrarTelefone(page, '101', '(11) 98765-4321', 'Ana');
  await conta(page, 'Telefones');
  await expect(page.getByTestId('contato')).toContainText('(11) 98765-4321 · Ana');
  await voltar(page);

  await receber(page, 'AVI001', '101');
  await page.getByRole('button', { name: 'Avisar o morador' }).click();
  const aviso = page.getByTestId('aviso');
  await expect(aviso).toContainText('Há 1 encomenda na portaria para o Apto 101.');
  const link = aviso.getByRole('link', { name: 'Avisar Ana' });
  await expect(link).toHaveAttribute('href', `https://wa.me/5511987654321?text=${encodeURIComponent('Há 1 encomenda na portaria para o Apto 101.')}`);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/);
  expect(externos).toEqual([]);

  // Sem telefone: link genérico, sem número.
  await receber(page, 'AVI002', '102');
  await page.getByRole('button', { name: 'Avisar o morador' }).click();
  await expect(page.getByTestId('aviso').getByRole('link', { name: 'Abrir WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/\?text=/);

  // Apagar: a administração apaga os telefones.
  await conta(page, 'Telefones');
  await page.getByRole('button', { name: 'Apagar', exact: true }).click();
  await page.getByRole('button', { name: /Apagar de Apto 101/ }).click();
  await expect(page.getByText('Telefones apagados.')).toBeVisible();
  await expect(page.getByText('Nenhum telefone cadastrado.')).toBeVisible();
  expect(externos).toEqual([]);
});

test('porteiro: não vê ajustes, aptos, telefones nem planilha; só o aviso do apto; o servidor recusa a lista', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await entrar(page, s.username, s.password);
  await naPortaria(page);
  await cadastrarTelefone(page, '101', '(11) 98765-4321');

  const p = await addUser(request, s, 'porteiro', 'Porteiro Teste');
  const ctx = await browser.newContext();
  const pp = await ctx.newPage();
  await entrar(pp, p.username, p.password);
  await naPortaria(pp);
  await pp.getByRole('button', { name: 'Conta', exact: true }).click();
  await expect(pp.getByRole('tab', { name: 'Minha senha' })).toBeVisible();
  for (const nome of ['Ajustes', 'Aptos', 'Telefones', 'Relatórios', 'Equipe', 'Auditoria']) await expect(pp.getByRole('tab', { name: nome, exact: true })).toHaveCount(0);
  await pp.getByRole('button', { name: 'Voltar' }).click();
  await expect(pp.getByText('Baixar planilha')).toHaveCount(0);

  // O servidor decide: a lista de telefones, os ajustes e a planilha dão 403 para o porteiro.
  for (const path of ['/api/v1/contacts', '/api/v1/condo/settings', '/api/v1/export/packages?days=7', '/api/v1/reports/monthly?year=2026&month=1']) {
    expect((await pp.request.get(path)).status(), path).toBe(403);
  }
  // Mas avisa: só o link do apto.
  await receber(pp, 'POR001', '101');
  await pp.getByRole('button', { name: 'Avisar o morador' }).click();
  await expect(pp.getByTestId('aviso').getByRole('link')).toHaveAttribute('href', /^https:\/\/wa\.me\/5511987654321\?text=/);
  await ctx.close();
});

test('planilha: baixa pelo servidor, com fórmulas neutralizadas e sem telefone; o download fica na auditoria', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await cadastrarTelefone(page, '101', '(11) 98765-4321');

  await aba(page, 'Receber');
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill('CSV001');
  await page.getByRole('button', { name: 'Usar' }).click();
  await page.getByLabel('Apartamento').fill('101');
  await page.getByLabel('Nome na etiqueta (opcional)').fill('=HYPERLINK("http://x")');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await expect(page.locator('section.notice')).toContainText('✓ Registrado');

  await conta(page, 'Relatórios');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Baixar planilha/ }).click()]);
  expect(download.suggestedFilename()).toMatch(/^encomendas_.*\.csv$/);
  const csv = readFileSync((await download.path())!, 'utf8');
  expect(csv).toContain('CSV001');
  expect(csv).toContain(`'=HYPERLINK`);
  expect(csv).not.toMatch(/;=HYPERLINK/);
  expect(csv).not.toContain('98765');
  expect(csv).not.toContain('11987');
  await conta(page, 'Auditoria');
  await expect(page.getByTestId('auditoria-linha').first()).toContainText('baixou a planilha de encomendas');
});

test('relatório do mês: contagens do servidor e só da administração', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico', packages: [['REL001', '11'], ['REL002', '12']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await conta(page, 'Relatórios');
  const card = page.getByTestId('relatorio-mes');
  await expect(card).toContainText('Sem encomendas neste mês'); // mês anterior
  await card.getByLabel('Mês').selectOption({ index: 0 });
  await expect(card.locator('dd').first()).toHaveText('2'); // recebidas
  await expect(card).toContainText('Aguardando no fim do mês');
  await expect(card).not.toContainText('REL001');
  await expect(card.getByRole('button', { name: 'Copiar relatório' })).toBeEnabled();
});

test('quem retirou: a administração corrige o nome e fica um evento de reparo no histórico', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await receber(page, 'RET001', '101');
  await retirar(page, '101', 'Jao Sliva');
  await expect(page.getByRole('heading', { name: /Retirada registrada/ })).toBeVisible();
  await aba(page, 'Histórico');
  await page.locator('li').filter({ hasText: 'RET001' }).getByRole('button').click();
  await expect(page.locator('dd', { hasText: 'Jao Sliva' })).toBeVisible();
  await page.getByRole('button', { name: 'Corrigir quem retirou' }).click();
  await page.getByLabel('Nome de quem retirou').fill('João Silva');
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await expect(page.getByText('Alteração registrada.')).toBeVisible();
  await expect(page.locator('dd', { hasText: 'João Silva' })).toBeVisible();
  await expect(page.getByText('nome de quem retirou corrigido')).toBeVisible();
});

test('situação do apto e recebidas hoje: texto sem nome nem código; contagem do dia', async ({ page, request }) => {
  const u = await seed(request, { role: 'porteiro' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await aba(page, 'Receber');
  await expect(page.getByTestId('recebidas-hoje')).toContainText('0');
  await receber(page, 'SIT001', '101');
  await page.getByRole('button', { name: 'Pronto' }).click();
  await expect(page.getByTestId('recebidas-hoje')).toContainText('1');

  await aba(page, 'Retirar');
  await page.getByLabel('Apartamento').fill('101');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await page.getByRole('button', { name: 'Situação do apto' }).click();
  const texto = page.getByTestId('situacao');
  await expect(texto).toContainText('Situação do Apto 101');
  await expect(texto).toContainText('Na portaria: 1 encomenda');
  await expect(texto).not.toContainText('SIT001');
  await expect(texto.getByRole('link', { name: 'Enviar pelo WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/\?text=/);
});

test('aptos: avisa quantos telefones saem da lista antes de salvar e apaga junto', async ({ page, request }) => {
  const u = await seed(request, { role: 'sindico' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await conta(page, 'Aptos');
  await page.getByLabel('Lista de apartamentos').fill('101\n102');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('2 aptos na lista.')).toBeVisible();
  await voltar(page);
  await cadastrarTelefone(page, '102', '(11) 98765-4321');
  await conta(page, 'Aptos');
  await expect(page.getByTestId('aptos-telefones-saem')).toHaveCount(0);
  await page.getByLabel('Lista de apartamentos').fill('101\n103');
  await expect(page.getByTestId('aptos-telefones-saem')).toContainText('1 telefone(s)');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('1 telefone(s) apagado(s).')).toBeVisible();
  await conta(page, 'Telefones');
  await expect(page.getByText('Nenhum telefone cadastrado.')).toBeVisible();
});
