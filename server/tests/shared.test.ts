import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeUnit } from '../../shared/domain/packages.ts';
import { can, canManage } from '../../shared/domain/permissions.ts';
import { validateNewPassword } from '../../shared/domain/password.ts';
import { PermissionError, UserError } from '../../shared/errors.ts';

// Prova que o domínio compartilhado roda no Node (type stripping) e compila no tsconfig do servidor.
test('shared/domain carrega no servidor', () => {
  assert.equal(normalizeUnit(' 0101 '), '101');
  assert.equal(can('porteiro', 'receber'), true);
  assert.equal(can('porteiro', 'exportar-csv'), false);
  assert.equal(canManage({ id: 'a', role: 'sindico' }, { id: 'a', role: 'sindico' }), false);
  assert.equal(validateNewPassword('Girassol azul 42!', { admin: true }), null);
  assert.ok(new PermissionError() instanceof UserError);
});
