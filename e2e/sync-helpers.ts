import { expect, type BrowserContext, type Page } from '@playwright/test';
import type { FakeSyncServer } from '../tests/helpers/fake-sync-server';

/** Peças comuns dos e2e com sincronização (servidor falso ligado por `context.route`, criar conta, receber). */

export const ORIGIN = 'https://sync.e2e.test';
export const PIN = '48291573';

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
    await route.fulfill({ status: out.status, headers: { ...out.headers, ...CORS }, body: out.body });
  });
  return rede;
}

export async function criarContaEAjustes(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByPlaceholder('Novo PIN').fill(PIN);
  await page.getByPlaceholder('Repita o PIN').fill(PIN);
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
