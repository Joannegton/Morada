import { expect, test, type Locator, type Page } from '@playwright/test';
import { criarPinEOperador, irParaAjustes, PIN } from './helpers';

// Cada tentativa de PIN roda PBKDF2 (600k) em tempo real: dá folga ao teste.
test.setTimeout(120_000);

const NOVO_PIN = 'Lua cheia 7301!';
const PIN_ERRADO = '111222';

const card = (page: Page, titulo: string) => page.locator('.card', { hasText: titulo });

/** Digita o PIN atual, clica e espera o resultado da tentativa (o PBKDF2 roda em tempo real). */
async function tentar(c: Locator, botao: string | RegExp, pin: string) {
  const campo = c.getByPlaceholder('Senha atual');
  await campo.fill(pin);
  await c.getByRole('button', { name: botao }).click({ timeout: 10_000 });
  await expect(campo).toHaveValue('', { timeout: 30_000 });
}

async function receberEncomenda(page: Page, codigo = 'BR123456789XX', apto = '101') {
  await page.getByText('Etiqueta não lê? Digite o código').click();
  await page.getByPlaceholder('Código da etiqueta').fill(codigo);
  await page.getByRole('button', { name: 'Usar' }).click();
  // O app foca o Apartamento 50 ms depois de abrir o formulário; esperar evita o foco roubar o texto do fill seguinte.
  await expect(page.getByLabel('Apartamento')).toBeFocused();
  await page.getByLabel('Apartamento').fill(apto);
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByText('Recebidas hoje:')).toContainText('1');
}

