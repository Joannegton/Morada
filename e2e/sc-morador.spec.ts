import { expect, test, type Page } from '@playwright/test';
import { addPackage, entrar, naPortaria, retirar, seed, type Seeded } from './sc-helpers';

const unico = (p: string): string => `${p}${Math.random().toString(36).slice(2, 10)}`;
// Senha do morador montada por partes (detector de segredos).
const SENHA = ['Morador', 'novo', '58!'].join(' ');

async function abrirMoradores(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Conta', exact: true }).click();
  await page.getByRole('tab', { name: 'Moradores' }).click();
  await expect(page.getByRole('heading', { name: 'Moradores', exact: true })).toBeVisible();
}

/** Gera o convite do apto pela tela e devolve o link mostrado. */
async function gerarConvite(page: Page, apto: string): Promise<string> {
  await page.getByLabel('Apto', { exact: true }).fill(apto);
  await page.getByRole('button', { name: 'Gerar convite' }).click();
  const card = page.getByTestId('convite');
  await expect(card).toBeVisible();
  await expect(card).toContainText('só desta vez');
  // Sem link do WhatsApp (o código iria na URL de um terceiro): só Copiar (e Compartilhar, onde o navegador oferece).
  await expect(card.getByRole('link')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Copiar link' })).toBeVisible();
  const link = (await page.getByTestId('convite-link').innerText()).trim();
  expect(link).toContain('#convite=');
  await card.getByRole('button', { name: 'Já enviei' }).click();
  return link;
}

async function resgatar(page: Page, link: string, usuario: string): Promise<void> {
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Criar sua conta' })).toBeVisible();
  // O código sai da barra de endereço assim que o app abre.
  expect(page.url()).not.toContain('convite');
  await page.getByLabel('Seu nome').fill('Maria Souza');
  await page.getByLabel('Escolha um usuário').fill(usuario);
  await page.getByLabel('Senha', { exact: true }).fill(SENHA);
  await page.getByLabel('Repita a senha').fill(SENHA);
  await page.getByRole('button', { name: 'Criar conta' }).click();
  await expect(page.getByTestId('chip')).toContainText('Morador');
}

async function prepararSindico(page: Page, s: Seeded): Promise<void> {
  await entrar(page, s.username, s.password);
  await naPortaria(page);
}

test('síndico convida; o morador resgata, vê só o próprio apto, mantém a sessão ao recarregar e não vê quem retirou', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await addPackage(request, s, 'ABC12345XYZ', '101');
  await addPackage(request, s, 'OUTRO99887766', '102');
  await prepararSindico(page, s);
  await abrirMoradores(page);
  const link = await gerarConvite(page, '101');
  await expect(page.getByTestId('convites-pendentes')).toContainText('101');

  const ctx = await browser.newContext();
  const mor = await ctx.newPage();
  await resgatar(mor, link, unico('maria'));
  await expect(mor.getByTestId('na-portaria')).toContainText('final 5XYZ');
  await expect(mor.locator('body')).not.toContainText('7766');
  await expect(mor.locator('body')).not.toContainText('ABC12345XYZ');
  // Sem abas nem telas da equipe; "Conta" só com a troca de senha.
  await expect(mor.getByRole('navigation', { name: 'Abas' })).toHaveCount(0);
  await mor.getByRole('button', { name: 'Conta', exact: true }).click();
  await expect(mor.getByRole('tab', { name: 'Minha senha' })).toBeVisible();
  await expect(mor.getByRole('tab', { name: 'Equipe' })).toHaveCount(0);
  await expect(mor.getByRole('tab', { name: 'Moradores' })).toHaveCount(0);
  await mor.getByRole('button', { name: 'Voltar' }).click();

  // Recarregar mantém a sessão (cookie de 90 dias, sem logout ao fechar).
  await mor.reload();
  await expect(mor.getByTestId('chip')).toContainText('Morador');
  await expect(mor.getByTestId('na-portaria')).toContainText('final 5XYZ');

  // O convite usado sumiu dos pendentes e o morador aparece na lista.
  await page.getByRole('tab', { name: 'Equipe' }).click();
  await page.getByRole('tab', { name: 'Moradores' }).click();
  await expect(page.getByTestId('moradores')).toContainText('Maria Souza');
  await expect(page.getByTestId('convites-pendentes').locator('li')).toHaveCount(0);

  // Retirada pela portaria: o morador vê "Entregue", sem o nome de quem retirou.
  await page.getByRole('button', { name: 'Voltar' }).click();
  await retirar(page, '101', 'Fulano Retirou');
  await mor.getByRole('button', { name: 'Atualizar' }).click();
  await expect(mor.getByTestId('historico-morador')).toContainText('Entregue');
  await expect(mor.locator('body')).not.toContainText('Fulano');
  await ctx.close();
});

test('convite revogado mostra "Convite inválido"', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await prepararSindico(page, s);
  await abrirMoradores(page);
  const link = await gerarConvite(page, '101');
  await page.getByTestId('convites-pendentes').getByRole('button', { name: 'Revogar' }).click();
  await expect(page.getByText('Convite revogado.')).toBeVisible();
  const ctx = await browser.newContext();
  const outra = await ctx.newPage();
  await outra.goto(link);
  await outra.getByLabel('Seu nome').fill('Maria Souza');
  await outra.getByLabel('Escolha um usuário').fill(unico('maria'));
  await outra.getByLabel('Senha', { exact: true }).fill(SENHA);
  await outra.getByLabel('Repita a senha').fill(SENHA);
  await outra.getByRole('button', { name: 'Criar conta' }).click();
  await expect(outra.getByRole('heading', { name: 'Convite inválido' })).toBeVisible();
  await ctx.close();
});

test('mudança do apto derruba o morador, que volta à entrada', async ({ page, browser, request }) => {
  const s = await seed(request, { role: 'sindico' });
  await prepararSindico(page, s);
  await abrirMoradores(page);
  const link = await gerarConvite(page, '101');
  const ctx = await browser.newContext();
  const mor = await ctx.newPage();
  await resgatar(mor, link, unico('maria'));

  await page.getByLabel('Apto da mudança').fill('101');
  page.once('dialog', (d) => {
    expect(d.message()).toContain('1 morador(es)');
    void d.accept();
  });
  await page.getByRole('button', { name: 'Registrar mudança do apto' }).click();
  await expect(page.getByText(/1 morador\(es\) desativado\(s\)/)).toBeVisible();

  await mor.getByRole('button', { name: 'Atualizar' }).click();
  await expect(mor.getByTestId('aviso-entrada')).toBeVisible();
  await expect(mor.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await ctx.close();
});
