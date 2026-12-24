import { parseArgs } from 'node:util';
import { parseUsername } from '../../../shared/domain/staff.ts';
import { UserError } from '../../../shared/errors.ts';
import type { Db } from '../db.ts';
import { createSupport, SupportError, TEMP_PASSWORD_HOURS, type AuditSince, type Support } from '../db-support.ts';
import type { PasswordService } from '../password.ts';
import { isUuid } from '../util.ts';
import { generateTempPassword } from './temp-password.ts';

/**
 * CLI de suporte (S6, S7). Todo comando, inclusive de leitura, exige `--por "<operador>"` e grava `audit_log`
 * (`actor_kind = 'suporte'`) pelo `db-support.ts`. Mensagens curtas em pt-BR; sem stack nem dado pessoal além do necessário.
 * A senha provisória vai só para a saída padrão, uma vez: nunca para a saída de erro, nem para log ou auditoria.
 */
export interface CliDeps {
  /** Conexão como portaria_maint. */
  db: Db;
  passwords: PasswordService;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Usuário do host (SUPPORT_OPERATOR): vai em `meta.ssh` de cada linha de auditoria. */
  ssh?: string;
}

/** Erro de uso ou de validação: `code` é o status de saída (2 = uso, 1 = recusa). */
class CliError extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

const POR_RE = /^[A-Za-z0-9._@-][A-Za-z0-9 ._@-]{0,59}$/;
const OPT_STR = { type: 'string' } as const;

interface Command {
  /** Opções além de --por. */
  options: readonly string[];
  required: readonly string[];
  run(v: Record<string, string | undefined>, s: Support, d: CliDeps, por: string): Promise<number | void>;
}

export const USAGE = `Uso: support <comando> --por "<operador>"
  condo criar --nome <nome>
  condo listar
  sindico criar --condo <id> --usuario <usuario> --nome <nome>
  sindico trocar --condo <id> --usuario <usuario> [--nome <nome>]   (--nome só é opcional se a pessoa já existe)
  senha redefinir --usuario <usuario>
  usuario desbloquear --usuario <usuario>
  auditoria --condo <id|instalacao> [--desde <numero|AAAA-MM-DD>]   (--desde é opcional)
  expurgar
  ajuda
--usuario: 3 a 24 caracteres (letras minúsculas, números, ponto, hífen ou _), começando por letra.
--por: quem está operando (declarado, não verificado). Todo comando exige --por e fica na auditoria.`;

function text(v: string, label: string, max: number): string {
  const t = v.trim().normalize('NFC');
  if (t.length === 0 || [...t].length > max || /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u.test(t)) throw new CliError(`${label} inválido (1 a ${max} caracteres, sem controle).`);
  return t;
}

function condoId(v: string): string {
  const id = v.trim().toLowerCase();
  if (!isUuid(id)) throw new CliError('Condomínio inválido: use o id de "condo listar".');
  return id;
}

function username(v: string): string {
  try {
    return parseUsername(v.trim());
  } catch (e) {
    throw new CliError(e instanceof UserError ? e.message : 'Usuário inválido.');
  }
}

async function withTemp(d: CliDeps, user: string): Promise<{ temp: string; hash: string }> {
  const temp = generateTempPassword(user);
  return { temp, hash: await d.passwords.hash(temp) };
}

/** Única saída da senha provisória (stdout, depois da gravação confirmada). */
function showTemp(d: CliDeps, user: string, temp: string): void {
  d.out(`Usuário: ${user}`);
  d.out(`Senha provisória (aparece só agora, vale ${TEMP_PASSWORD_HOURS} h): ${temp}`);
  d.out('Entregue em mãos ou por canal privado. A pessoa troca no primeiro acesso.');
}

