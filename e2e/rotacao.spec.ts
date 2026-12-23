import { expect, test, type Locator, type Page } from '@playwright/test';
import { createFakeSyncServer, type FakeSyncServer } from '../tests/helpers/fake-sync-server';
import { criarContaEAjustes, ligaServidor, ORIGIN, PIN, receber } from './sync-helpers';

/**
 * Troca da chave do condomínio (ID-040), de ponta a ponta: o código novo aparece antes de qualquer envio, sobrevive à queda e
 * ao reinício, e nada em claro fica no aparelho. O Playwright não imprime: `window.print` é trocado por uma função vazia.
 */

test.setTimeout(300_000);

const CODIGO_RE = /^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/;

async function prepararA(page: Page, server: FakeSyncServer, codigo: string, apto: string): Promise<Locator> {
  server.addEnrollCode('CODIGO-ROT');
  await page.addInitScript(() => {
    window.print = () => undefined;
  });
  await criarContaEAjustes(page);
  await receber(page, codigo, apto);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('sync-card');
  await card.getByLabel('Código de ativação').fill('CODIGO-ROT');
  await card.getByLabel('Senha para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });
  return card;
}

async function abrirSeguranca(page: Page): Promise<Locator> {
  await page.getByTestId('open-security').click();
  const tela = page.getByTestId('security');
  await expect(tela.getByRole('heading', { name: 'Segurança', exact: true })).toBeVisible();
  await expect(tela.getByTestId('devices-card')).toBeVisible({ timeout: 30_000 });
  return tela;
}

async function gerarCodigo(tela: Locator): Promise<string> {
  const card = tela.getByTestId('recovery-card');
  await card.getByLabel('Senha para gerar o código de recuperação').fill(PIN);
  await card.getByRole('button', { name: 'Gerar código' }).click();
  const codigo = ((await card.getByTestId('recovery-code').textContent({ timeout: 60_000 })) ?? '').trim();
  await card.getByRole('button', { name: 'Anotei, guardar o código' }).click();
  await expect(card.getByText('Há um código de recuperação.')).toBeVisible({ timeout: 30_000 });
  return codigo;
}

/** Em Segurança: digita o código atual e o PIN e prepara a troca. Devolve o código novo mostrado. */
async function prepararTroca(tela: Locator, atual: string): Promise<string> {
  const card = tela.getByTestId('rotation-card');
  await card.getByLabel('Código de recuperação atual').fill(atual);
  await card.getByLabel('Senha para trocar a chave do condomínio').fill(PIN);
  await card.getByRole('button', { name: 'Trocar a chave', exact: true }).click();
  const novo = ((await card.getByTestId('rotation-code').textContent({ timeout: 90_000 })) ?? '').trim();
  expect(novo).toMatch(CODIGO_RE);
  return novo;
}

/** Algum dos códigos aparece em claro no IndexedDB ou no armazenamento do navegador? */
async function vazou(page: Page, codigos: string[]): Promise<boolean> {
  return page.evaluate(async (lista) => {
    const textos = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
    const dbs = (await indexedDB.databases()).map((d) => d.name!).filter(Boolean);
    for (const nome of dbs) {
      const db = await new Promise<IDBDatabase>((ok, ko) => {
        const r = indexedDB.open(nome);
        r.onsuccess = () => ok(r.result);
        r.onerror = () => ko(r.error);
      });
      for (const store of Array.from(db.objectStoreNames)) {
        const todos = await new Promise<unknown[]>((ok, ko) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => ok(r.result);
          r.onerror = () => ko(r.error);
        });
        textos.push(JSON.stringify(todos, (_k, v: unknown) => (v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)).join(',') : ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v.buffer)).join(',') : v)));
      }
      db.close();
    }
    return lista.some((c) => textos.some((t) => t.includes(c) || t.includes(c.replace(/-/g, ''))));
  }, codigos);
}