test('trocar senha: atual errada é rejeitado, certo troca e o antigo deixa de valer', async ({ page }) => {
  await criarPinEOperador(page);
  await irParaAjustes(page);
  const c = card(page, 'Trocar senha');

  await c.getByPlaceholder('Nova senha', { exact: true }).fill(NOVO_PIN);
  await c.getByPlaceholder('Repita a nova senha').fill(NOVO_PIN);
  await tentar(c, 'Trocar senha', PIN_ERRADO);
  await expect(c.getByRole('alert')).toHaveText('Senha incorreta.');
  await expect(c.getByPlaceholder('Senha atual')).toHaveValue('');
  await expect(c.getByPlaceholder('Nova senha', { exact: true })).toHaveValue(NOVO_PIN);
  await expect(c.getByPlaceholder('Repita a nova senha')).toHaveValue(NOVO_PIN);

  await tentar(c, 'Trocar senha', PIN);
  await expect(page.getByRole('status')).toContainText('Senha alterada. Backups antigos continuam abrindo com a senha antiga, mas não leem dados novos.');
  await expect(c.getByPlaceholder('Nova senha', { exact: true })).toHaveValue('');
  await expect(c.getByPlaceholder('Repita a nova senha')).toHaveValue('');

  await page.getByRole('button', { name: 'Bloquear agora' }).click();
  const campoPin = page.getByPlaceholder('Senha da portaria');
  await campoPin.fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toHaveText('Senha incorreta.', { timeout: 30_000 });

  await campoPin.fill(NOVO_PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
});

test('planilha: PIN errado não baixa, PIN certo baixa o CSV', async ({ page }) => {
  await criarPinEOperador(page);
  await irParaAjustes(page);
  const c = card(page, 'Planilha');
  const label = 'Baixar planilha (Excel / CSV)';

  let downloads = 0;
  page.on('download', () => downloads++);

  await tentar(c, label, PIN_ERRADO);
  await expect(c.getByRole('alert')).toHaveText('Senha incorreta.');
  expect(downloads).toBe(0);

  await c.getByPlaceholder('Senha atual').fill(PIN);
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    c.getByRole('button', { name: label }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^encomendas_.*\.csv$/);
});

test('backup: PIN errado não baixa, PIN certo baixa o arquivo', async ({ page }) => {
  await criarPinEOperador(page);
  await irParaAjustes(page);
  const c = card(page, 'Backup');
  const label = 'Baixar backup';

  let downloads = 0;
  page.on('download', () => downloads++);

  await tentar(c, label, PIN_ERRADO);
  await expect(c.getByRole('alert')).toHaveText('Senha incorreta.');
  expect(downloads).toBe(0);

  await c.getByPlaceholder('Senha atual').fill(PIN);
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    c.getByRole('button', { name: label }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^backup-portaria_.*\.json$/);
});

test('apagar tudo em Ajustes exige APAGAR e o PIN atual', async ({ page }) => {
  await criarPinEOperador(page);
  await receberEncomenda(page);
  await irParaAjustes(page);
  const c = card(page, 'Apagar todos os dados');

  await c.getByPlaceholder('Senha atual').fill(PIN);
  await expect(c.getByRole('button', { name: 'Apagar tudo' })).toBeDisabled();

  await c.getByPlaceholder('Digite APAGAR para confirmar').fill('APAGAR');
  await tentar(c, 'Apagar tudo', PIN_ERRADO);
  await expect(c.getByRole('alert')).toHaveText('Senha incorreta.');

  await page.getByRole('button', { name: /Na portaria/ }).click();
  await expect(page.getByText(/101/).first()).toBeVisible();

  await irParaAjustes(page);
  await c.getByPlaceholder('Digite APAGAR para confirmar').fill('APAGAR');
  await c.getByPlaceholder('Senha atual').fill(PIN);
  await c.getByRole('button', { name: 'Apagar tudo' }).click();
  await expect(page.getByRole('button', { name: 'Começar' })).toBeVisible({ timeout: 30_000 });
});

test('apos um PIN errado sem atraso o botao volta ao normal (nao fica em "Aguarde Ns")', async ({ page }) => {
  await criarPinEOperador(page);
  await irParaAjustes(page);
  const c = card(page, 'Planilha');
  await tentar(c, 'Baixar planilha (Excel / CSV)', PIN_ERRADO);
  await c.getByPlaceholder('Senha atual').fill(PIN);
  await expect(c.getByRole('button', { name: 'Baixar planilha (Excel / CSV)' })).toBeEnabled({ timeout: 5_000 });
});

test.describe('bloqueio progressivo e espera de 60 s', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install();
  });

  test('5 PINs errados numa ação travam o botão, e o contador é o mesmo na tela de bloqueio', async ({ page }) => {
    await criarPinEOperador(page);
    await irParaAjustes(page);
    const c = card(page, 'Planilha');
    const label = 'Baixar planilha (Excel / CSV)';

    for (let i = 0; i < 5; i++) await tentar(c, label, PIN_ERRADO);
    await expect(c.getByRole('alert')).toHaveText('Senha incorreta. Aguarde para tentar de novo.');
    const espera = c.getByRole('button', { name: /^Aguarde \d+s$/ });
    await expect(espera).toBeDisabled();

    // Bloquear durante o atraso: a tela de PIN mostra a mesma espera.
    await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
    await page.getByPlaceholder('Senha da portaria').fill(PIN);
    await expect(page.getByRole('button', { name: /^Aguarde \d+s$/ })).toBeDisabled();

    await page.clock.runFor(31_000);
    await expect(page.getByRole('button', { name: 'Entrar' })).toBeEnabled();
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });
  });

  test('passado o atraso, o botão da ação volta ao normal', async ({ page }) => {
    await criarPinEOperador(page);
    await irParaAjustes(page);
    const c = card(page, 'Planilha');
    const label = 'Baixar planilha (Excel / CSV)';

    for (let i = 0; i < 5; i++) await tentar(c, label, PIN_ERRADO);
    await expect(c.getByRole('button', { name: /^Aguarde \d+s$/ })).toBeDisabled();

    await page.clock.runFor(31_000);
    await expect(c.getByRole('button', { name: label })).toBeVisible();
    await c.getByPlaceholder('Senha atual').fill(PIN);
    await expect(c.getByRole('button', { name: label })).toBeEnabled();
  });

  test('"Esqueci a senha": apagar tudo só libera após 60 s e pode ser cancelado', async ({ page }) => {
    await criarPinEOperador(page);
    await page.getByRole('button', { name: 'Bloquear', exact: true }).click();
    await page.getByRole('button', { name: 'Esqueci a senha' }).click();

    const armar = async () => {
      await page.getByPlaceholder('Digite APAGAR', { exact: true }).fill('APAGAR');
      await page.getByRole('button', { name: 'Apagar tudo e recomeçar' }).click();
    };
    const aviso = page.getByText('Isso apaga todas as encomendas e assinaturas deste aparelho. Aguarde 60 s para confirmar.');
    const contando = page.getByRole('button', { name: /^Apagar tudo \(\d+s\)$/ });

    await armar();
    await expect(aviso).toBeVisible();
    await expect(contando).toBeDisabled();

    await page.clock.runFor(30_000);
    await expect(contando).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Confirmar e apagar tudo' })).toBeHidden();

    await page.getByRole('button', { name: 'Cancelar' }).click();
    await expect(aviso).toBeHidden();

    await armar();
    await expect(aviso).toBeVisible();
    await page.clock.runFor(61_000);
    const confirmar = page.getByRole('button', { name: 'Confirmar e apagar tudo' });
    await expect(confirmar).toBeEnabled();
    await confirmar.click();
    await expect(page.getByRole('button', { name: 'Começar' })).toBeVisible({ timeout: 30_000 });
  });
});