function parseSince(v: string | undefined): AuditSince | null {
  if (v === undefined) return null;
  const t = v.trim();
  if (/^\d{1,15}$/.test(t)) return { kind: 'seq', value: Number(t) };
  if (/^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`))) return { kind: 'data', value: `${t}T00:00:00Z` };
  throw new CliError('--desde deve ser um número de linha ou uma data AAAA-MM-DD.');
}

const iso = (d: Date): string => `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;

const COMMANDS: Record<string, Command> = {
  'condo criar': {
    options: ['nome'],
    required: ['nome'],
    async run(v, s, d, por) {
      const id = await s.createCondo(por, text(v.nome!, 'Nome', 80));
      d.out(`Condomínio criado: ${id}`);
    },
  },
  'condo listar': {
    options: [],
    required: [],
    async run(_v, s, d, por) {
      const rows = await s.listCondos(por);
      for (const c of rows) d.out(`${c.id}  ${c.status}  ${c.has_sindico ? 'com síndico' : 'sem síndico'}  ${c.name}`);
      d.out(`${rows.length} condomínio(s).`);
    },
  },
  'sindico criar': {
    options: ['condo', 'usuario', 'nome'],
    required: ['condo', 'usuario', 'nome'],
    async run(v, s, d, por) {
      const condo = condoId(v.condo!);
      const user = username(v.usuario!);
      const name = text(v.nome!, 'Nome', 60);
      const { temp, hash } = await withTemp(d, user);
      await s.createSindico(por, condo, user, name, hash);
      d.out('Síndico criado.');
      showTemp(d, user, temp);
    },
  },
  'sindico trocar': {
    options: ['condo', 'usuario', 'nome'],
    required: ['condo', 'usuario'],
    async run(v, s, d, por) {
      const condo = condoId(v.condo!);
      const user = username(v.usuario!);
      const name = v.nome === undefined ? null : text(v.nome, 'Nome', 60);
      const { temp, hash } = await withTemp(d, user);
      await s.replaceSindico(por, condo, user, name, hash);
      d.out('Síndico trocado: o anterior foi desativado e as sessões dele caíram.');
      showTemp(d, user, temp);
    },
  },
  'senha redefinir': {
    options: ['usuario'],
    required: ['usuario'],
    async run(v, s, d, por) {
      const user = username(v.usuario!);
      const { temp, hash } = await withTemp(d, user);
      await s.resetPassword(por, user, hash);
      d.out('Senha redefinida; as sessões da pessoa caíram.');
      showTemp(d, user, temp);
    },
  },
  'usuario desbloquear': {
    options: ['usuario'],
    required: ['usuario'],
    async run(v, s, d, por) {
      const n = await s.unlock(por, username(v.usuario!));
      d.out(n > 0 ? 'Usuário desbloqueado.' : 'Usuário sem bloqueio nem erros registrados.');
    },
  },
  auditoria: {
    options: ['condo', 'desde'],
    required: ['condo'],
    async run(v, s, d, por) {
      const raw = v.condo!.trim().toLowerCase();
      const id = raw === 'instalacao' ? null : condoId(raw);
      const view = await s.readAudit(por, id, parseSince(v.desde));
      for (const r of view.rows) {
        const who = r.actor_kind === 'suporte' ? `suporte:${r.actor_support}` : r.actor_kind;
        const meta = Object.keys(r.meta).length > 0 ? `  ${JSON.stringify(r.meta)}` : '';
        d.out(`${r.seq}  ${iso(r.at)}  ${who}  ${r.action}${r.target_user_id ? `  alvo=${r.target_user_id}` : ''}${meta}`);
      }
      d.out(`${view.rows.length} linha(s).`);
      d.out(view.head ? `Cabeça da cadeia: linha ${view.head.seq}, ${view.head.head}` : 'Cadeia vazia.');
      if (view.badSeq === null) d.out(`Cadeia íntegra (verificada a partir da linha ${view.fromSeq}).`);
      else {
        d.err(`ATENÇÃO: cadeia inconsistente a partir da linha ${view.badSeq}.`);
        return 1;
      }
    },
  },
  expurgar: {
    options: [],
    required: [],
    async run(_v, s, d, por) {
      const r = await s.purge(por);
      d.out(
        `Expurgo: ${r.loginFailures} erro(s) de login, ${r.sessions} sessão(ões), ${r.packages} encomenda(s) baixada(s) ` +
          `(${r.signatures} assinatura(s)), ${r.accessLog} registro(s) de acesso, ${r.auditLines} linha(s) antiga(s) da auditoria.`,
      );
      if (r.auditSkipped > 0) {
        d.err(`ATENÇÃO: ${r.auditSkipped} cadeia(s) de auditoria inconsistente(s) não foram expurgadas. Rode "auditoria".`);
        return 1;
      }
    },
  },
};

/** Só o código do erro (SQLSTATE ou errno): a mensagem de um erro de banco pode carregar dados (S9). */
function codeOf(err: unknown): string {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(c) ? c : 'sem_codigo';
}

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNRESET']);

/** Roda a CLI e devolve o status de saída (0 = ok). Nunca lança. */
export async function runCli(argv: readonly string[], d: CliDeps): Promise<number> {
  const first = argv[0] ?? '';
  if (['ajuda', '--help', '-h', 'help'].includes(first)) {
    d.out(USAGE);
    return 0;
  }
  let key = '';
  let por = '';
  let consulted = false; // depois de falar com o banco, uma recusa também fica na auditoria
  const support = createSupport(d.db, d.ssh ? { ssh: d.ssh } : {});
  try {
    key = ['condo', 'sindico', 'senha', 'usuario'].includes(first) ? `${first} ${argv[1] ?? ''}` : first;
    const cmd = Object.hasOwn(COMMANDS, key) ? COMMANDS[key] : undefined;
    if (!cmd) {
      d.err(USAGE);
      return 2;
    }
    const rest = argv.slice(key.includes(' ') ? 2 : 1);
    const names = [...cmd.options, 'por'];
    const values: Record<string, string | undefined> = {};
    try {
      const parsed = parseArgs({ args: [...rest], options: Object.fromEntries(names.map((o) => [o, OPT_STR])), allowPositionals: true, strict: true });
      if (parsed.positionals.length > 0) throw new Error('argumento solto (use --opção valor)');
      for (const n of names) {
        const v = parsed.values[n];
        if (typeof v === 'string') values[n] = v;
      }
    } catch (e) {
      throw new CliError(`Opções inválidas para "${key}": ${e instanceof Error ? e.message.split('. ')[0] : 'erro'}. Rode "ajuda".`, 2);
    }
    if (values.por === undefined || !POR_RE.test(values.por) || values.por !== values.por.trimEnd()) {
      throw new CliError('Informe --por "<operador>" (letras, números, espaço, . _ @ -; até 60).', 2);
    }
    for (const r of cmd.required) if (values[r] === undefined) throw new CliError(`Falta --${r}.`, 2);
    por = values.por;
    consulted = true;
    return (await cmd.run(values, support, d, por)) ?? 0;
  } catch (e) {
    if (e instanceof CliError) {
      d.err(e.message);
      return e.code;
    }
    if (e instanceof SupportError) {
      d.err(e.message);
      // Recusa depois de consultar o banco: linha `recusado` na instalação, em transação própria, só com o comando.
      if (consulted) await support.recordRefusal(por, key.replace(' ', '-')).catch(() => {});
      return 1;
    }
    const code = codeOf(e);
    d.err(NETWORK_CODES.has(code) ? 'Banco inacessível. Confira se o serviço db está no ar.' : `Falha inesperada (${code}).`);
    return 1;
  }
}
