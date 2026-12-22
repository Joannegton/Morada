import { devices, expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { createFakeSyncServer, type FakeSyncServer } from '../tests/helpers/fake-sync-server';
import { criarContaEAjustes, ligaServidor, ORIGIN, PIN, receber } from './sync-helpers';

/**
 * Pareamento em duas etapas de ponta a ponta (ID-037): DOIS contextos de navegador (dois aparelhos, cada um com o seu
 * IndexedDB) falando com o MESMO servidor falso compartilhado. A câmera não é usada: B cola o texto do QR que A mostra.
 */

test.setTimeout(240_000);

/** Aparelho A: conta criada, uma encomenda e a sincronização ligada. */
async function prepararA(page: Page, server: FakeSyncServer, codigo: string, apto: string): Promise<Locator> {
  server.addEnrollCode('CODIGO-PAR');
  await criarContaEAjustes(page);
  await receber(page, codigo, apto);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('sync-card');
  await card.getByLabel('Código de ativação').fill('CODIGO-PAR');
  await card.getByLabel('PIN para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });
  return card;
}

/** A gera o QR (PIN) e devolve o texto dele. */
async function gerarQr(card: Locator): Promise<string> {
  await card.getByLabel('PIN para adicionar um aparelho').fill(PIN);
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

async function novoAparelho(browser: Browser, baseURL: string, server: FakeSyncServer): Promise<Page> {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], baseURL, serviceWorkers: 'block' });
  await ligaServidor(ctx, server);
  const page = await ctx.newPage();
  await page.goto('/');
  return page;
}

/** B cola o QR e toca em Continuar (o PIN só vem depois da confirmação). */
async function colarQr(page: Page, qr: string): Promise<void> {
  await page.getByLabel('Texto do QR').fill(qr);
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
}

const confirmacoes = (server: FakeSyncServer) => server.requests.filter((r) => r.method === 'POST' && /\/confirm$/.test(r.path)).length;

test('A ativa, B pareia pelo QR, e os dados vão e voltam entre os dois aparelhos', async ({ page, browser }, testInfo) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  const cardA = await prepararA(page, server, 'AAA111222', '1101');
  const qr = await gerarQr(cardA);
  await expect(cardA.getByTestId('pair-status')).toContainText('Aguardando o aparelho novo');

  const b = await novoAparelho(browser, testInfo.project.use.baseURL!, server);
  await b.getByRole('button', { name: 'Entrar num condomínio' }).click();
  await colarQr(b, qr);
  const codigo = ((await b.getByTestId('join-code').textContent({ timeout: 60_000 })) ?? '').replace(/\D/g, '');
  expect(codigo).toMatch(/^\d{6}$/);
  const rotuloA = ((await cardA.getByTestId('pair-condo-label').textContent()) ?? '').match(/[0-9A-F]{4}-[0-9A-F]{4}/)![0];

  // A vê o aparelho novo, mostra o aviso contra engenharia social e pede o código (digitado, não só comparado).
  await expect(cardA.getByText('Um aparelho novo quer entrar.')).toBeVisible({ timeout: 30_000 });
  await expect(cardA.getByText('Digite só o código que aparece no aparelho novo que está na sua mão. Ninguém da administração pede este código por telefone ou mensagem.')).toBeVisible();
  await cardA.getByLabel('Código do aparelho novo').fill(codigo);
  await cardA.getByRole('button', { name: 'Confirmar' }).click();
  await expect(cardA.getByRole('button', { name: 'Adicionar aparelho' })).toBeVisible({ timeout: 30_000 });
  expect(confirmacoes(server)).toBe(1);
  await expect(cardA.getByTestId('condo-label')).toContainText(rotuloA);

  // B mostra o mesmo identificador do condomínio e só então pede o PIN.
  await expect(b.getByTestId('join-condo-label')).toHaveText(rotuloA, { timeout: 60_000 });
  await b.getByPlaceholder('Novo PIN').fill(PIN);
  await b.getByPlaceholder('Repita o PIN').fill(PIN);
  await b.getByRole('button', { name: 'Criar PIN e entrar' }).click();

  // B entra: cofre novo com o PIN dele e o primeiro sync traz a encomenda de A.
  await expect(b.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  await b.locator('main.auth input').fill('Porteiro B');
  await b.getByRole('button', { name: 'Continuar' }).click();
  await b.getByRole('button', { name: /Na portaria/ }).click();
  await expect(b.getByText(/1101/).first()).toBeVisible({ timeout: 60_000 });
  expect(server.activeDevices()).toBe(2);

  // B recebe uma encomenda; depois de sincronizar, ela aparece em A.
  await receber(b, 'BBB333444', '2207');
  await b.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const cardB = b.getByTestId('sync-card');
  await cardB.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardB.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await cardA.getByRole('button', { name: 'Sincronizar agora' }).click();
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/2207/).first()).toBeVisible({ timeout: 30_000 });

  // E o contrário: encomenda nova em A chega em B.
  await receber(page, 'CCC555666', '3303');
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  await cardA.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(cardA.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  await cardB.getByRole('button', { name: 'Sincronizar agora' }).click();
  await b.getByRole('button', { name: /Na portaria/ }).click();
  await expect(b.getByText(/3303/).first()).toBeVisible({ timeout: 30_000 });
});

