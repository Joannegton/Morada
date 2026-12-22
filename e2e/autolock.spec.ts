import { expect, test, type Page } from '@playwright/test';
import { criarPin, informarOperador, PIN } from './helpers';

const MIN = 60_000;

async function esperaTelaDePin(page: Page, timeout = 5_000) {
  await expect(page.getByPlaceholder('PIN', { exact: true })).toBeVisible({ timeout });
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible({ timeout });
}

test.beforeEach(async ({ page }) => {
  await page.clock.install();
});

test('bloqueia por inatividade na tela "Quem está no turno?" e desbloqueia de novo', async ({ page }) => {
  await criarPin(page);

  await page.clock.runFor(5 * MIN + 30_000);
  await esperaTelaDePin(page);

  await page.getByPlaceholder('PIN', { exact: true }).fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible({ timeout: 30_000 });

  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();
});

test('continua bloqueando por inatividade com o operador informado (fase ready)', async ({ page }) => {
  await criarPin(page);
  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();

  await page.clock.runFor(5 * MIN + 30_000);
  await esperaTelaDePin(page);
});

test('atividade adia o bloqueio', async ({ page }) => {
  await criarPin(page);

  await page.clock.runFor(4 * MIN);
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible();

  const campo = page.locator('main.auth input');
  await campo.click();
  await campo.pressSequentially('Ana');

  await page.clock.runFor(4 * MIN);
  await expect(page.getByRole('heading', { name: 'Quem está no turno?' })).toBeVisible();
  await expect(page.getByPlaceholder('PIN', { exact: true })).toBeHidden();
});

async function definirVisibilidade(page: Page, estado: 'hidden' | 'visible') {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, estado);
}

async function ficarEmSegundoPlano(page: Page, ms: number) {
  await definirVisibilidade(page, 'hidden'); // antes de avançar o relógio
  await page.clock.fastForward(ms);
  await definirVisibilidade(page, 'visible');
}

test('bloqueia ao voltar de segundo plano após 31 s (fase ready)', async ({ page }) => {
  await criarPin(page);
  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();

  await ficarEmSegundoPlano(page, 31_000);
  await esperaTelaDePin(page);
});

test('não bloqueia ao voltar de segundo plano após 29 s (fase ready)', async ({ page }) => {
  await criarPin(page);
  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();

  await ficarEmSegundoPlano(page, 29_000);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();
  await expect(page.getByPlaceholder('PIN', { exact: true })).toBeHidden();
});

test('bloqueia ao voltar de segundo plano após 31 s na tela "Quem está no turno?"', async ({ page }) => {
  await criarPin(page);

  await ficarEmSegundoPlano(page, 31_000);
  await esperaTelaDePin(page);
});

test('bloqueia ao voltar de segundo plano com o relógio do aparelho atrasado (ID-014)', async ({ page }) => {
  await criarPin(page);
  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();

  await definirVisibilidade(page, 'hidden');
  const agora = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(agora - 60 * MIN); // relógio volta 1 hora
  await definirVisibilidade(page, 'visible');
  await esperaTelaDePin(page);
});

test('tecla segurada (repeat) não adia o bloqueio por inatividade', async ({ page }) => {
  await criarPin(page);
  await informarOperador(page);
  await expect(page.getByText('Etiqueta não lê? Digite o código')).toBeVisible();

  // runFor(5 min) dispara ~20 checagens de 15 s e, sob carga, estourava o timeout do teste
  // (30 s). fastForward salta o tempo e dispara o intervalo uma vez, o que basta: a checagem
  // compara Date.now() com a última atividade. Margem larga: se a tecla repetida adiasse a
  // atividade, o bloqueio só viria aos 9 min.
  await page.clock.fastForward(4 * MIN);
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', repeat: true })));
  await page.clock.fastForward(2 * MIN);
  await esperaTelaDePin(page, 15_000);
});
