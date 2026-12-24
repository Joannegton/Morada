import { expect, test } from '@playwright/test';
import { entrar, naPortaria, NEW_PASSWORD, seed } from './sc-helpers';

test('entra com usuário e senha e vê o chip com nome e papel', async ({ page, request }) => {
  const u = await seed(request, { role: 'porteiro' });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByTestId('chip')).toHaveText('Fulana Teste · Porteiro');
});

test('senha errada: mensagem genérica, continua na entrada e não lembra o usuário', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, 'Errada senha 1!');
  await expect(page.getByRole('alert')).toHaveText('Usuário ou senha incorretos.');
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Usuário')).toHaveValue('');
});

test('primeiro acesso: senha provisória leva a "Crie sua senha"; regra ao vivo; entra com a nova', async ({ page, request }) => {
  const u = await seed(request, { mustChange: true, packages: [['BR111', '305']] });
  await entrar(page, u.username, u.password);
  await expect(page.getByRole('heading', { name: 'Crie sua senha' })).toBeVisible();
  await expect(page.getByTestId('chip')).toHaveCount(0);

  await page.getByLabel('Senha provisória', { exact: true }).fill(u.password);
  await page.getByLabel('Senha nova', { exact: true }).fill('abc');
  await expect(page.getByTestId('falta-senha')).toContainText('Falta');
  await page.getByLabel('Repita a senha nova').fill('abc');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeEnabled();
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  // O servidor aplica a regra: senha fraca é recusada, e a tela continua.
  await expect(page.getByRole('alert').filter({ hasText: /\S/ }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Crie sua senha' })).toBeVisible();

  await page.getByLabel('Senha nova', { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel('Repita a senha nova').fill(NEW_PASSWORD);
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await naPortaria(page);
  await expect(page.getByText('Apto 305')).toBeVisible();

  // Sai e entra de novo com a senha nova; a provisória deixou de valer.
  await page.getByRole('button', { name: 'Trocar de pessoa' }).click();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await entrar(page, u.username, u.password);
  await expect(page.getByRole('alert')).toHaveText('Usuário ou senha incorretos.');
  await entrar(page, u.username, NEW_PASSWORD);
  await naPortaria(page);
});

test('sessão que acaba (401) volta à entrada com aviso', async ({ page, request, context }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await context.clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('aviso-entrada')).toHaveText('Sua sessão acabou. Entre de novo.');
  await expect(page.getByTestId('pending-total')).toHaveCount(0);
});

test('mais de 60 s em segundo plano pede a senha de novo; até 60 s não', async ({ page, request }) => {
  const u = await seed(request, { packages: [['BR222', '410']] });
  await page.clock.install();
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const setVisibility = (state: 'hidden' | 'visible') =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);

  await setVisibility('hidden');
  await page.clock.fastForward(50_000);
  await setVisibility('visible');
  await expect(page.getByTestId('chip')).toBeVisible();

  await setVisibility('hidden');
  await page.clock.fastForward(61_000);
  await setVisibility('visible');
  await expect(page.getByTestId('aviso-entrada')).toContainText('mais de 1 minuto');
  await expect(page.getByText('Apto 410')).toHaveCount(0);
});

test('sair (Trocar de pessoa): Clear-Site-Data, entrada vazia e "voltar" não mostra dados', async ({ page, request }) => {
  const u = await seed(request, { packages: [['BR333', '4242']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByText('Apto 4242')).toBeVisible();

  const logout = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/logout'));
  await page.getByRole('button', { name: 'Trocar de pessoa' }).click();
  expect((await (await logout).allHeaders())['clear-site-data']).toBe('"cache"');
  await expect(page.getByLabel('Usuário')).toHaveValue('');
  await expect(page.getByText('Apto 4242')).toHaveCount(0);

  await page.goBack().catch(() => {});
  expect(await page.content()).not.toContain('Apto 4242');
  // Sem sessão: a API recusa.
  const r = await page.request.get('/api/v1/packages/pending');
  expect(r.status()).toBe(401);
});

test('bloqueio só em memória: recarregar ou ficar oculto e recarregar sempre pede a senha', async ({ page, request }) => {
  const u = await seed(request, { packages: [['BR444', '510']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  // Recarga simples: o pagehide encerra a sessão (logout keepalive).
  await page.reload();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await expect(page.getByText('Apto 510')).toHaveCount(0);
  expect((await page.request.get('/api/v1/packages/pending')).status()).toBe(401);

  // Oculto por mais de 60 s: o timer encerra a sessão no servidor, mesmo sem voltar à tela.
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await page.clock.install();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const logout = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/logout'));
  await page.clock.fastForward(61_000);
  expect((await logout).status()).toBe(204);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
});

test('logout que falha (sem rede): não recarrega e avisa que ainda não saiu', async ({ page, request }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await page.route('**/api/v1/auth/logout', (r) => r.abort());
  await page.getByRole('button', { name: 'Trocar de pessoa' }).click();
  await expect(page.getByRole('alert')).toHaveText('Sem conexão. Você ainda não saiu.');
  await expect(page.getByTestId('chip')).toBeVisible();
});

test('marca de fechada só sai com o logout confirmado: rede bloqueada, recarrega 2x, libera, recarrega -> entrada e sessão morta', async ({ page, request, context }) => {
  const u = await seed(request);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await page.route('**/api/v1/auth/logout', (r) => r.abort());
  await page.reload();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  // O logout do boot foi barrado: a marca continua no aparelho (só o servidor confirmando a apaga).
  expect(await page.evaluate(() => sessionStorage.getItem('portaria:fechada'))).toBe('1');
  await page.unroute('**/api/v1/auth/logout');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('portaria:fechada'))).toBeNull();
  await expect.poll(async () => (await context.request.get('/api/v1/packages/pending')).status()).toBe(401);
});

test('app morto pelo sistema: oculto, o servidor passa dos 60 s e a reabertura cai na entrada; antes disso, a atividade limpa', async ({ page, request, context }) => {
  const u = await seed(request, { packages: [['BR555', '620']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  const setVisibility = (state: 'hidden' | 'visible') =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);

  // Voltou rápido: /auth/activity limpa a marca e a sessão segue valendo mesmo depois de a marca "envelhecer".
  let hiddenSent = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/hidden'));
  await setVisibility('hidden');
  expect((await hiddenSent).status()).toBe(204);
  const activity = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/activity'));
  await setVisibility('visible');
  expect((await activity).status()).toBe(204);
  expect((await request.post('/__e2e/age-hidden', { data: { condoId: u.condoId } })).ok()).toBe(true);
  expect((await context.request.get('/api/v1/packages/pending')).status()).toBe(200);

  // Oculto e nunca mais volta (o sistema matou o app): o servidor passa dos 60 s; outra aba/abertura cai na entrada.
  hiddenSent = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/hidden'));
  await setVisibility('hidden');
  expect((await hiddenSent).status()).toBe(204);
  expect((await request.post('/__e2e/age-hidden', { data: { condoId: u.condoId } })).ok()).toBe(true);
  const reopened = await context.newPage();
  await reopened.goto('/');
  await expect(reopened.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await expect(reopened.getByText('Apto 620')).toHaveCount(0);
  expect((await context.request.get('/api/v1/packages/pending')).status()).toBe(401);
});

test('corrida hidden x activity: o hidden atrasado não deixa a marca viva depois da volta rápida', async ({ page, request, context }) => {
  const u = await seed(request, { packages: [['BR666', '730']] });
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  // Segura o /auth/hidden; a volta acontece com ele ainda em voo.
  let release: () => void = () => {};
  const gate = new Promise<void>((ok) => (release = ok));
  await page.route('**/api/v1/auth/hidden', async (r) => {
    await gate;
    await r.continue();
  });
  const setVisibility = (state: 'hidden' | 'visible') =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  const activity = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/activity'));
  const hiddenDone = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/hidden'));
  await setVisibility('hidden');
  await setVisibility('visible');
  release(); // o hidden chega agora; a atividade só sai depois dele
  expect((await hiddenDone).status()).toBe(204);
  expect((await activity).status()).toBe(204);
  // Sem nenhuma interação, passa dos 60 s: a marca já foi limpa e a sessão continua.
  expect((await request.post('/__e2e/age-hidden', { data: { condoId: u.condoId } })).ok()).toBe(true);
  expect((await context.request.get('/api/v1/packages/pending')).status()).toBe(200);
  await expect(page.getByText('Apto 730')).toBeVisible();
});
