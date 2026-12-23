import { devices, expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { FakeSyncServer } from '../tests/helpers/fake-sync-server';

/** Peças comuns dos e2e com sincronização (servidor falso ligado por `context.route`, criar conta, receber). */

export const ORIGIN = 'https://sync.e2e.test';
export const PIN = 'Tomate verde 4829!';

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'X-Epoch, X-Head, X-Jseq, Retry-After',
};

/** `rede.offline = true` derruba a API (o `setOffline` do Playwright não afeta respostas dadas por `route`). */
export async function ligaServidor(context: BrowserContext, server: FakeSyncServer): Promise<{ offline: boolean }> {
  const rede = { offline: false };
  await context.route(`${ORIGIN}/**`, async (route) => {
    if (rede.offline) return route.abort('connectionfailed');
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      return route.fulfill({
        status: 204,
        headers: { ...CORS, 'access-control-allow-methods': 'GET, POST, PUT, DELETE', 'access-control-allow-headers': 'authorization, content-type, x-key-id', 'access-control-max-age': '600' },
      });
    }
    const url = new URL(req.url());
    const out = await server.handle({ method: req.method(), path: url.pathname, query: url.searchParams, headers: req.headers(), body: req.postData() });
    if (out.network) return route.abort('connectionfailed'); // resposta perdida ou pedido que nem chegou (ganchos do servidor falso)
    await route.fulfill({ status: out.status, headers: { ...out.headers, ...CORS }, body: out.body });
  });
  return rede;
}

export async function criarContaEAjustes(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByPlaceholder('Senha da portaria').fill(PIN);
  await page.getByPlaceholder('Repita a senha').fill(PIN);
  await page.getByRole('button', { name: 'Começar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  await page.locator('main.auth input').fill('Porteiro A');
  await page.getByRole('button', { name: 'Continuar' }).click();
}

export async function receber(page: Page, codigo: string, apto: string): Promise<void> {
  await page.getByRole('button', { name: 'Receber', exact: true }).click();
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.locator('section.notice')).toContainText(`Apto ${apto}`);
}

/** A gera o QR de pareamento (PIN) e devolve o texto dele. */
export async function gerarQr(card: Locator): Promise<string> {
  await card.getByLabel('Senha para adicionar um aparelho').fill(PIN);
  await card.getByRole('button', { name: 'Adicionar aparelho' }).click();
  const img = card.getByRole('img', { name: 'QR para adicionar um aparelho' });
  await expect(img).toBeVisible({ timeout: 60_000 });
  const box = await img.boundingBox();
  expect(box!.width).toBeGreaterThan(150);
  // O segredo só aparece em texto depois de um toque explícito, e com o aviso.
  await expect(card.getByText('Não envie nem fotografe este QR. Quem tiver o QR pode entrar no condomínio.')).toBeVisible();
  await expect(card.getByTestId('pair-qr-text')).toHaveCount(0);
  await card.getByText('Sem câmera? Mostrar o texto do QR').click();
  const texto = (await card.getByTestId('pair-qr-text').textContent()) ?? '';
  expect(texto).toMatch(/^pe-pair:1:sync\.e2e\.test:[0-9a-f-]{36}:[A-Za-z0-9_-]{43}$/);
  return texto;
}

/** Contexto novo (outro aparelho, com IndexedDB próprio) ligado ao mesmo servidor falso. */
export async function novoAparelho(browser: Browser, baseURL: string, server: FakeSyncServer, opts: { abrir?: boolean } = {}): Promise<Page> {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], baseURL, serviceWorkers: 'block' });
  await ligaServidor(ctx, server);
  const page = await ctx.newPage();
  if (opts.abrir !== false) await page.goto('/');
  return page;
}

/** B cola o QR e toca em Continuar (o PIN só vem depois da confirmação). */
export async function colarQr(page: Page, qr: string): Promise<void> {
  await page.getByLabel('Texto do QR').fill(qr);
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
}

/**
 * Pede a sincronização e espera o estado. O motor também sincroniza sozinho ~2 s depois de uma gravação (WRITE_DELAY_MS);
 * sob carga ele pode chegar ao estado esperado antes do clique, e o botão some (ex.: "Servidor restaurado" troca o cartão
 * pelo formulário de recadastro). Por isso o clique é opcional e a espera é pela condição.
 */
export async function sincronizarAte(card: Locator, esperado: string, timeout = 30_000): Promise<void> {
  await expect(async () => {
    const botao = card.getByRole('button', { name: 'Sincronizar agora' });
    if (await botao.isVisible()) await botao.click({ timeout: 2_000 }).catch(() => undefined);
    await expect(card.getByTestId('sync-status')).toContainText(esperado, { timeout: 2_000 });
  }).toPass({ timeout });
}
