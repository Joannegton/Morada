import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Db, Queryable } from './db.ts';
import { sha256 } from './util.ts';

/**
 * Diário de segurança fora do banco (docs/arquitetura-sync.md, 4.2): arquivo só de acréscimo,
 * uma linha JSON por registro, encadeado por hash.
 *
 *   {"seq":41,"phase":"intent","tx":"<uuid>","t":"token-revoked",...,"h":"<hex>"}
 *   {"seq":42,"phase":"commit","tx":"<uuid>","h":"<hex>"}
 *
 * h = SHA-256(h_anterior || linha_sem_h); a linha 1 usa 32 bytes zero.
 * Só a API escreve (instância única): a CLI pede por um listener administrativo local (src/admin-server.ts).
 * Tipos: `token-revoked` (ID-032) e `recovery-set`, `recovery-retired`, `key-id` (ID-034).
 * Hashes e keyId em hex; blob em base64.
 */
export type JournalEvent =
  | { t: 'token-revoked'; condo: string; hash: string; reason: string; on: string }
  | { t: 'recovery-set'; condo: string; hash: string; blob: string }
  | { t: 'recovery-retired'; condo: string; hash: string }
  | { t: 'key-id'; condo: string; keyId: string; rotationId?: string };

const ZERO_H = Buffer.alloc(32);
const LINE_RE = /^(\{.*),"h":"([0-9a-f]{64})"\}$/;

function seal(prevH: Buffer, obj: Record<string, unknown>): { line: string; h: Buffer } {
  const base = JSON.stringify(obj); // a ordem das chaves é a de inserção: canônica
  const h = sha256(Buffer.concat([prevH, Buffer.from(base, 'utf8')]));
  return { line: `${base.slice(0, -1)},"h":"${h.toString('hex')}"}\n`, h };
}

/** Uma linha do diário, sem o `h`. Os demais campos dependem do tipo (ver `JournalEvent`). */
export interface JournalEntry {
  seq: number;
  phase: 'intent' | 'commit';
  tx: string;
  [field: string]: unknown;
}

export interface JournalCheck {
  ok: boolean;
  lines: number;
  lastSeq: number;
  lastH: Buffer;
  /** tx com `intent` e sem `commit` (a API caiu entre o COMMIT e a linha `commit`, ou o COMMIT falhou). */
  uncommitted: string[];
  /** Linhas válidas (o prefixo íntegro), já interpretadas: usado pela restauração. */
  entries: JournalEntry[];
  /** Bytes (UTF-8) do prefixo íntegro, com o `\n` de cada linha. */
  validBytes: number;
  /** 1-based; presente quando ok=false. */
  brokenLine?: number;
  error?: string;
}

/** Recalcula a cadeia linha a linha. Texto vazio é um diário válido e novo. */
export function verifyJournalText(text: string): JournalCheck {
  const res: JournalCheck = { ok: true, lines: 0, lastSeq: 0, lastH: ZERO_H, uncommitted: [], entries: [], validBytes: 0 };
  if (text === '') return res;
  const fail = (line: number, error: string): JournalCheck => ({ ...res, ok: false, brokenLine: line, error });
  if (!text.endsWith('\n')) return fail(text.split('\n').length, 'última linha incompleta');
  const open = new Set<string>();
  const lines = text.slice(0, -1).split('\n');
  let prevH = ZERO_H;
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i]!;
    const m = LINE_RE.exec(raw);
    if (!m) return fail(n, 'linha malformada');
    const h = Buffer.from(m[2]!, 'hex');
    if (!sha256(Buffer.concat([prevH, Buffer.from(`${m[1]}}`, 'utf8')])).equals(h)) return fail(n, 'hash não confere');
    let obj: { seq?: unknown; phase?: unknown; tx?: unknown };
    try {
      obj = JSON.parse(`${m[1]}}`) as typeof obj;
    } catch {
      return fail(n, 'JSON inválido');
    }
    if (obj.seq !== res.lastSeq + 1) return fail(n, 'seq fora de ordem');
    if (typeof obj.tx !== 'string') return fail(n, 'tx ausente');
    if (obj.phase === 'intent') open.add(obj.tx);
    else if (obj.phase === 'commit') {
      if (!open.delete(obj.tx)) return fail(n, 'commit sem intent');
    } else return fail(n, 'fase desconhecida');
    prevH = h;
    res.entries.push(obj as JournalEntry);
    res.validBytes += Buffer.byteLength(raw, 'utf8') + 1;
    res.lastSeq = obj.seq;
    res.lines = n;
    res.lastH = h;
  }
  res.uncommitted = [...open];
  return res;
}

export async function verifyJournalFile(path: string): Promise<JournalCheck> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return verifyJournalText('');
    throw err;
  }
  return verifyJournalText(text);
}

/** Marca gravada ao lado do diário pelo `restore.sh` antes do `pg_restore`: a API não sobe enquanto ela existir. */
export function restorePendingPath(journalPath: string): string {
  return join(dirname(journalPath), 'restore-pending');
}

export class JournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JournalError';
  }
}

export interface JournalOptions {
  /** Chamado (uma vez) quando uma escrita falha e o diário passa a recusar gravações. A API loga e encerra. */
  onPoison?: () => void;
  /** Recebe só mensagens com números (bytes cortados, tx sem commit); nunca conteúdo do diário. */
  log?: (line: string) => void;
  /** Teste: lança para simular a queda do processo entre o COMMIT e a linha `commit`. */
  beforeCommitLine?: () => void;
  /** Teste: substitui a escrita no arquivo (para simular disco com falha). */
  write?: (fh: FileHandle, data: string) => Promise<unknown>;
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const d = await open(dir, 'r');
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } catch (err) {
    // O Windows não abre diretório para fsync; em Linux a falha é real.
    if (process.platform !== 'win32') throw err;
  }
}

