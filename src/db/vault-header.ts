import { isVaultHeaderV4, MAX_EPOCH, sameVaultHeaderV4, type VaultHeaderV4 } from '../crypto/locks';
import { toHex } from '../crypto/keys';
import { decryptJson, encryptJson, sameVaultHeader, type VaultHeader } from '../crypto/vault';
import { UnknownVaultVersionError, VaultKeyMismatchError, VaultTamperedError } from '../errors';
import type { Db, StoredRecord } from './database';

/** Cabeçalho como fica em `meta['vault']`: v1/v2 (PIN único) ou v4 (fechaduras, ID-056). */
export type StoredVaultHeader = VaultHeader | VaultHeaderV4;

/** Registro de `meta` com a maior epoch vista neste aparelho (R15). Cifrado com a chave de dados. */
export const VAULT_EPOCH_KEY = 'vault-epoch';

/** Marcador local de "este aparelho já foi para o cofre v4" (R3). Sem dado pessoal. */
export const V4_MARKER = 'pe:cofre-v4';

/** Folga abaixo de `MAX_EPOCH`: marcador acima disso não é um cofre real e impediria cofres novos. */
const MARKER_MARGIN = 1_000_000;

/**
 * Lê `meta['vault']` e valida (R6). v1/v2 passam como sempre (sem validação nova); v4 precisa passar em
 * `isVaultHeaderV4`, senão VaultTamperedError; versão desconhecida vira "Recarregue" (app mais novo em outra aba).
 */
export async function readStoredHeader(db: Db): Promise<StoredVaultHeader | undefined> {
  const raw: unknown = await db.get('meta', 'vault');
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null) throw new VaultTamperedError();
  const version = (raw as { version?: unknown }).version;
  if (version === 1 || version === 2) return raw as VaultHeader;
  if (version === 4) {
    if (!isVaultHeaderV4(raw)) throw new VaultTamperedError();
    return raw;
  }
  throw new UnknownVaultVersionError();
}

/**
 * Mesmo cabeçalho, byte a byte. Síncrono (serve dentro de uma transação) e seguro com dado malformado: um v4 só é igual
 * a outro v4 e os dois precisam ter formato válido. v2 nunca é igual a v4.
 */
export function sameStoredHeader(a: StoredVaultHeader, b: StoredVaultHeader): boolean {
  if (a.version === 4 || b.version === 4) {
    if (a.version !== 4 || b.version !== 4) return false;
    return isVaultHeaderV4(a) && isVaultHeaderV4(b) && sameVaultHeaderV4(a, b);
  }
  return sameVaultHeader(a, b);
}

// --- canário vault-epoch (R15) -----------------------------------------------------------------------------------------

export interface VaultEpochRecord {
  epoch: number;
  keyId: string; // hex
}

/** AAD do canário: amarra ao keyId (um canário de outro M nunca decifra). */
const epochContext = (keyId: Uint8Array) => `vault-epoch:v1:${toHex(keyId)}`;

/**
 * Sela a epoch e o keyId do cabeçalho v4 com a chave de dados. É OBRIGATÓRIO no v4: gravar na MESMA transação de todo
 * cabeçalho v4 (criação, migração, rekey, troca de PIN, troca de chave).
 */
export async function sealVaultEpoch(dataKey: CryptoKey, header: VaultHeaderV4): Promise<StoredRecord> {
  const body: VaultEpochRecord = { epoch: header.epoch, keyId: toHex(header.keyId) };
  return { id: VAULT_EPOCH_KEY, ...(await encryptJson(dataKey, body, epochContext(header.keyId))) };
}

/**
 * Confere o canário contra o cabeçalho v4: precisa existir, decifrar, ter o mesmo keyId e `epoch` IGUAL à do cabeçalho.
 * Qualquer divergência (inclusive ausência) é VaultKeyMismatchError. Nunca "regrava depois".
 */
export async function assertVaultEpoch(dataKey: CryptoKey, header: VaultHeaderV4, stored: StoredRecord | undefined): Promise<void> {
  if (!stored) throw new VaultKeyMismatchError();
  try {
    const v = await decryptJson<unknown>(dataKey, stored, epochContext(header.keyId));
    const { epoch, keyId } = (typeof v === 'object' && v !== null ? v : {}) as Partial<VaultEpochRecord>;
    if (epoch === header.epoch && keyId === toHex(header.keyId)) return;
  } catch {
    // não decifra: cai no erro abaixo
  }
  throw new VaultKeyMismatchError();
}

// --- marcador local (R3, R15) -----------------------------------------------------------------------------------------

let injected: Storage | undefined;

/** Troca o armazenamento do marcador (testes). Sem argumento, volta ao `localStorage` global. */
export function useMarkerStorage(storage?: Storage): void {
  injected = storage;
}

function storage(): Storage | undefined {
  if (injected) return injected;
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined; // armazenamento bloqueado
  }
}

/** Grava no marcador a maior epoch v4 vista neste aparelho (nunca diminui). Chamar depois de cada commit de cabeçalho v4. */
export function markVaultV4(epoch: number): void {
  try {
    const store = storage();
    if (!store) return;
    const seen = vaultV4MarkerEpoch();
    if (seen === null || epoch > seen) store.setItem(V4_MARKER, String(epoch));
  } catch {
    // sem espaço ou bloqueado: o canário no banco continua valendo
  }
}

/**
 * Maior epoch vista, ou null sem marcador. Valor fora da faixa (não é inteiro seguro, negativo ou perto demais do limite de epoch)
 * é adulteração: VaultTamperedError (leva à fase `tampered`), nunca um erro genérico.
 */
export function vaultV4MarkerEpoch(): number | null {
  try {
    const raw = storage()?.getItem(V4_MARKER);
    if (raw === null || raw === undefined) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_EPOCH - MARKER_MARGIN) throw new VaultTamperedError();
    return n;
  } catch (e) {
    if (e instanceof VaultTamperedError) throw e;
    return null; // armazenamento bloqueado
  }
}

/** SÓ para testes. O app nunca apaga o marcador: ele é monotônico (apagá-lo reabriria o rebaixamento, R3/R15). */
export function clearVaultV4Marker(): void {
  try {
    storage()?.removeItem(V4_MARKER);
  } catch {
    // nada a fazer
  }
}

/**
 * R3: cabeçalho v1/v2 num aparelho que já foi v4 (marcador local ou `vault-epoch` gravado) é rebaixamento: VaultTamperedError.
 * Chamar ANTES de contar tentativa de PIN.
 */
export async function assertNotDowngraded(db: Db, header: StoredVaultHeader): Promise<void> {
  if (header.version === 4) return;
  if (vaultV4MarkerEpoch() !== null || (await db.getKey('meta', VAULT_EPOCH_KEY)) !== undefined) throw new VaultTamperedError();
}

/** R15: cabeçalho v4 com epoch menor que a maior já vista neste aparelho é cabeçalho reposto. */
export function assertEpochNotBehind(header: VaultHeaderV4): void {
  const seen = vaultV4MarkerEpoch();
  if (seen !== null && header.epoch < seen) throw new VaultKeyMismatchError();
}

/**
 * Epoch de partida de um cofre v4 NOVO (Setup, entrada num condomínio, restauração em aparelho vazio): a maior epoch já vista
 * neste aparelho. `createSharedLockVault` sobe 1, então o cofre novo nasce em `(marcador ?? 0) + 1`, nunca atrás do marcador.
 */
export function newVaultBaseEpoch(): number {
  return vaultV4MarkerEpoch() ?? 0;
}
