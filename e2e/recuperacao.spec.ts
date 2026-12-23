import { expect, test, type Locator, type Page } from '@playwright/test';
import { createFakeSyncServer, type FakeSyncServer } from '../tests/helpers/fake-sync-server';
import { criarContaEAjustes, ligaServidor, novoAparelho, ORIGIN, PIN, receber } from './sync-helpers';

/**
 * Código de recuperação, aparelhos e tela de restauração (ID-039), de ponta a ponta. Dois contextos de navegador falam
 * com o MESMO servidor falso. O Playwright não imprime: `window.print` é trocado por uma função vazia.
 */

test.setTimeout(240_000);

async function prepararA(page: Page, server: FakeSyncServer, codigo: string, apto: string): Promise<Locator> {
  server.addEnrollCode('CODIGO-REC');
  await page.addInitScript(() => {
    window.print = () => undefined;
  });
  await criarContaEAjustes(page);
  await receber(page, codigo, apto);
  await page.getByRole('button', { name: 'Ajustes', exact: true }).click();
  const card = page.getByTestId('sync-card');
  await card.getByLabel('Código de ativação').fill('CODIGO-REC');
  await card.getByLabel('Senha para ativar a sincronização').fill(PIN);
  await card.getByRole('button', { name: 'Ativar sincronização' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 60_000 });
  return card;
}

/** Ajustes > Segurança (já em Ajustes). */
async function abrirSeguranca(page: Page): Promise<Locator> {
  await page.getByTestId('open-security').click();
  const tela = page.getByTestId('security');
  await expect(tela.getByRole('heading', { name: 'Segurança' })).toBeVisible();
  await expect(tela.getByTestId('devices-card')).toBeVisible({ timeout: 30_000 });
  return tela;
}

/** Gera o código em Segurança e devolve o texto (depois de "Anotei"). */
async function gerarCodigo(tela: Locator): Promise<string> {
  const card = tela.getByTestId('recovery-card');
  await expect(card.getByTestId('recovery-missing')).toBeVisible();
  await card.getByLabel('Senha para gerar o código de recuperação').fill(PIN);
  await card.getByRole('button', { name: 'Gerar código' }).click();
  const codigo = ((await card.getByTestId('recovery-code').textContent({ timeout: 60_000 })) ?? '').trim();
  expect(codigo).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
  await card.getByRole('button', { name: 'Anotei, guardar o código' }).click();
  await expect(card.getByText('Há um código de recuperação.')).toBeVisible({ timeout: 30_000 });
  return codigo;
}

test('gerar o código, imprimir, entrar com ele em outro aparelho e ser obrigado a gravar um código novo', async ({ page, browser }, testInfo) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  await prepararA(page, server, 'REC111222', '1101');
  const tela = await abrirSeguranca(page);

  // O código aparece antes de valer, com a folha de impressão só com ele e as instruções.
  const card = tela.getByTestId('recovery-card');
  await card.getByLabel('Senha para gerar o código de recuperação').fill(PIN);
  await card.getByRole('button', { name: 'Gerar código' }).click();
  const codigo = ((await card.getByTestId('recovery-code').textContent({ timeout: 60_000 })) ?? '').trim();
  expect(server.hasRecovery()).toBe(false);
  await expect(card.getByText('Guarde lacrado com o síndico. Quem tem este código acessa todos os dados.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Copiar' })).toHaveCount(0); // o código não passa pela área de transferência
  await card.getByRole('button', { name: 'Imprimir' }).click();
  const folha = page.getByTestId('print-sheet');
  await expect(folha).toBeVisible();
  await expect(folha.getByTestId('print-code')).toHaveText(codigo);
  await expect(folha).toContainText('Entrar com o código de recuperação');
  await folha.getByRole('button', { name: 'Fechar' }).click();
  await card.getByRole('button', { name: 'Anotei, guardar o código' }).click();
  await expect(card.getByText('Há um código de recuperação.')).toBeVisible({ timeout: 30_000 });
  expect(server.hasRecovery()).toBe(true);

  // O código não foi gravado no aparelho: nada no armazenamento do navegador o contém.
  const vazou = await page.evaluate(async (c) => {
    const compacto = c.replace(/-/g, '');
    const texto = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })].join('');
    const dbs = (await indexedDB.databases()).map((d) => d.name!).filter(Boolean);
    let achou = texto.includes(c) || texto.includes(compacto);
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
        const dump = JSON.stringify(todos, (_k, v: unknown) => (v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)).join(',') : ArrayBuffer.isView(v) ? Array.from(new Uint8Array(v.buffer)).join(',') : v));
        if (dump.includes(c) || dump.includes(compacto)) achou = true;
      }
      db.close();
    }
    return achou;
  }, codigo);
  expect(vazou).toBe(false);

  // B (vazio) entra com o código: consome o antigo e só anda depois de gravar o novo.
  const b = await novoAparelho(browser, testInfo.project.use.baseURL!, server);
  await b.getByRole('button', { name: 'Entrar num condomínio' }).click();
  await b.getByRole('button', { name: 'Entrar com o código de recuperação' }).click();
  await b.getByLabel('Código de recuperação').fill(codigo.replace(/-/g, '').toLowerCase());
  await b.getByRole('button', { name: 'Usar o código' }).click();
  const novo = ((await b.getByTestId('recovery-code').textContent({ timeout: 60_000 })) ?? '').trim();
  expect(novo).toMatch(/^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
  expect(novo).not.toBe(codigo);
  // O código novo aparece ANTES de consumir o antigo: o servidor ainda não viu nada.
  expect(server.events().map((e) => e.type)).not.toContain('recovery-used');
  await expect(b.getByRole('button', { name: 'Copiar' })).toHaveCount(0);
  await expect(b.getByPlaceholder('Nova senha')).toHaveCount(0); // o PIN só vem depois de anotar o novo
  // Cancelar pede confirmação e dá para voltar ao código.
  await b.getByRole('button', { name: 'Cancelar' }).click();
  await expect(b.getByTestId('cancel-confirm')).toBeVisible();
  await b.getByRole('button', { name: 'Voltar ao código' }).click();
  await expect(b.getByTestId('recovery-code')).toHaveText(novo);
  await b.getByRole('button', { name: 'Anotei, continuar' }).click();
  await expect(b.getByPlaceholder('Nova senha')).toBeVisible({ timeout: 30_000 });
  expect(server.hasRecovery()).toBe(true); // o condomínio nunca ficou sem código
  expect(server.events().map((e) => e.type)).toEqual(expect.arrayContaining(['recovery-created', 'recovery-used']));
  await b.getByPlaceholder('Nova senha').fill(PIN);
  await b.getByPlaceholder('Repita a senha').fill(PIN);
  await b.getByRole('button', { name: 'Criar senha e entrar' }).click();
  await expect(b.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 120_000 });
  await b.locator('main.auth input').fill('Porteiro B');
  await b.getByRole('button', { name: 'Continuar' }).click();
  await b.getByRole('button', { name: /Na portaria/ }).click();
  await expect(b.getByText(/1101/).first()).toBeVisible({ timeout: 60_000 });
  expect(server.activeDevices()).toBe(2);

  // O código antigo não abre mais nada.
  const c = await novoAparelho(browser, testInfo.project.use.baseURL!, server);
  await c.getByRole('button', { name: 'Entrar num condomínio' }).click();
  await c.getByRole('button', { name: 'Entrar com o código de recuperação' }).click();
  await c.getByLabel('Código de recuperação').fill(codigo);
  await c.getByRole('button', { name: 'Usar o código' }).click();
  await expect(c.getByRole('alert')).toContainText('inválido ou já usado', { timeout: 30_000 });
});

