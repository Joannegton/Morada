import { expect, test, type Browser, type Page } from '@playwright/test';
import { entrar, naPortaria, NEW_PASSWORD, seed } from './sc-helpers';

const unico = (p: string): string => `${p}${Math.random().toString(36).slice(2, 10)}`;

async function abrirEquipe(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Conta', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Equipe' })).toBeVisible();
}

/** Cria uma pessoa pela tela e devolve a senha provisória mostrada. */
async function criarPessoa(page: Page, nome: string, usuario: string, papel: string): Promise<string> {
  await page.getByRole('button', { name: 'Nova pessoa' }).click();
  await page.getByLabel('Nome', { exact: true }).fill(nome);
  await page.getByLabel('Usuário', { exact: true }).fill(usuario);
  await page.getByLabel('Papel').selectOption({ label: papel });
  await page.getByRole('button', { name: 'Criar', exact: true }).click();
  const card = page.getByTestId('provisoria');
  await expect(card).toBeVisible();
  await expect(card).toContainText('só desta vez');
  await expect(card).toContainText('72 h');
  return (await page.getByTestId('provisoria-senha').innerText()).trim();
}

async function novaSenha(page: Page, provisoria: string, nova: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Crie sua senha' })).toBeVisible();
  await page.getByLabel('Senha provisória', { exact: true }).fill(provisoria);
  await page.getByLabel('Senha nova', { exact: true }).fill(nova);
  await page.getByLabel('Repita a senha nova').fill(nova);
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await naPortaria(page);
}

async function outraPessoa(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  return ctx.newPage();
}

test('síndico cria porteiro; ele entra com a provisória e cria a senha; redefinir derruba a sessão dele', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await entrar(page, s.username, s.password);
  await naPortaria(page);
  await abrirEquipe(page);

  const usuario = unico('beto');
  const temp = await criarPessoa(page, 'Beto Souza', usuario, 'Porteiro');
  // A provisória some ao fechar o aviso e não volta na lista.
  await page.getByRole('button', { name: 'Já anotei' }).click();
  await expect(page.getByTestId('provisoria')).toHaveCount(0);
  const linha = page.getByTestId('pessoa').filter({ hasText: 'Beto Souza' });
  await expect(linha).toContainText('senha provisória');
  await expect(page.getByText(temp)).toHaveCount(0);

  // O porteiro entra com a provisória e cria a senha dele.
  const beto = await outraPessoa(browser);
  await beto.goto('/');
  await entrar(beto, usuario, temp);
  await novaSenha(beto, temp, NEW_PASSWORD);
  // Porteiro só vê "Minha senha": sem Equipe nem Auditoria.
  await beto.getByRole('button', { name: 'Conta', exact: true }).click();
  await expect(beto.getByRole('tab', { name: 'Minha senha' })).toBeVisible();
  await expect(beto.getByRole('tab', { name: 'Equipe' })).toHaveCount(0);
  await expect(beto.getByRole('tab', { name: 'Auditoria' })).toHaveCount(0);

  // Redefinir a senha: a sessão do porteiro cai e a senha dele deixa de valer.
  await linha.getByRole('button', { name: 'Redefinir senha' }).click();
  await linha.getByRole('button', { name: 'Gerar senha' }).click();
  const temp2 = (await page.getByTestId('provisoria-senha').innerText()).trim();
  expect(temp2).not.toBe(temp);
  await beto.evaluate(() => window.dispatchEvent(new Event('focus')));
  await beto.getByRole('button', { name: 'Conta', exact: true }).click().catch(() => {});
  await expect(beto.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await entrar(beto, usuario, NEW_PASSWORD);
  await expect(beto.getByRole('alert')).toHaveText('Usuário ou senha incorretos.');
  await entrar(beto, usuario, temp2);
  await expect(beto.getByRole('heading', { name: 'Crie sua senha' })).toBeVisible();
});

test('desativar derruba a sessão e recusa o login; reativar volta', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await entrar(page, s.username, s.password);
  await naPortaria(page);
  await abrirEquipe(page);
  const usuario = unico('ana');
  const temp = await criarPessoa(page, 'Ana Lima', usuario, 'Porteiro');
  await page.getByRole('button', { name: 'Já anotei' }).click();

  const ana = await outraPessoa(browser);
  await ana.goto('/');
  await entrar(ana, usuario, temp);
  await novaSenha(ana, temp, NEW_PASSWORD);

  const linha = page.getByTestId('pessoa').filter({ hasText: 'Ana Lima' });
  await linha.getByRole('button', { name: 'Desativar' }).click();
  await linha.getByRole('button', { name: 'Desativar' }).click(); // confirmação
  await expect(linha).toContainText('desativada');
  await ana.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(ana.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await entrar(ana, usuario, NEW_PASSWORD);
  await expect(ana.getByRole('alert')).toHaveText('Usuário ou senha incorretos.');

  await linha.getByRole('button', { name: 'Reativar' }).click();
  await expect(linha).not.toContainText('desativada');
  await entrar(ana, usuario, NEW_PASSWORD);
  await naPortaria(ana);
});