test('código errado não confirma; Não fui eu recusa B; QR usado e de outro host são tratados', async ({ page, browser }, testInfo) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  const cardA = await prepararA(page, server, 'DDD111222', '4404');
  const qr = await gerarQr(cardA);

  const b = await novoAparelho(browser, testInfo.project.use.baseURL!, server);
  await b.getByRole('button', { name: 'Entrar num condomínio' }).click();

  // QR de outro servidor: recusado sem falar com o servidor.
  const antes = server.requests.length;
  await colarQr(b, qr.replace('sync.e2e.test', 'outro.servidor.test'));
  await expect(b.getByRole('alert')).toContainText('outro servidor');
  expect(server.requests.length).toBe(antes);

  await colarQr(b, qr);
  const codigo = ((await b.getByTestId('join-code').textContent({ timeout: 60_000 })) ?? '').replace(/\D/g, '');
  await expect(cardA.getByText('Um aparelho novo quer entrar.')).toBeVisible({ timeout: 30_000 });

  // Código errado: A não confirma e o servidor não recebe confirmação.
  const errado = String((Number(codigo) + 1) % 1_000_000).padStart(6, '0');
  await cardA.getByLabel('Código do aparelho novo').fill(errado);
  await cardA.getByRole('button', { name: 'Confirmar' }).click();
  await expect(cardA.getByText('Código não confere. Toque em Não fui eu se não reconhece o aparelho.')).toBeVisible();
  expect(confirmacoes(server)).toBe(0);
  expect(server.pendingDevices()).toBe(1);

  // Não fui eu: o aparelho pendente é revogado e B é avisado.
  await cardA.getByRole('button', { name: 'Não fui eu' }).click();
  await expect(cardA.getByRole('button', { name: 'Adicionar aparelho' })).toBeVisible({ timeout: 30_000 });
  await expect(b.getByRole('alert')).toContainText('recusou', { timeout: 30_000 });
  expect(server.pendingDevices()).toBe(0);
  expect(server.activeDevices()).toBe(1);
  expect(confirmacoes(server)).toBe(0);

  // O mesmo QR de novo: já foi usado.
  await colarQr(b, qr);
  await expect(b.getByRole('alert')).toContainText('Este QR já foi usado ou venceu', { timeout: 30_000 });

  // B continua vazio: recarregar volta ao início, sem cofre.
  await b.reload();
  await expect(b.getByRole('button', { name: 'Começar' })).toBeVisible();
});
