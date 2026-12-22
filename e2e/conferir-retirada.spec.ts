import { expect, test, type Page } from '@playwright/test';
import { encodeQr } from '../src/domain/qr';
import { criarPinEOperador } from './helpers';

async function receber(page: Page, codigo: string, apto: string, bloco: string) {
  await page.getByRole('button', { name: /Receber/ }).click();
  const detalhes = page.getByText('Etiqueta não lê? Digite o código');
  await expect(detalhes).toBeVisible();
  if (!(await page.getByPlaceholder('Código da etiqueta').isVisible())) await detalhes.click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText(`Bl. ${bloco} · Apto ${apto}`);
}

/** A câmera falsa passa a mostrar o QR do código (desenhado num canvas). */
async function cameraMostra(page: Page, codigo: string) {
  const m = encodeQr(codigo);
  await page.evaluate(
    ({ modules, size }) => {
      const scale = 8;
      const quiet = 4;
      const side = (size + quiet * 2) * scale;
      const canvas = document.createElement('canvas');
      canvas.width = side;
      canvas.height = side;
      const ctx = canvas.getContext('2d')!;
      const draw = (): void => {
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, side, side);
        ctx.fillStyle = '#000';
        modules.forEach((row, y) =>
          row.forEach((on, x) => {
            if (on) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
          }),
        );
      };
      draw();
      setInterval(draw, 100); // o captureStream só emite quadro quando o canvas muda
      const stream = canvas.captureStream(10);
      navigator.mediaDevices.getUserMedia = async () => stream;
    },
    { modules: m.modules, size: m.size },
  );
}

async function abrirApto(page: Page, apto: string, bloco: string) {
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByLabel('Bloco').fill(bloco);
  await page.getByRole('button', { name: 'Buscar' }).click();
}

async function assinar(page: Page) {
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('sem canvas');
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y + 60, { steps: 5 });
  await page.mouse.up();
}

/** Troca o que a câmera falsa mostra: fecha e abre a câmera de novo. */
async function lerComCamera(page: Page, codigo: string) {
  await cameraMostra(page, codigo);
  await page.getByRole('button', { name: 'Conferir com a câmera' }).click();
}

const conferido = (page: Page, codigo: string) =>
  page.locator('ul.list li', { hasText: codigo }).getByText('✓ Conferido', { exact: true });