export class Journal {
  private fh: FileHandle;
  private opts: JournalOptions;
  private seq: number;
  private prevH: Buffer;
  private chain: Promise<unknown> = Promise.resolve();
  private poisoned = false;

  private constructor(fh: FileHandle, seq: number, prevH: Buffer, opts: JournalOptions) {
    this.fh = fh;
    this.opts = opts;
    this.seq = seq;
    this.prevH = prevH;
  }

  /**
   * Abre (ou cria) o diário e confere a cadeia. Cadeia quebrada: lança, e a API não sobe
   * (alguém mexeu no arquivo; o operador precisa olhar antes). Uma última linha incompleta
   * (queda no meio da escrita) é cortada, com fsync: o `intent` dela nunca chegou ao fsync, então o COMMIT
   * correspondente não aconteceu. Se o trecho cortado for uma linha selada válida (só faltava o \n), recusa subir.
   */
  static async open(path: string, opts: JournalOptions = {}): Promise<Journal> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    let text = '';
    let existed = true;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      existed = false;
    }
    if (text !== '' && !text.endsWith('\n')) {
      const keep = text.lastIndexOf('\n') + 1;
      const head = text.slice(0, keep);
      const tail = text.slice(keep);
      const headCheck = verifyJournalText(head);
      if (headCheck.ok) {
        const m = LINE_RE.exec(tail);
        if (m && sha256(Buffer.concat([headCheck.lastH, Buffer.from(`${m[1]}}`, 'utf8')])).equals(Buffer.from(m[2]!, 'hex'))) {
          throw new JournalError('diário: a última linha está selada e válida, só sem o fim de linha; confira antes de subir');
        }
      }
      const fh = await open(path, 'r+');
      try {
        await fh.truncate(Buffer.byteLength(head, 'utf8'));
        await fh.sync();
      } finally {
        await fh.close();
      }
      opts.log?.(`diário: ${Buffer.byteLength(tail, 'utf8')} bytes de linha incompleta cortados`);
      text = head;
    }
    const check = verifyJournalText(text);
    if (!check.ok) throw new JournalError(`diário corrompido na linha ${check.brokenLine}: ${check.error}`);
    const fh = await open(path, 'a', 0o600);
    if (!existed) {
      await fh.sync();
      await fsyncDir(dirname(path));
    }
    if (check.uncommitted.length > 0) opts.log?.(`diário: ${check.uncommitted.length} tx sem commit`);
    return new Journal(fh, check.lastSeq, check.lastH, opts);
  }

  /** Falso depois de uma falha de escrita: a API responde 503 no /healthz e encerra. */
  get healthy(): boolean {
    return !this.poisoned;
  }

  /** Último `seq` gravado (o `jseq` das respostas). */
  get lastSeq(): number {
    return this.seq;
  }

  /** Passo 1: linhas `intent` de todos os eventos do `tx`, com fsync. Chamar antes do COMMIT. */
  intent(tx: string, events: readonly JournalEvent[]): Promise<void> {
    return this.append((next) => events.map((e) => next({ phase: 'intent', tx, ...e })));
  }

  /** Passo 3: linha `commit` do `tx`, com fsync. Chamar depois do COMMIT. */
  commit(tx: string): Promise<void> {
    try {
      this.opts.beforeCommitLine?.();
    } catch {
      // Depois do COMMIT, sem a linha `commit` o estado é incerto: envenena o diário (a API encerra), nunca só um 500.
      return Promise.reject(this.poison());
    }
    return this.append((next) => [next({ phase: 'commit', tx })]);
  }

  async close(): Promise<void> {
    await this.chain.catch(() => {});
    await this.fh.close();
  }

  private append(build: (next: (fields: Record<string, unknown>) => string) => string[]): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.poisoned) throw new JournalError('diário indisponível');
      let seq = this.seq;
      let prevH = this.prevH;
      const lines = build((fields) => {
        seq += 1;
        const sealed = seal(prevH, { seq, ...fields });
        prevH = sealed.h;
        return sealed.line;
      });
      try {
        await (this.opts.write ?? ((fh, d) => fh.write(d)))(this.fh, lines.join(''));
        await this.fh.sync();
      } catch {
        throw this.poison();
      }
      this.seq = seq;
      this.prevH = prevH;
    };
    // Serializa: seq e h dependem da ordem, e as linhas de um tx ficam juntas.
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  private poison(): JournalError {
    // Estado em disco incerto: não aceita mais gravações até reiniciar (releitura da cadeia).
    if (!this.poisoned) {
      this.poisoned = true;
      this.opts.onPoison?.();
    }
    return new JournalError('falha ao gravar o diário');
  }
}

/**
 * Roda `fn` numa transação gravando o diário na ordem do 4.2:
 * `intent` (fsync) dentro da transação, antes do COMMIT; `commit` (fsync) depois.
 * Sem eventos, não toca no diário.
 */
export async function journaled<T>(
  journal: Journal,
  db: Db,
  fn: (tx: Queryable, emit: (event: JournalEvent) => void) => Promise<T>,
): Promise<T> {
  const txId = randomUUID();
  const events: JournalEvent[] = [];
  const result = await db.transaction(async (tx) => {
    const r = await fn(tx, (e) => events.push(e));
    if (events.length > 0) {
      await journal.intent(txId, events);
      // Mesma transação do `intent`: o banco nunca fica com um `seq` maior que o do diário (vale na restauração).
      await tx.query('UPDATE journal_state SET seq = GREATEST(seq, $1::bigint)', [journal.lastSeq]);
    }
    return r;
  });
  if (events.length > 0) await journal.commit(txId);
  return result;
}
