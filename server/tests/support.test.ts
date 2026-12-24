import { test } from 'node:test';
import { createCentralPglite } from './helpers/central.ts';
import { supportScenarios } from './helpers/support.ts';
import { supportLgpdScenarios } from './helpers/support-lgpd.ts';

// CLI de suporte (ID-084) no PGlite, conectada como portaria_maint (BYPASSRLS). O mesmo código roda no Postgres real em pg.test.ts.
test('CLI de suporte (PGlite, como portaria_maint)', async (t) => {
  const { env, close } = await createCentralPglite();
  try {
    for (const [name, fn] of [...supportScenarios, ...supportLgpdScenarios]) await t.test(name, () => fn(env));
  } finally {
    await close();
  }
});
