/**
 * Índice de entrada por usuário (ID-058u). Acha a fechadura de quem digitou um usuário SEM gravar o usuário em claro.
 *
 * `meta['login-index']` = `{ v: 1, key, entries: [{ tag, lock }] }`. `key` é uma chave HMAC-SHA-256 NÃO extraível, gerada neste
 * aparelho; `tag` = HMAC(key, "pe:login:v1:" + usuário normalizado). O usuário nunca é gravado (nem aqui nem em log). A fechadura 0
 * fica fora (o usuário reservado `portaria` leva a ela sem índice).
 *
 * Regras:
 * - LOCAL: fora de backup, sincronização e cópia (`exportBackup` só lê `vault` e `settings`; nada aqui entra em `RESTORE_STORES`
 *   além do `meta`, que a restauração limpa e recria por `restoreIntoLocked`). R8/rekey/listUnreadable não percorrem esta chave.
 * - REGRA para as próximas operações: toda operação que criar, remover ou renomear fechadura DEVE gravar o índice na MESMA transação
 *   (`buildLoginIndex` antes, `writeLoginIndex(tx, ...)` dentro). Fazem isso a restauração (`restoreIntoLocked`), a promoção do síndico e as operações de
 *   `staff-locks.ts` (criar/remover senha, remover pessoa, aposentar a 0). Fora isso o índice é refeito depois do desbloqueio, só se mudou
 *   (`rebuildLoginIndex`). `clearAllStores` o apaga; ele reaparece no primeiro uso.
 * - Mudar a normalização do usuário ou o formato do tag exige `pe:login:v2`.
 * - Limite documentado: quem extrai a chave não extraível do aparelho (perícia) testa nomes e só descobre quem é da equipe.
 * - Adulterar o índice (apontar outro número, apagar) NÃO dá acesso: o número só escolhe qual fechadura tentar, e a senha continua
 *   sendo conferida pela fechadura. Em índice ausente/ilegível/inconsistente vale o modo degradado (abaixo), sempre contando falha.
 */
import { UserError, VaultChangedError } from '../errors';
import { openVaultLock, type VaultHeaderV4 } from '../crypto/locks';
import { WrongPinError, type Bytes, type VaultKeys } from '../crypto/vault';
import { toHex } from '../crypto/keys';
import { PORTARIA_USERNAME, parseLoginUsername } from '../domain/unlock';
import { parseUsername, type StaffRecord } from '../domain/staff';
import { atomicWrite, type WriteTx } from './atomic';
import { browserCoordinator, type TabCoordinator } from './coordination';
import type { Db, LoginIndex, StoredRecord } from './database';
import { attemptPin, attemptRound, type PinAttempt } from './pin';
import { decryptStaffLenient } from './rekey';
import { readStoredHeader, sameStoredHeader } from './vault-header';

/** O que o índice precisa da sessão (estrutural: não importa session.ts, que arrasta o transporte de sync). */
export interface StaffSource {
  listStaff(): Promise<StaffRecord[]>;
}

export const LOGIN_INDEX_KEY = 'login-index';
/** Número que nunca existe: leva ao caminho falso de `findLock` (PBKDF2 + WrongPinError). */
export const NO_LOCK = -1;

const TAG_PREFIX = 'pe:login:v1:';
const TAG_BYTES = 32;
const encoder = new TextEncoder();

/** Pessoa que entra pelo índice: usuário já normalizado e número da fechadura (1 a 99). */
export interface IndexPerson {
  username: string;
  lock: number;
}

async function tagOf(key: CryptoKey, username: string): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(TAG_PREFIX + username)));
}

/** Formato estrito do que vem do banco (pode ter sido mexido): chave HMAC não extraível só de assinar, tags de 32 bytes. */
function isLoginIndex(v: unknown): v is LoginIndex {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  if (Object.keys(r).some((k) => k !== 'v' && k !== 'key' && k !== 'entries')) return false;
  if (r.v !== 1) return false;
  const key = r.key as Partial<CryptoKey> | null;
  if (typeof key !== 'object' || key === null || !(key instanceof CryptoKey)) return false;
  if (key.type !== 'secret' || key.extractable !== false) return false;
  if ((key.algorithm as { name?: unknown } | undefined)?.name !== 'HMAC') return false;
  if (!Array.isArray(key.usages) || key.usages.length !== 1 || key.usages[0] !== 'sign') return false;
  if (!Array.isArray(r.entries) || r.entries.length > 99) return false;
  return r.entries.every((e: unknown) => {
    if (typeof e !== 'object' || e === null) return false;
    const { tag, lock } = e as { tag?: unknown; lock?: unknown };
    return tag instanceof Uint8Array && tag.length === TAG_BYTES && typeof lock === 'number' && Number.isInteger(lock) && lock >= 1 && lock <= 99;
  });
}

/** Índice gravado, ou null se ausente ou ilegível (quem chama cai no modo degradado). */
export async function readLoginIndex(db: Db): Promise<LoginIndex | null> {
  let raw: unknown;
  try {
    raw = await db.get('meta', LOGIN_INDEX_KEY);
  } catch {
    return null;
  }
  return isLoginIndex(raw) ? raw : null;
}

