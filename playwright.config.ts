import { defineConfig, devices } from '@playwright/test';

/**
 * Testes E2E rodam contra o build de produção (dist/, com a CSP real) servido por `server/tests/e2e-server.ts`: a API de
 * verdade (PGlite em memória) e o dist/ na MESMA origem, como atrás do Caddy. Celular simulado: é o aparelho da portaria.
 *
 * Só os testes `sc-*.spec.ts` (servidor central, ID-087) rodam. Os demais specs de `e2e/` são do app com cofre local e
 * sincronização E2E (legado, sai no PR 9): não fazem sentido com a entrada por usuário e senha no servidor e ficam
 * desligados aqui. As telas deles voltam no 5b/6/7, quando os testes são reescritos contra a API.
 */
// Porta configurável (E2E_PORT) para rodar cópias do projeto em paralelo.
// Nunca reaproveita servidor já aberto: com a porta ocupada o teste falha em vez de testar o build de outra pasta.
const PORT = Number(process.env.E2E_PORT ?? 4173);

export default defineConfig({
  testDir: 'e2e',
  testMatch: /sc-.*\.spec\.ts$/,
  fullyParallel: true,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'celular', use: { ...devices['Pixel 7'] } }],
  webServer: {
    command: `npm run build && node server/tests/e2e-server.ts --port ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
