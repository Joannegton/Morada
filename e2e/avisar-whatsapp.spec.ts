import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes, PIN } from './helpers';

const HREF_SEM_TEL = 'https://wa.me/?text=H%C3%A1%201%20encomenda%20na%20portaria%20para%20o%20Bl.%20A%20%C2%B7%20Apto%20302.';

async function ler(page: Page, codigo: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  // Espera a tela de recebimento renderizar antes de olhar se o <details> já está aberto.
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
}

async function receber(page: Page, codigo: string, apto: string, bloco: string) {
  await ler(page, codigo);
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Salvar' }).click();
  // Só segue quando o pacote foi gravado (o painel só aparece depois do save).
  await expect(page.locator('section.notice')).toContainText(`Apto ${apto}`);
}

test.beforeEach(async ({ page }) => {
  // Nunca abre o WhatsApp de verdade; os links só têm o href lido.
  await page.route('https://wa.me/**', (route) => route.abort());
});

test('ID-022: depois de salvar, painel com WhatsApp sem telefone, sem código de rastreio', async ({ page }) => {
  const csp: string[] = [];
  page.on('console', (m) => /Content Security Policy/i.test(m.text()) && csp.push(m.text()));
  await criarPinEOperador(page);
  await receber(page, 'BR123456789XYZ', '302', 'A');

  const painel = page.locator('section.notice');
  await expect(painel).toContainText('✓ Registrado: Bl. A · Apto 302');
  const link = painel.getByRole('link', { name: 'WhatsApp (escolher contato)' });
  await expect(link).toHaveAttribute('href', HREF_SEM_TEL);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/);
  await expect(link).toHaveAttribute('rel', /noreferrer/);
  expect(await link.getAttribute('href')).not.toContain('BR123456789XYZ');
  await expect(painel).toContainText('Sem telefone cadastrado.');
  await expect(painel.getByRole('button', { name: 'Copiar aviso' })).toBeVisible();
  // Sem navigator.share, não há botão "Compartilhar".
  await expect(painel.getByRole('button', { name: 'Compartilhar' })).toHaveCount(0);

  // Ler a próxima etiqueta limpa o painel.
  await ler(page, 'NEXT0001');
  await expect(page.locator('section.notice')).toHaveCount(0);
  expect(csp).toEqual([]);
});

test('ID-022: "Pronto" fecha o painel', async ({ page }) => {
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '10', '');
  await expect(page.locator('section.notice')).toContainText('✓ Registrado: Apto 10');
  await page.getByRole('button', { name: 'Pronto' }).click();
  await expect(page.locator('section.notice')).toHaveCount(0);
});

test('ID-023: Avisar em "Na portaria" (2 pacotes), copiar, compartilhar e retirada intacta', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    (window as unknown as { __shared: unknown[] }).__shared = [];
    navigator.share = (data?: ShareData) => {
      (window as unknown as { __shared: unknown[] }).__shared.push(data);
      return Promise.resolve();
    };
  });
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');
  await receber(page, 'BBB222', '302', 'A');

  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByRole('button', { name: 'Copiar lista geral' })).toBeVisible();
  await page.getByRole('button', { name: 'Avisar Bl. A · Apto 302', exact: true }).click();

  const dialogo = page.getByRole('dialog', { name: 'Avisar Bl. A · Apto 302', exact: true });
  await expect(dialogo).toContainText('2 encomendas');
  const texto = 'Há 2 encomendas na portaria para o Bl. A · Apto 302.';
  const link = dialogo.getByRole('link', { name: 'WhatsApp (escolher contato)' });
  await expect(link).toHaveAttribute('href', `https://wa.me/?text=${encodeURIComponent(texto)}`);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/);
  expect(await link.getAttribute('href')).not.toMatch(/AAA111|BBB222/);

  await dialogo.getByRole('button', { name: 'Copiar aviso' }).click();
  await expect(page.getByText('Aviso copiado.')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(texto);

  await dialogo.getByRole('button', { name: 'Compartilhar' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __shared: unknown[] }).__shared)).toEqual([{ text: texto }]);

  await dialogo.getByRole('button', { name: 'Fechar' }).click();
  await expect(dialogo).toHaveCount(0);

  // Tocar no apto continua levando à retirada.
  await page.locator('.list__button').first().click();
  await expect(page.getByRole('heading', { name: 'Bl. A · Apto 302', exact: true })).toBeVisible();
});