/**
 * Monta o índice (assíncrono: HMAC) para gravar com `writeLoginIndex` dentro da transação de quem chama. Todo usuário passa por
 * `parseUsername`, então o reservado (portaria, admin, sindico, subsindico) é recusado aqui. `key`: reaproveita a chave do índice
 * atual (`readLoginIndex`); sem ela nasce uma nova, não extraível. Usuário repetido ou fechadura repetida: UserError.
 */
export async function buildLoginIndex(people: readonly IndexPerson[], key?: CryptoKey): Promise<LoginIndex> {
  const hmac = key ?? (await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  const entries: LoginIndex['entries'] = [];
  const seenUser = new Set<string>();
  const seenLock = new Set<number>();
  for (const p of people) {
    const username = parseUsername(p.username);
    if (username !== p.username) throw new UserError('Usuário fora da forma normalizada.');
    if (!Number.isInteger(p.lock) || p.lock < 1 || p.lock > 99) throw new UserError('Fechadura inválida para o índice.');
    if (seenUser.has(username) || seenLock.has(p.lock)) throw new UserError('Usuário ou fechadura repetidos.');
    seenUser.add(username);
    seenLock.add(p.lock);
    entries.push({ tag: await tagOf(hmac, username), lock: p.lock });
  }
  entries.sort((a, b) => a.lock - b.lock);
  return { v: 1, key: hmac, entries };
}

/** Grava o índice na transação de quem chama (precisa do store `meta`). Substitui o anterior inteiro. */
export function writeLoginIndex(tx: WriteTx, add: (op: Promise<unknown>) => void, index: LoginIndex): void {
  add(tx.objectStore('meta').put(index, LOGIN_INDEX_KEY));
}

/** Pessoas da equipe que entram pelo índice: ativas, com usuário e com fechadura pessoal no cabeçalho. */
export function indexPeople(staff: readonly StaffRecord[], header: Pick<VaultHeaderV4, 'locks'>): IndexPerson[] {
  const locks = new Set(header.locks.map((l) => l.number));
  const out: IndexPerson[] = [];
  for (const s of staff) {
    if (s.active && s.username !== undefined && s.number >= 1 && locks.has(s.number)) out.push({ username: s.username, lock: s.number });
  }
  return out;
}

/** Número da fechadura do usuário (já normalizado), ou -1 (nunca undefined nem 0). Índice ausente ou sem o usuário = -1. */
export async function lookupLock(db: Db, username: string): Promise<number> {
  const index = await readLoginIndex(db);
  if (!index) return NO_LOCK;
  try {
    return (await findEntry(index, username))?.lock ?? NO_LOCK;
  } catch {
    return NO_LOCK; // chave que não assina: índice ilegível
  }
}

/**
 * Número da fechadura para quem precisa de um número (restaurar com administração): `portaria` → 0; usuário do índice → o número;
 * qualquer outro caso (inclusive índice ausente ou ilegível) → -1, que o PIN trata como errado e conta. Nunca devolve 0 para um nome desconhecido.
 */
export async function lockForUser(db: Db, rawUsername: string): Promise<number> {
  const user = parseLoginUsername(rawUsername);
  if (user === null) return NO_LOCK;
  if (user === PORTARIA_USERNAME) return 0;
  return lookupLock(db, user);
}

async function findEntry(index: LoginIndex, username: string): Promise<{ lock: number } | undefined> {
  const tag = toHex(await tagOf(index.key, username));
  return index.entries.find((e) => toHex(e.tag) === tag);
}

/**
 * Desbloqueio por usuário e senha (cofre v4). Sempre uma tentativa contada no bloqueio global, e sempre um PBKDF2 por fechadura
 * testada, exista o usuário ou não (mesmo custo, mesma mensagem).
 * - `portaria` → fechadura 0 (se existir); NENHUM outro nome chega à 0 (nome desconhecido → número -1 → caminho falso).
 * - Índice legível: o usuário aponta a fechadura (1 PBKDF2); desconhecido, ou apontando fechadura que não existe → -1.
 * - Modo degradado (índice ausente ou ilegível, inclusive chave que não assina): tenta as fechaduras pessoais, comuns antes de
 *   administração, nunca a 0, numa rodada (`attemptRound`): as N falhas são reservadas de uma vez, antes de todo PBKDF2. Só aceita
 *   se o usuário digitado for o do registro da equipe daquela fechadura (senão conta como errada). Sucesso zera o bloqueio.
 * v1/v2: só senha (`attemptPin`), sem usuário.
 */
export async function attemptLogin(
  db: Db,
  rawUsername: string,
  password: string,
  now: () => number = Date.now,
  coord: TabCoordinator = browserCoordinator(),
): Promise<PinAttempt> {
  const header = await readStoredHeader(db);
  if (!header || header.version !== 4) return attemptPin(db, password, now, coord);
  const numbers = header.locks.map((l) => l.number);
  const user = parseLoginUsername(rawUsername);
  const only = (lock: number) => attemptPin(db, password, now, coord, { lock });

  if (user === null) return only(NO_LOCK);
  if (user === PORTARIA_USERNAME) return only(numbers.includes(0) ? 0 : NO_LOCK);

  const index = await readLoginIndex(db);
  if (index) {
    let entry: { lock: number } | undefined;
    let readable = true;
    try {
      entry = await findEntry(index, user);
    } catch {
      readable = false; // a chave não assina: índice ilegível, vale o modo degradado
    }
    if (readable) {
      // Desconhecido, ou apontando fechadura que não existe: mesmo caminho falso (o índice é refeito no próximo desbloqueio).
      if (!entry || entry.lock < 1 || !numbers.includes(entry.lock)) return only(NO_LOCK);
      return only(entry.lock);
    }
  }
  return degraded(db, header, user, password, now, coord);
}

async function degraded(
  db: Db,
  header: VaultHeaderV4,
  user: string,
  password: string,
  now: () => number,
  coord: TabCoordinator,
): Promise<PinAttempt> {
  const personal = header.locks.filter((l) => l.number >= 1);
  const candidates = [
    ...personal.filter((l) => !l.wrappedSigning).map((l) => l.number).sort((a, b) => a - b),
    ...personal.filter((l) => l.wrappedSigning).map((l) => l.number).sort((a, b) => a - b),
  ];
  // Sem fechadura pessoal para tentar: mesmo custo e mesma resposta de um usuário desconhecido.
  if (candidates.length === 0) return attemptPin(db, password, now, coord, { lock: NO_LOCK });
  // Uma rodada: as N falhas são reservadas de uma vez (uma só checagem de bloqueio) e as N derivações rodam seguidas.
  const r = await attemptRound(
    db,
    password,
    candidates,
    async (p, h, n, bind) => {
      if (h.version !== 4) throw new UserError('Dados não encontrados. Feche e abra o app.');
      const keys = await openVaultLock(h, n, p);
      if (!(await isUserOfLock(db, keys, n, user))) throw new WrongPinError(); // conta como errada: nada é devolvido
      return bind(keys);
    },
    now,
    coord,
  );
  return r.ok ? { ok: true, key: r.value } : r;
}

/** O usuário digitado é o do registro ativo da equipe com o número da fechadura aberta? (`keys.data` já abriu o cofre.) */
async function isUserOfLock(db: Db, keys: VaultKeys, lock: number, user: string): Promise<boolean> {
  const { records } = await decryptStaffLenient(keys.data, (await db.getAll('staff')) as StoredRecord[]);
  return records.some((s) => s.active && s.number === lock && s.username === user);
}

export const staffFingerprint = (rows: readonly StoredRecord[]) =>
  rows
    .map((r) => `${r.id}:${toHex(r.iv)}`)
    .sort()
    .join('|');

/**
 * Depois do desbloqueio: refaz o índice a partir da equipe decifrada, e só grava se mudou. A gravação confere, NA transação, que o
 * cabeçalho e a equipe (ids e IVs) são os mesmos de onde saiu o cálculo; se mudaram, desiste (o próximo desbloqueio refaz).
 * Só no cofre v4. Devolve true se gravou. Não lança por falha de concorrência.
 */
export async function rebuildLoginIndex(db: Db, session: StaffSource, coord: TabCoordinator = browserCoordinator()): Promise<boolean> {
  const header = await readStoredHeader(db);
  if (!header || header.version !== 4) return false;
  const before = staffFingerprint((await db.getAll('staff')) as StoredRecord[]);
  const people = indexPeople(await session.listStaff(), header);
  const current = await readLoginIndex(db);
  let next: LoginIndex;
  try {
    next = await buildLoginIndex(people, current?.key);
  } catch (e) {
    if (e instanceof UserError) return false; // equipe inconsistente (usuário repetido...): não indexa
    throw e;
  }
  if (people.length === 0 && !current) return false; // nada a indexar e nada gravado
  if (current && sameEntries(current, next)) return false;
  try {
    await coord.withWriteLock(() =>
      atomicWrite(db, ['meta', 'staff'], (tx, add) => writeLoginIndex(tx, add, next), {
        accept: (cur) => !!cur && sameStoredHeader(cur, header),
        reject: () => new VaultChangedError(),
        snapshot: {
          stores: ['staff'],
          accept: (data) => staffFingerprint(data.staff ?? []) === before,
          reject: () => new VaultChangedError(),
        },
      }),
    );
  } catch (e) {
    if (e instanceof VaultChangedError) return false;
    throw e;
  }
  return true;
}

function sameEntries(a: LoginIndex, b: LoginIndex): boolean {
  if (a.entries.length !== b.entries.length) return false;
  const key = (e: LoginIndex['entries'][number]) => `${e.lock}:${toHex(e.tag)}`;
  const mine = new Set(a.entries.map(key));
  return b.entries.every((e) => mine.has(key(e)));
}
