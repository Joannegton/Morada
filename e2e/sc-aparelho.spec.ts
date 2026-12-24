import { expect, test, type Page } from '@playwright/test';
import { entrar, naPortaria, seed } from './sc-helpers';

/** Tudo que o aparelho guarda: caches (com cada URL), bancos IndexedDB, localStorage e sessionStorage. */
async function estadoDoAparelho(page: Page) {
  return page.evaluate(async () => {
    const caches_: Record<string, string[]> = {};
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      caches_[name] = (await c.keys()).map((r) => r.url);
    }
    const dbs = (await indexedDB.databases()).map((d) => d.name ?? '');
    return {
      caches: caches_,
      dbs,
      local: Object.keys(localStorage),
      session: Object.keys(sessionStorage),
    };
  });
}

async function comSwAtivo(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  // Uma recarga para o SW (clients.claim) controlar a página.
  await page.reload();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
}

test('S1: depois de entrar, ler e sair, nenhum cache, banco ou storage guarda /api/ nem dado pessoal', async ({ page, request, context }) => {
  const u = await seed(request, { packages: [['BR999', '4242']] });
  const urls: string[] = [];
  const apiFromSw: boolean[] = [];
  context.on('request', (r) => urls.push(r.url()));
  context.on('response', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) apiFromSw.push(r.fromServiceWorker());
  });

  await page.goto('/');
  await comSwAtivo(page);
  await entrar(page, u.username, u.password);
  await naPortaria(page);
  await expect(page.getByText('Apto 4242')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: 'Trocar de pessoa' }).click();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();

  const s = await estadoDoAparelho(page);
  expect(Object.keys(s.caches).length).toBeGreaterThan(0); // o shell está em cache (abre sem rede)
  for (const list of Object.values(s.caches)) {
    for (const url of list) {
      expect(new URL(url).pathname.startsWith('/api/')).toBe(false);
    }
  }
  expect(JSON.stringify(s)).not.toContain('4242');
  expect(JSON.stringify(s)).not.toContain(u.username);
  expect(s.dbs).toEqual([]);
  expect(s.local).toEqual([]);
  expect(s.session).toEqual([]);

  // O SW nunca atendeu a API; e o app só falou com a própria origem, em /api/v1 (nada de /v1 da sincronização).
  expect(apiFromSw.length).toBeGreaterThan(0);
  expect(apiFromSw.every((x) => !x)).toBe(true);
  for (const url of urls) {
    const p = new URL(url);
    expect(p.origin).toBe(new URL(page.url()).origin);
    expect(p.pathname.startsWith('/v1/')).toBe(false);
  }
});

test('S1: perfil antigo (IndexedDB, pe:*, sessionStorage, cache do shell velho) fica vazio na primeira abertura', async ({ page }) => {
  await page.goto('/');
  await comSwAtivo(page);
  // Semeia o que a versão com cofre deixava.
  await page.evaluate(async () => {
    await new Promise<void>((ok, bad) => {
      const r = indexedDB.open('portaria-encomendas', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('vault');
      r.onsuccess = () => {
        r.result.close();
        ok();
      };
      r.onerror = () => bad(r.error);
    });
    await new Promise<void>((ok) => {
      const r = indexedDB.open('outro-banco-antigo', 1);
      r.onsuccess = () => {
        r.result.close();
        ok();
      };
    });
    localStorage.setItem('pe:cofre-v4', 'x');
    localStorage.setItem('pe:login-index', 'y');
    sessionStorage.setItem('qualquer', 'z');
    const c = await caches.open('portaria-shell-antigo');
    await c.put('./index.html', new Response('velho'));
  });
  expect((await estadoDoAparelho(page)).dbs.sort()).toEqual(['outro-banco-antigo', 'portaria-encomendas']);

  // Troca de cliente: o SW é reinstalado (o activate apaga os caches antigos) e a página abre de novo.
  await page.evaluate(async () => {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  });
  await page.reload();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect.poll(async () => (await estadoDoAparelho(page)).dbs).toEqual([]);
  await expect.poll(async () => Object.keys((await estadoDoAparelho(page)).caches)).not.toContain('portaria-shell-antigo');
  const s = await estadoDoAparelho(page);
  expect(s.local).toEqual([]);
  expect(s.session).toEqual([]);
});

test('S1: SW antigo (o de HEAD) controlando a página: nada de /api/ vai ao cache e o SW novo assume', async ({ page, request, context }) => {
  const u = await seed(request, { packages: [['BR777', '4242']] });
  const apiFromSw: boolean[] = [];
  context.on('response', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) apiFromSw.push(r.fromServiceWorker());
  });
  // Instala o sw.js da versão anterior (fixture e2e/fixtures/sw-head.js) controlando a origem.
  await page.goto('/icon.svg');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw-old.js', { scope: '/' });
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? '')).toContain('sw-old.js');
  // Resto que o antigo já tinha gravado.
  await page.evaluate(async () => {
    const c = await caches.open('portaria-shell-antigo');
    await c.put('/api/v1/packages/pending', new Response('[]'));
  });

  await entrar(page, u.username, u.password); // abre o app com o antigo controlando: o cliente troca o SW antes da API
  await naPortaria(page);
  await expect(page.getByText('Apto 4242')).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? '')).toMatch(/\/sw\.js$/);

  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: 'Trocar de pessoa' }).click();
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  const s = await estadoDoAparelho(page);
  expect(Object.keys(s.caches)).not.toContain('portaria-shell-antigo');
  for (const list of Object.values(s.caches)) for (const url of list) expect(new URL(url).pathname).not.toContain('/api/');
  // O SW antigo nunca atendeu uma resposta de /api/ (a troca vem antes da primeira chamada).
  expect(apiFromSw.length).toBeGreaterThan(0);
  expect(apiFromSw.every((x) => !x)).toBe(true);
});