const cardTel = (page: Page) => page.locator('.card', { hasText: 'Telefones dos apartamentos (opcional)' });

async function cadastrar(page: Page, bloco: string, apto: string, telefone: string, rotulo = '') {
  const c = cardTel(page);
  await c.getByRole('button', { name: 'Adicionar telefone' }).click();
  await c.getByLabel('Bloco (opcional)').fill(bloco);
  await c.getByLabel('Apartamento').fill(apto);
  await c.getByLabel('Telefone', { exact: true }).fill(telefone);
  if (rotulo) await c.getByLabel(/Rótulo/).fill(rotulo);
  await c.getByRole('button', { name: 'Salvar' }).click();
}

test('ID-022/023: telefones cadastrados viram links, foco, Esc e volta ao "escolher contato"', async ({ page }) => {
  test.setTimeout(120_000);
  await criarPinEOperador(page);
  await irParaAjustes(page);
  const c = cardTel(page);

  // a) chave normalizada ("a"/"0302" casa com A/302)
  await cadastrar(page, 'a', '0302', '(11) 98765-4321', 'Ana');
  await expect(c.getByText('Ana · (11) 98765-4321')).toBeVisible();
  await receber(page, 'TEL111', '302', 'A');

  const painel = page.locator('section.notice');
  await expect(painel).toContainText('✓ Registrado: Bl. A · Apto 302');
  const links = painel.getByRole('link');
  await expect(links).toHaveCount(1);
  await expect(links.first()).toHaveText('WhatsApp · Ana');
  expect(await links.first().getAttribute('href')).toMatch(/^https:\/\/wa\.me\/5511987654321\?text=/);
  await expect(painel).not.toContainText('Sem telefone cadastrado.');
  await expect(painel.locator('.notice__text')).not.toContainText(/\d{8}/);
  const toast = page.getByRole('status').filter({ hasText: 'Registrado' });
  expect(await toast.first().innerText()).not.toMatch(/\d{8}/);

  // b) segundo telefone sem rótulo (edita o cadastro existente)
  await irParaAjustes(page);
  await c.getByRole('button', { name: 'Editar Ana Bl. A · Apto 302' }).click();
  await c.getByRole('button', { name: '+ Segundo telefone' }).click();
  await c.getByLabel('Segundo telefone').fill('(11) 3456-7890');
  await c.getByRole('button', { name: 'Salvar' }).click();
  await expect(c.getByText('(11) 3456-7890')).toBeVisible();

  await page.getByRole('button', { name: /Na portaria/ }).click();
  const botao = page.getByRole('button', { name: 'Avisar Bl. A · Apto 302', exact: true });
  await botao.click();
  const dialogo = page.getByRole('dialog', { name: 'Avisar Bl. A · Apto 302', exact: true });
  const dois = dialogo.getByRole('link');
  await expect(dois).toHaveCount(2);
  await expect(dois.nth(0)).toHaveText('WhatsApp · Ana');
  await expect(dois.nth(1)).toHaveText('WhatsApp · (11) 3456-7890');
  expect(await dois.nth(0).getAttribute('href')).toMatch(/^https:\/\/wa\.me\/5511987654321\?text=/);
  expect(await dois.nth(1).getAttribute('href')).toMatch(/^https:\/\/wa\.me\/551134567890\?text=/);
  for (const i of [0, 1]) {
    await expect(dois.nth(i)).toHaveAttribute('target', '_blank');
    await expect(dois.nth(i)).toHaveAttribute('rel', /noopener/);
    await expect(dois.nth(i)).toHaveAttribute('rel', /noreferrer/);
  }
  await expect(dois.nth(0)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialogo).toHaveCount(0);
  await expect(botao).toBeFocused();

  // c) apagar os telefones: volta ao link sem número
  await irParaAjustes(page);
  await c.locator('summary').click();
  await c.getByPlaceholder('Senha atual').fill(PIN);
  await c.getByRole('button', { name: 'Apagar todos os telefones' }).click();
  await expect(c.getByText('Nenhum telefone cadastrado.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await page.getByRole('button', { name: 'Avisar Bl. A · Apto 302', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('link')).toHaveText('WhatsApp (escolher contato)');
});
