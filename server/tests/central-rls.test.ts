import { test } from 'node:test';
import { centralScenarios, createCentralPglite } from './helpers/central.ts';

// Esquema central no PGlite, com os papéis portaria_app e portaria_maint criados na hora (o mesmo código roda
// no Postgres real, com os papéis do deploy/roles.sql, em pg.test.ts).
test('esquema central: RLS, privilégios, auditoria encadeada e funções auth_* (PGlite)', async (t) => {
  const { env, close } = await createCentralPglite();
  try {
    for (const [name, fn] of centralScenarios) await t.test(name, () => fn(env));
  } finally {
    await close();
  }
});