async function bloquearEDesbloquear(page: Page): Promise<void> {
  await page.reload();
  await page.getByPlaceholder('Senha da portaria').fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

test('queda no envio, reinício: o código novo volta, e a troca conclui com o código atual', async ({ page }) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  await prepararA(page, server, 'ROT111222', '1101');
  const tela = await abrirSeguranca(page);
  const atual = await gerarCodigo(tela);

  const novo = await prepararTroca(tela, atual);
  expect(novo).not.toBe(atual);
  const painel = tela.getByTestId('rotation-panel');
  await expect(painel.getByText('Código novo. Só vale quando a troca terminar.')).toBeVisible();
  await expect(painel.getByRole('button', { name: 'Copiar' })).toHaveCount(0);
  expect(server.lastRotationId()).toBeNull(); // nada foi ao servidor antes do "Anotei"

  server.failBefore('/v1/rotation', 1); // o envio não chega
  // Se uma sincronização automática estiver rodando, o app responde "Outra janela está sincronizando" e não envia nada
  // (a queda programada fica para o próximo envio): repete o clique até o envio acontecer.
  await expect(async () => {
    expect(server.lastRotationId()).toBeNull(); // no máximo um envio: nada chegou antes de repetir o clique
    const enviar = painel.getByRole('button', { name: 'Anotei, trocar a chave' });
    if (await enviar.isVisible()) await enviar.click({ timeout: 2_000 }).catch(() => undefined);
    await expect(painel.getByTestId('rotation-uncertain')).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  expect(server.lastRotationId()).toBeNull();

  // O app reinicia: o código novo aparece de novo na tela de desbloqueio e o código atual precisa ser digitado outra vez.
  await bloquearEDesbloquear(page);
  const pendente = page.getByTestId('rotation-pending');
  await expect(pendente).toBeVisible({ timeout: 60_000 });
  await expect(pendente.getByTestId('rotation-code')).toHaveText(novo, { timeout: 30_000 });
  await pendente.getByLabel('Código de recuperação atual (para concluir)').fill(atual);
  await pendente.getByRole('button', { name: 'Tentar de novo' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  expect(server.lastRotationId()).not.toBeNull();
  expect(server.events().map((e) => e.type)).toEqual(expect.arrayContaining(['key-rotated', 'recovery-changed']));
});

test('cancelar sem enviar: o código atual continua valendo e a sincronização volta', async ({ page }) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  await prepararA(page, server, 'CAN111222', '2202');
  const tela = await abrirSeguranca(page);
  const atual = await gerarCodigo(tela);

  await prepararTroca(tela, atual);
  const painel = tela.getByTestId('rotation-panel');
  await painel.getByRole('button', { name: 'Cancelar troca' }).click();
  await expect(painel.getByText('O código novo anotado NÃO vale. Continue usando o código atual.')).toBeVisible();
  // Com uma sincronização automática em curso o app responde "Outra janela está sincronizando" e o painel fica: repete o clique.
  await expect(async () => {
    const descartar = painel.getByRole('button', { name: 'Descartar o código novo' });
    if (await descartar.isVisible()) await descartar.click({ timeout: 2_000 }).catch(() => undefined);
    await expect(tela.getByTestId('rotation-panel')).toHaveCount(0, { timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  expect(server.lastRotationId()).toBeNull();
  expect(server.hasRecovery()).toBe(true);
  await expect(tela.getByTestId('recovery-card')).toBeVisible();
});

test('troca pendente e aparelho removido por outra troca: a remoção descarta o pendente e os dados ficam', async ({ page }) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  const card = await prepararA(page, server, 'REM111222', '3303');
  const tela = await abrirSeguranca(page);
  const atual = await gerarCodigo(tela);
  await prepararTroca(tela, atual);
  await page.getByRole('button', { name: 'Voltar' }).click();
  // Com a troca pendente o cartão avisa, esconde "Adicionar aparelho" e pausa a sincronização.
  await expect(card.getByTestId('rotation-notice')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Adicionar aparelho' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toHaveText('Troca de chave pendente. Sincronização pausada.', { timeout: 30_000 });

  // Outra rotação (de outro aparelho) vence: este aparelho é revogado por `key-rotated`.
  const eu = server.deviceStates().find((d) => !d.pending)!.id;
  server.revoke(eu, 'key-rotated');
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Sincronização suspensa', { timeout: 30_000 });
  await page.waitForTimeout(61_000); // a remoção só vale na segunda resposta igual, 60 s depois
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card).toContainText('Removido', { timeout: 60_000 });
  await expect(card).toContainText('troca de chave');
  // Os dados ficam.
  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/3303/).first()).toBeVisible();
});

test('varredura: nem o código atual nem o novo ficam em claro no aparelho, antes e depois da troca', async ({ page }) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  await prepararA(page, server, 'VAR111222', '4404');
  const tela = await abrirSeguranca(page);
  const atual = await gerarCodigo(tela);
  const novo = await prepararTroca(tela, atual);
  expect(await vazou(page, [atual, novo])).toBe(false); // pendente: tudo cifrado
  await expect(async () => {
    const enviar = tela.getByRole('button', { name: 'Anotei, trocar a chave' });
    if (await enviar.isVisible()) await enviar.click({ timeout: 2_000 }).catch(() => undefined); // repete se o app estiver ocupado sincronizando
    await expect(tela.getByTestId('rotation-panel')).toHaveCount(0, { timeout: 20_000 });
  }).toPass({ timeout: 120_000 });
  expect(server.lastRotationId()).not.toBeNull();
  expect(await vazou(page, [atual, novo])).toBe(false);
});
