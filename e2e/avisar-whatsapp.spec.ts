import { expect, test, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

const HREF_SEM_TEL = 'https://wa.me/?text=H%C3%A1%201%20encomenda%20na%20portaria%20para%20o%20Bl.%20A%20%C2%B7%20Apto%20302.';

async function ler(page: Page, codigo: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  if (await detalhes.isVisible()) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
}

async function receber(page: Page, codigo: string, apto: string, bloco: string) {
  await ler(page, codigo);
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Salvar' }).click();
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
  await page.getByRole('button', { name: 'Avisar Bl. A · Apto 302' }).click();

  const dialogo = page.getByRole('dialog', { name: 'Avisar Bl. A · Apto 302' });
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
  await expect(page.getByRole('heading', { name: 'Bl. A · Apto 302' })).toBeVisible();
});