test('remover um aparelho; com o limite do dia esgotado, o código de recuperação remove', async ({ page }) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  await prepararA(page, server, 'REM111222', '2202');
  const extras = [await server.addDevice(), await server.addDevice(), await server.addDevice()];
  const tela = await abrirSeguranca(page);
  const codigo = await gerarCodigo(tela);
  const lista = tela.getByTestId('devices-card');
  await expect(lista.getByTestId('device-row')).toHaveCount(4);
  await expect(lista.getByText('(este aparelho)')).toBeVisible();

  const remover = async (id: string): Promise<void> => {
    await lista.getByRole('button', { name: `Remover Aparelho ${id.slice(0, 4)}` }).click();
    await lista.getByLabel('Senha para remover o aparelho').fill(PIN);
    await lista.getByTestId('remove-panel').getByRole('button', { name: 'Remover aparelho', exact: true }).click();
  };

  await remover(extras[0]!.deviceId);
  await expect(lista.getByText(/Removido em \d{2}\/\d{2} \(removido por outro aparelho\)/)).toBeVisible({ timeout: 30_000 });
  expect(server.deviceStates().find((d) => d.id === extras[0]!.deviceId)?.reason).toBe('revoked');
  await remover(extras[1]!.deviceId);
  await expect(lista.getByText(/Removido em/)).toHaveCount(2, { timeout: 30_000 });

  // Terceira remoção: limite do dia. A tela oferece o código.
  await remover(extras[2]!.deviceId);
  await expect(lista.getByTestId('revoke-limit')).toHaveText('Limite de remoções de hoje atingido. Use o código de recuperação para remover mais.');
  await lista.getByLabel('Código de recuperação').fill(codigo);
  await lista.getByRole('button', { name: 'Remover com o código' }).click();
  await expect(lista.getByText(/Removido em/)).toHaveCount(3, { timeout: 30_000 });
  expect(server.hasRecovery()).toBe(true); // remover com o código não o consome

  // Os eventos aparecem; os feitos por este aparelho têm o par cifrado, então nenhum é destacado.
  const eventos = tela.getByTestId('events-card');
  await expect(eventos.getByText('Aparelho removido').first()).toBeVisible();
  await expect(eventos.getByTestId('event-unpaired')).toHaveCount(0);
});

test('servidor restaurado: tela de recadastro, nunca "pareie de novo"', async ({ page }) => {
  const server = createFakeSyncServer(ORIGIN);
  await ligaServidor(page.context(), server);
  const card = await prepararA(page, server, 'RES111222', '3303');
  server.restore({ records: [], head: 0, jseq: 0 });
  await card.getByRole('button', { name: 'Sincronizar agora' }).click();
  await expect(card.getByTestId('sync-status')).toHaveText('Servidor restaurado. Peça o código de recadastro ao administrador.', { timeout: 30_000 });
  await expect(card.getByTestId('restore-form')).toBeVisible();
  await expect(card).not.toContainText(/parear|pareie/i);
  await expect(card.getByRole('button', { name: 'Adicionar aparelho' })).toHaveCount(0);
  await expect(card.getByTestId('open-security')).toHaveCount(0);

  server.addReenrollCode('REENROLL-REC');
  await card.getByLabel('Código de recadastro').fill('REENROLL-REC');
  await card.getByRole('button', { name: 'Recadastrar' }).click();
  await expect(card.getByTestId('sync-status')).toContainText('Tudo sincronizado', { timeout: 30_000 });
  // Sem código de recuperação depois do recadastro: a tela de Segurança pede para gerar.
  const tela = await abrirSeguranca(page);
  await expect(tela.getByTestId('recovery-missing')).toBeVisible();
});
