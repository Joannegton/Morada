import { openDB } from 'idb';
import { createVaultV1, encryptBytes, encryptJson, type VaultHeaderV1 } from '../../src/crypto/vault';
import { contactContext, pkgContext, SETTINGS_CONTEXT, sigContext } from '../../src/db/contexts';
import { createPackage, markDelivered } from '../../src/domain/packages';
import { DEFAULT_SETTINGS } from '../../src/domain/types';

export const V1_PIN = '482915';
export const V1_PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);

export interface V1Options {
  /** Encomendas gravadas com o formato antigo (a primeira tem assinatura). Padrão: 2. */
  packages?: number;
  contacts?: number;
  /** Quantas encomendas gravar com bytes corrompidos (além das boas). */
  corruptPackages?: number;
  corruptSignatures?: number;
  corruptContacts?: number;
}

/**
 * Banco gerado como o código ANTIGO (DB_VERSION 2, cofre v1: a chave do PBKDF2 cifra os registros).
 * Não usa openDatabase. Depois de chamar, abra com openDatabase(name) para disparar o upgrade para a v3.
 */
export async function createV1Database(name: string, opts: V1Options = {}) {
  const raw = await openDB(name, 2, {
    upgrade(db) {
      db.createObjectStore('meta');
      db.createObjectStore('packages', { keyPath: 'id' });
      db.createObjectStore('signatures', { keyPath: 'id' });
      db.createObjectStore('contacts', { keyPath: 'id' });
    },
  });
  const { header, key } = await createVaultV1(V1_PIN);
  const n = opts.packages ?? 2;
  const ids: string[] = [];
  await raw.put('meta', header, 'vault');
  await raw.put('meta', { id: SETTINGS_CONTEXT, ...(await encryptJson(key, { ...DEFAULT_SETTINGS, lastOperator: 'Ana' }, SETTINGS_CONTEXT)) }, 'settings');
  for (let i = 0; i < n; i++) {
    const id = `pkg-${i + 1}`;
    ids.push(id);
    const p = createPackage({ code: `ML${i + 1}`, carrier: 'mercado_livre', block: 'A', unit: String(300 + i), recipientName: 'Maria' }, 'Ana', new Date(), id);
    const signatureId = i === 0 ? 'sig-1' : undefined;
    await raw.put('packages', { id, ...(await encryptJson(key, signatureId ? markDelivered(p, 'João', signatureId, 'Ana', new Date()) : p, pkgContext(id))) });
    if (signatureId) await raw.put('signatures', { id: signatureId, ...(await encryptBytes(key, V1_PNG, sigContext(signatureId))) });
  }
  const garbage = () => ({ iv: new Uint8Array(12).fill(7), data: new Uint8Array(40).fill(9).buffer });
  for (let i = 0; i < (opts.corruptPackages ?? 0); i++) await raw.put('packages', { id: `bad-pkg-${i}`, ...garbage() });
  for (let i = 0; i < (opts.corruptSignatures ?? 0); i++) await raw.put('signatures', { id: `bad-sig-${i}`, ...garbage() });
  for (let i = 0; i < (opts.contacts ?? 0); i++) {
    const id = `00000000-0000-4000-8000-00000000000${i}`;
    const record = { id, block: 'A', unit: String(100 + i), entries: [{ phone: '11987654321' }], updatedAt: new Date().toISOString() };
    await raw.put('contacts', { id, ...(await encryptJson(key, record, contactContext(id))) });
  }
  for (let i = 0; i < (opts.corruptContacts ?? 0); i++) await raw.put('contacts', { id: `bad-contact-${i}`, ...garbage() });
  const stored = {
    header: (await raw.get('meta', 'vault')) as VaultHeaderV1,
    packages: await raw.getAll('packages'),
    signatures: await raw.getAll('signatures'),
    contacts: await raw.getAll('contacts'),
  };
  raw.close();
  return { key, ids, stored };
}
