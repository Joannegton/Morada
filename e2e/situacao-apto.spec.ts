import { expect, test, type Locator, type Page } from '@playwright/test';
import { criarPinEOperador } from './helpers';

async function receber(page: Page, codigo: string, apto: string, bloco: string, nome: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByLabel('Nome na etiqueta (opcional)').fill(nome);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText(`Apto ${apto}`);
}

async function semOverflowHorizontal(page: Page) {
  const sobra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(sobra).toBeLessThanOrEqual(0);
}

async function altura48(botao: Locator) {
  const box = await botao.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(48);
}

async function listarAptos(page: Page) {
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await page.getByLabel('Lista de apartamentos').fill('A-302\nA-303');
  await page.getByRole('button', { name: 'Salvar lista' }).click();
  await expect(page.getByText('2 aptos na lista', { exact: true })).toBeVisible();
}

test('ID-067: "Situação do apto" no 360x640, texto sem nome nem código e com a data', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.route('https://wa.me/**', (route) => route.abort());
  await criarPinEOperador(page);
  await receber(page, 'BR987654321ZZ', '302', 'A', 'Mariana Souza Lima');
  await receber(page, 'BR111111111YY', '302', 'A', 'Carlos Pereira');

  // Na linha do apto só ficam o apto e "Avisar"; a situação está na tela de retirada.
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByRole('button', { name: 'Avisar Bl. A · Apto 302' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Situação/ })).toHaveCount(0);
  await semOverflowHorizontal(page);
  await page.locator('.list__button').first().click();

  const abrir = page.getByRole('button', { name: 'Situação do Bl. A · Apto 302' });
  await altura48(abrir);
  await semOverflowHorizontal(page);
  await abrir.click();

  const painel = page.getByRole('dialog');
  const texto = painel.locator('.notice__text');
  await expect(texto).toContainText('Situação do Bl. A · Apto 302');
  await expect(texto).toContainText('2 encomendas');
  const t = (await texto.textContent()) ?? '';
  for (const proibido of ['Mariana', 'Souza', 'Lima', 'Carlos', 'Pereira', 'BR987654321ZZ', '4321ZZ', 'Porteiro']) {
    expect(t).not.toContain(proibido);
  }
  // Só três ações, sem links por telefone, sem aviso de "sem telefone" e foco em "Copiar texto".
  const copiar = painel.getByRole('button', { name: 'Copiar texto' });
  await expect(copiar).toBeFocused();
  await altura48(copiar);
  await expect(painel.getByRole('link')).toHaveCount(1);
  const link = painel.getByRole('link', { name: 'WhatsApp (escolher contato)' });
  await altura48(link);
  await expect(painel.getByText('Sem telefone cadastrado')).toHaveCount(0);
  await expect(painel.getByRole('button', { name: 'Copiar aviso' })).toHaveCount(0);
  const href = decodeURIComponent((await link.getAttribute('href')) ?? '');
  expect(href).toContain('Situação do Bl. A');
  for (const proibido of ['Mariana', 'Carlos', 'ZZ', 'YY']) expect(href).not.toContain(proibido);
  await semOverflowHorizontal(page);
});

test('ID-067: sem pendência, a busca por um apto da lista oferece a situação dele', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.route('https://wa.me/**', (route) => route.abort());
  await criarPinEOperador(page);
  await receber(page, 'BR222222222XX', '302', 'A', 'Ana Souza');
  await listarAptos(page);

  await page.getByRole('button', { name: /Na portaria/ }).click();
  const busca = page.getByPlaceholder('Apto ou bloco');

  // Apto da lista sem pendência: botão no lugar de "Nada encontrado".
  await busca.fill('303');
  const botao = page.getByRole('button', { name: 'Situação do Bl. A · Apto 303' });
  await expect(botao).toBeVisible();
  await expect(page.getByText('Nada encontrado com esse filtro.')).toHaveCount(0);
  await altura48(botao);
  await botao.click();
  await expect(page.getByRole('dialog').locator('.notice__text')).toContainText('Nada aguardando retirada');
  await page.getByRole('button', { name: 'Fechar' }).click();

  // Apto fora da lista: sem botão.
  await busca.fill('999');
  await expect(page.getByText('Nada encontrado com esse filtro.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Situação/ })).toHaveCount(0);
});
