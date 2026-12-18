import { defineConfig, devices } from '@playwright/test';

/**
 * Testes E2E rodam contra o build de produção (vite preview), com a CSP real.
 * Celular simulado: é o aparelho da portaria. Câmera falsa para o leitor não travar.
 */
// Porta configurável (E2E_PORT) para rodar cópias do projeto em paralelo.
// Nunca reaproveita servidor já aberto: com a porta ocupada o teste falha (strictPort)
// em vez de testar silenciosamente o build de outra pasta.
const PORT = Number(process.env.E2E_PORT ?? 4173);

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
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
  projects: [{ name: 'celular', use: { ...devices['Pixel 7'] } }],
  webServer: {
    command: `npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
