import { defineConfig, devices } from '@playwright/test';

/**
 * Testes E2E rodam contra o build de produção (vite preview), com a CSP real.
 * Celular simulado: é o aparelho da portaria. Câmera falsa para o leitor não travar.
 */
// Porta configurável (E2E_PORT) para rodar cópias do projeto em paralelo.
// Nunca reaproveita servidor já aberto: com a porta ocupada o teste falha (strictPort)
// em vez de testar silenciosamente o build de outra pasta.
const PORT = Number(process.env.E2E_PORT ?? 4173);
// Segundo build, com sincronização (VITE_SYNC_ORIGIN) só para e2e/sync.spec.ts; o servidor é falso (page.route).
const SYNC_PORT = Number(process.env.E2E_SYNC_PORT ?? PORT + 1);
export const E2E_SYNC_ORIGIN = 'https://sync.e2e.test';

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  // PBKDF2 (600k iterações) e vários navegadores disputando CPU: margem para os passos pesados.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    permissions: ['camera'],
    launchOptions: {
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    },
  },
  projects: [
    { name: 'celular', testIgnore: /(sync|pareamento|recuperacao|rotacao)\.spec\.ts$/, use: { ...devices['Pixel 7'] } },
    {
      name: 'sync',
      testMatch: /(sync|pareamento|recuperacao|rotacao)\.spec\.ts$/,
      // O service worker não deixa o Playwright interceptar a API de sincronização.
      use: { ...devices['Pixel 7'], baseURL: `http://localhost:${SYNC_PORT}`, serviceWorkers: 'block' },
    },
  ],
  webServer: [
    {
      command: `npm run build && npx vite preview --bypass-lock --port ${PORT} --strictPort`,
      url: `http://localhost:${PORT}`,
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      command: `npx vite build --outDir dist-sync && npx vite preview --bypass-lock --outDir dist-sync --port ${SYNC_PORT} --strictPort`,
      url: `http://localhost:${SYNC_PORT}`,
      env: { VITE_SYNC_ORIGIN: E2E_SYNC_ORIGIN },
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