test('ID-043: conferir pacote lendo a etiqueta, com dois aptos', async ({ page }) => {
  test.setTimeout(180_000);
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');
  await receber(page, 'AAA222', '302', 'A');
  await receber(page, 'BBB333', '405', 'B');

  await page.getByRole('button', { name: /Retirar/ }).click();
  await abrirApto(page, '302', 'A');
  const lista = page.locator('ul.list');
  await expect(lista.locator('li')).toHaveCount(2);
  await expect(page.getByText('✓ Conferido', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Conferidos' })).toHaveCount(0);
  await page.getByLabel('Nome de quem está retirando').fill('José Antônio');

  // Etiqueta do apto aberto: só aquele pacote fica conferido; a câmera segue aberta; seleção intacta.
  await lerComCamera(page, 'AAA111');
  await expect(conferido(page, 'AAA111')).toBeVisible({ timeout: 60_000 });
  await expect(conferido(page, 'AAA222')).toHaveCount(0);
  await expect(page.locator('.scanner__banner--ok')).toContainText('AAA111 conferido · 1 de 2');
  await expect(page.getByRole('status').filter({ hasText: 'Conferidos 1 de 2' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirmar retirada (1 de 2 conferidos)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fechar câmera' })).toBeVisible();
  await expect(lista.getByRole('checkbox', { checked: true })).toHaveCount(2);
  // A câmera segue mostrando a mesma etiqueta: a releitura avisa que já foi conferida.
  await expect(page.getByText('Já conferido', { exact: true })).toBeVisible({ timeout: 15_000 });

  // Etiqueta de outro apto com nome e conferência: avisa, não troca de apto e não perde nada.
  await page.getByRole('button', { name: 'Fechar câmera' }).click();
  await lerComCamera(page, 'BBB333');
  const aviso = page.getByRole('alert').filter({ hasText: 'Esta etiqueta é do Bl. B · Apto 405, não deste apto. Separe o pacote.' });
  await expect(aviso).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Bl. A · Apto 302' })).toBeVisible();
  await expect(page.getByLabel('Nome de quem está retirando')).toHaveValue('José Antônio');
  await expect(conferido(page, 'AAA111')).toBeVisible();

  // Abrir o outro apto é explícito.
  await aviso.getByRole('button', { name: 'Abrir Bl. B · Apto 405' }).click();
  await expect(page.getByRole('heading', { name: 'Bl. B · Apto 405' })).toBeVisible();
  await expect(page.getByLabel('Nome de quem está retirando')).toHaveValue('');
  await page.getByRole('button', { name: 'Fechar câmera' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('ID-043: etiqueta fora da lista avisa; entregar limpa conferência e aviso', async ({ page }) => {
  test.setTimeout(180_000);
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');
  await receber(page, 'BBB333', '405', 'B');

  await page.getByRole('button', { name: /Retirar/ }).click();
  await abrirApto(page, '302', 'A');
  await lerComCamera(page, 'ZZZ999');
  await expect(page.getByText('Essa encomenda não está aguardando retirada.')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('✓ Conferido', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Fechar câmera' }).click();

  await page.getByLabel('Nome de quem está retirando').fill('José Antônio');
  await assinar(page);
  await lerComCamera(page, 'AAA111');
  await expect(conferido(page, 'AAA111')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('status').filter({ hasText: 'Conferidos 1 de 1 · tudo conferido' })).toBeVisible();
  await page.getByRole('button', { name: 'Fechar câmera' }).click();
  await lerComCamera(page, 'BBB333');
  await expect(page.getByRole('alert').filter({ hasText: 'Esta etiqueta é do Bl. B · Apto 405' })).toBeVisible({ timeout: 60_000 });

  await page.getByRole('button', { name: /Confirmar retirada/ }).click();
  await expect(page.getByRole('heading', { name: /Retirada registrada: Bl\. A · Apto 302, 1 encomenda$/ })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('✓ Conferido', { exact: true })).toHaveCount(0);
  await expect(page.locator('.scanner__banner')).toHaveCount(0);

  // Voltando ao mesmo apto (agora sem pacotes) não sobra conferência.
  await abrirApto(page, '302', 'A');
  await expect(page.getByText('Nenhuma encomenda aguardando para este apartamento.')).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Conferidos' })).toHaveCount(0);
});

test('ID-043: sem apto aberto, ler a etiqueta abre o apto e deixa a câmera aberta', async ({ page }) => {
  test.setTimeout(120_000);
  await criarPinEOperador(page);
  await receber(page, 'CCC444', '501', 'C');
  await page.getByRole('button', { name: /Retirar/ }).click();
  await cameraMostra(page, 'CCC444');
  await page.getByRole('button', { name: 'Ou ler a etiqueta do pacote' }).click();
  await expect(page.getByRole('heading', { name: 'Bl. C · Apto 501' })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('Abri Bl. C · Apto 501')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Fechar câmera' })).toBeVisible();
});

test('ID-045: depois de confirmar a retirada, painel de aviso para o morador', async ({ page }) => {
  test.setTimeout(120_000);
  await page.route('https://wa.me/**', (route) => route.abort());
  await criarPinEOperador(page);
  await receber(page, 'AAA111', '302', 'A');
  await receber(page, 'AAA222', '302', 'A');
  await page.getByRole('button', { name: /Retirar/ }).click();
  await abrirApto(page, '302', 'A');
  await page.getByLabel('Nome de quem está retirando').fill('José Antônio');
  await assinar(page);
  await page.getByRole('button', { name: /Confirmar retirada/ }).click();

  const painel = page.locator('section.notice');
  const titulo = painel.getByRole('heading', { name: 'Retirada registrada: Bl. A · Apto 302, 2 encomendas' });
  await expect(titulo).toBeVisible();
  await expect(titulo).toBeFocused();
  await expect(painel.locator('.notice__text')).toHaveText(
    /^Portaria: 2 encomendas do Bl\. A · Apto 302 retiradas em \d{2}\/\d{2} às \d{2}:\d{2}\.$/,
  );
  const link = painel.getByRole('link', { name: 'WhatsApp (escolher contato)' });
  const href = decodeURIComponent((await link.getAttribute('href')) ?? '');
  expect(href).toMatch(/^https:\/\/wa\.me\/\?text=Portaria: 2 encomendas/);
  expect(href).not.toMatch(/José|AAA111|AAA222/);
  await expect(painel.getByRole('button', { name: 'Copiar aviso' })).toBeVisible();

  await painel.getByRole('button', { name: 'Pronto' }).click();
  await expect(page.locator('section.notice')).toHaveCount(0);
  await expect(page.getByLabel('Apartamento')).toBeFocused();
});