test('subsíndico só cria porteiro e não vê ação sobre o síndico nem sobre outro subsíndico', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await entrar(page, s.username, s.password);
  await naPortaria(page);
  await abrirEquipe(page);
  // O síndico oferece subsíndico e porteiro.
  await page.getByRole('button', { name: 'Nova pessoa' }).click();
  await expect(page.getByLabel('Papel').locator('option')).toHaveText(['Subsíndico', 'Porteiro']);
  await page.getByRole('button', { name: 'Cancelar' }).click();

  const sub = unico('carla');
  const temp = await criarPessoa(page, 'Carla Dias', sub, 'Subsíndico');
  await page.getByRole('button', { name: 'Já anotei' }).click();
  const outro = unico('dora');
  const temp3 = await criarPessoa(page, 'Dora Reis', outro, 'Subsíndico');
  await page.getByRole('button', { name: 'Já anotei' }).click();
  expect(temp3).toBeTruthy();

  const carla = await outraPessoa(browser);
  await carla.goto('/');
  await entrar(carla, sub, temp);
  await novaSenha(carla, temp, NEW_PASSWORD);
  await abrirEquipe(carla);
  await expect(carla.getByTestId('pessoa')).toHaveCount(3);
  for (const nome of ['Fulana Teste', 'Dora Reis', 'Carla Dias']) {
    const l = carla.getByTestId('pessoa').filter({ hasText: nome });
    await expect(l).toBeVisible();
    await expect(l.getByRole('button')).toHaveCount(0);
  }
  // Só pode criar porteiro.
  await carla.getByRole('button', { name: 'Nova pessoa' }).click();
  await expect(carla.getByLabel('Papel').locator('option')).toHaveText(['Porteiro']);
  await carla.getByRole('button', { name: 'Cancelar' }).click();
  const porteiro = unico('edu');
  await criarPessoa(carla, 'Edu Prado', porteiro, 'Porteiro');
  await carla.getByRole('button', { name: 'Já anotei' }).click();
  const linha = carla.getByTestId('pessoa').filter({ hasText: 'Edu Prado' });
  await expect(linha.getByRole('button', { name: 'Editar' })).toBeVisible();
  // O papel do porteiro só pode ser porteiro para a subsíndica.
  await linha.getByRole('button', { name: 'Editar' }).click();
  await expect(linha.getByLabel('Papel').locator('option')).toHaveText(['Porteiro']);
  // A subsíndica vê a auditoria.
  await carla.getByRole('tab', { name: 'Auditoria' }).click();
  await expect(carla.getByTestId('auditoria-linha').first()).toBeVisible();
});

test('auditoria lista as ações e a cabeça da cadeia; Trocar minha senha pede a atual', async ({ page, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await entrar(page, s.username, s.password);
  await naPortaria(page);
  await abrirEquipe(page);
  await criarPessoa(page, 'Fábio Neri', unico('fabio'), 'Porteiro');
  await page.getByRole('button', { name: 'Já anotei' }).click();
  const linha = page.getByTestId('pessoa').filter({ hasText: 'Fábio Neri' });
  await linha.getByRole('button', { name: 'Redefinir senha' }).click();
  await linha.getByRole('button', { name: 'Gerar senha' }).click();
  await page.getByRole('button', { name: 'Já anotei' }).click();

  await page.getByRole('tab', { name: 'Auditoria' }).click();
  await expect(page.getByTestId('cadeia')).toContainText('Registro íntegro');
  await expect(page.getByTestId('cadeia')).toContainText('Última linha');
  const linhas = page.getByTestId('auditoria-linha');
  await expect(linhas.first()).toContainText('Fulana Teste redefiniu a senha de Fábio Neri.');
  await expect(linhas.nth(1)).toContainText('Fulana Teste criou a conta de Fábio Neri.');

  // Trocar minha senha: a atual errada é recusada; a certa troca.
  await page.getByRole('tab', { name: 'Minha senha' }).click();
  const admin = ['Ponte', 'de', 'vidro', '4829!'].join(' ');
  await page.getByLabel('Senha atual', { exact: true }).fill(`${s.password}x`);
  await page.getByLabel('Senha nova', { exact: true }).fill(admin);
  await page.getByLabel('Repita a senha nova').fill(admin);
  await page.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Senha atual incorreta.' })).toBeVisible();
  await page.getByLabel('Senha atual', { exact: true }).fill(s.password);
  await page.getByRole('button', { name: 'Trocar senha' }).click();
  await expect(page.getByTestId('senha-trocada')).toBeVisible();
  await page.getByRole('tab', { name: 'Auditoria' }).click();
  await expect(page.getByTestId('auditoria-linha').first()).toContainText('trocou a própria senha');
});

test('a atividade do toque em "Salvar senha" que chega depois da troca não derruba a sessão nova', async ({ page, request }) => {
  const s = await seed(request, { mustChange: true });
  // Ordem forçada: o servidor troca a senha; ANTES de o navegador receber o cookie novo, o POST /auth/activity (disparado pelo
  // pointerdown do "Salvar senha") chega ao servidor com o cookie antigo, já apagado, e leva 401. Só depois a resposta da troca
  // chega ao navegador. É a corrida que só aparecia no CI, sob carga.
  let trocada!: () => void;
  const aposTroca = new Promise<void>((r) => (trocada = r));
  let salvou!: () => void;
  const aposSalvar = new Promise<void>((r) => (salvou = r));
  let atividadeFeita!: () => void;
  const aposAtividade = new Promise<void>((r) => (atividadeFeita = r));
  await page.route('**/api/v1/auth/activity', async (route) => {
    await aposTroca;
    const resposta = await route.fetch();
    atividadeFeita();
    await aposSalvar; // a resposta 401 só chega ao app depois de ele já estar na portaria com o cookie novo
    await route.fulfill({ response: resposta });
  });
  await page.route('**/api/v1/auth/password', async (route) => {
    const resposta = await route.fetch();
    trocada();
    await aposAtividade;
    await route.fulfill({ response: resposta });
    salvou();
  });
  await entrar(page, s.username, s.password);
  await novaSenha(page, s.password, NEW_PASSWORD);
  await naPortaria(page);
  await page.waitForTimeout(500);
  await naPortaria(page);
  await expect(page.getByText('Sua sessão acabou')).toHaveCount(0);
});
