import { parseArgs } from 'node:util';
import { normalizeBlock, normalizeUnit } from '../../../shared/domain/packages.ts';
import { parseUsername } from '../../../shared/domain/staff.ts';
import { UserError } from '../../../shared/errors.ts';
import type { Db } from '../db.ts';
import { createSupport, SupportError, TEMP_PASSWORD_HOURS, type AuditSince, type FormerSindico, type Support } from '../db-support.ts';
import { ACCESS_LOG_LIMIT, createSupportData, type AptoOptions, type Gate, type SupportData, type TitularSelector } from '../db-titular.ts';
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
  /** Cifra com age (`age -a -r <chave>`) em memória, sem arquivo. Ausente = `--para` indisponível neste ambiente. */
  encrypt?: (recipient: string, plain: string) => Promise<string>;
  /** Sonda o binário age (`age --version`). Ausente = não sondar (testes). Conferido ANTES de ler o banco. */
  ageAvailable?: () => Promise<boolean>;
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
  /** Opções sem valor (verdadeiro quando presentes). */
  flags?: readonly string[];
  run(v: Record<string, string | undefined>, s: Support, d: CliDeps, por: string, x: SupportData): Promise<number | void>;
}

export const USAGE = `Uso: support <comando> --por "<operador>"
  condo criar --nome <nome>
  condo listar
  sindico criar --condo <id> --usuario <usuario> --nome <nome>
  sindico substituir --condo <id> --usuario <usuario> [--nome <nome>] [--antigo desativar|rebaixar]   (--nome só é opcional se a pessoa já existe; "trocar" é sinônimo)
  sessoes derrubar --usuario <usuario> | --condo <id>
  condo suspender --condo <id>
  condo reativar --condo <id>
  condo exportar --condo <id> [--para <chave pública age1...>]   (sem --para, só no stdout, em claro)
  condo apagar --condo <id> [--sem-exportacao] [--confirmar <código>]   (suspenso há 30 dias; confirmação dupla)
  titular consultar --condo <id> --pedido <ref> (--usuario <usuario> | --apto <apto> [--bloco <bloco>])   (só contagens)
  titular exportar --condo <id> --pedido <ref> (--usuario <usuario> | --apto <apto> [--bloco <bloco>]) [--para <chave age>]
  titular anonimizar --condo <id> --pedido <ref> --apto <apto> [--bloco <bloco>] [--sem-apto] [--incluir-pendentes] [--contatos] [--confirmar <código>]
  titular excluir --condo <id> --pedido <ref> --apto <apto> [--bloco <bloco>] [--incluir-pendentes] [--contatos] [--confirmar <código>]
  excluir-registro --condo <id> --pedido <ref> --encomenda <id> [--confirmar <código>]
  access-log --condo <id> [--desde <AAAA-MM-DD>]
  senha redefinir --usuario <usuario>
  usuario desbloquear --usuario <usuario>
  auditoria --condo <id|instalacao> [--desde <numero|AAAA-MM-DD>]   (--desde é opcional)
  auditoria verificar --condo <id|instalacao|todas>
  expurgar
  ajuda
--usuario: 3 a 24 caracteres (letras minúsculas, números, ponto, hífen ou _), começando por letra.
--por: quem está operando (declarado, não verificado). Todo comando exige --por e fica na auditoria.
Destrutivos: a 1ª chamada mostra o efeito e dá um código (vale 15 min, uso único); a 2ª repete o comando com --confirmar <código>.`;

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
  if (/^\d{4}/.test(t)) return { kind: 'data', value: parseDay(t, '--desde')! };
  throw new CliError('--desde deve ser um número de linha ou uma data AAAA-MM-DD.');
}

const iso = (d: Date): string => `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;

const AGE_MISSING = 'O binário age não foi encontrado neste ambiente: nada foi lido. Use o contêiner "support" (imagem com age) ou rode sem --para.';
const AGE_RE = /^age1[a-z0-9]{58}$/;
const OPT_AGE = (v: string | undefined): string | undefined => {
  if (v === undefined) return undefined;
  const t = v.trim();
  if (!AGE_RE.test(t)) throw new CliError('--para deve ser uma chave pública age (age1...).', 2);
  return t;
};

/** Conferido antes de tocar no banco: não se lê dado para depois não poder entregá-lo. */
async function agePlan(d: CliDeps, v: Record<string, string | undefined>): Promise<string | undefined> {
  const para = OPT_AGE(v.para);
  if (para && (!d.encrypt || (d.ageAvailable && !(await d.ageAvailable())))) throw new CliError(AGE_MISSING, 2);
  return para;
}

/** Única saída de dados exportados: stdout, em claro ou cifrada com age. Nunca arquivo, nunca a saída de erro. */
async function emit(d: CliDeps, data: unknown, para: string | undefined): Promise<void> {
  const json = JSON.stringify(data);
  if (!para) {
    d.err('Sem --para: a saída está em claro no terminal. Não redirecione para arquivo na VPS.');
    d.out(json);
    return;
  }
  let enc: string;
  try {
    enc = await d.encrypt!(para, json);
  } catch (e) {
    throw new CliError(e instanceof Error && e.message === 'age_indisponivel' ? AGE_MISSING : 'O age falhou ao cifrar; nada foi entregue.');
  }
  d.out(enc);
}

/** Mesma normalização do app ("0302" vira "302", bloco em maiúsculas): sem ela o apto não casa com as encomendas gravadas. */
function apto(v: Record<string, string | undefined>): { block: string; unit: string } {
  const unit = normalizeUnit(text(v.apto!, 'Apto', 20));
  const block = v.bloco === undefined ? '' : normalizeBlock(text(v.bloco, 'Bloco', 20));
  if (unit === '' || (v.bloco !== undefined && block === '')) throw new CliError('Apto ou bloco inválido (use letras e números).', 2);
  return { block, unit };
}
const aptoOpts = (v: Record<string, string | undefined>): AptoOptions => {
  if (v['sem-apto'] === 'sim' && v['incluir-pendentes'] === 'sim') throw new CliError('--sem-apto não combina com --incluir-pendentes.', 2);
  return {
  pendentes: v['incluir-pendentes'] === 'sim',
  contatos: v.contatos === 'sim',
  semApto: v['sem-apto'] === 'sim',
  };
};

/** Referência da instrução registrada do síndico (controlador): vai na auditoria; sem dado pessoal. */
function pedido(v: Record<string, string | undefined>): string {
  const t = (v.pedido ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/#-]{2,79}$/.test(t)) throw new CliError('Informe --pedido "<referência>" (3 a 80 caracteres: letras, números e . _ / # -, sem espaço), da instrução registrada do síndico.', 2);
  return t;
}

/** Data AAAA-MM-DD válida, ou nulo se ausente. */
function parseDay(v: string | undefined, label: string): string | null {
  if (v === undefined) return null;
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`))) return `${t}T00:00:00Z`;
  throw new CliError(`${label} deve ser uma data AAAA-MM-DD.`);
}

function showGate(d: CliDeps, g: Gate, feito: string): void {
  for (const [k, val] of Object.entries(g.resumo)) d.out(`  ${k}: ${String(val)}`);
  if (g.done) {
    d.out(feito);
    return;
  }
  d.out('Nada foi alterado ainda. Para executar, rode o mesmo comando com:');
  d.out(`  --confirmar ${g.code}`);
  d.out('O código vale 15 minutos, é de uso único e só serve para este operador e este alvo.');
}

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
  'sindico substituir': substituir(),
  'sindico trocar': substituir(),
  'sessoes derrubar': {
    options: ['usuario', 'condo'],
    required: [],
    async run(v, s, d, por) {
      if ((v.usuario === undefined) === (v.condo === undefined)) throw new CliError('Informe --usuario ou --condo (só um).', 2);
      const n = await s.dropSessions(por, v.usuario !== undefined ? { usuario: username(v.usuario) } : { condo: condoId(v.condo!) });
      d.out(`${n} sessão(ões) derrubada(s).`);
    },
  },
  'condo suspender': {
    options: ['condo'],
    required: ['condo'],
    async run(v, s, d, por) {
      await s.setCondoStatus(por, condoId(v.condo!), 'suspenso');
      d.out('Condomínio suspenso: login e sessões recebem 403.');
    },
  },
  'condo reativar': {
    options: ['condo'],
    required: ['condo'],
    async run(v, s, d, por) {
      await s.setCondoStatus(por, condoId(v.condo!), 'ativo');
      d.out('Condomínio reativado.');
    },
  },
  'condo exportar': {
    options: ['condo', 'para'],
    required: ['condo'],
    async run(v, s, d, por, x) {
      const para = await agePlan(d, v);
      const id = condoId(v.condo!);
      await emit(d, await x.exportCondo(por, id), para);
      await x.recordDelivery(por, id, 'condo-exportar', Boolean(para));
    },
  },
  'condo apagar': {
    options: ['condo', 'confirmar'],
    flags: ['sem-exportacao'],
    required: ['condo'],
    async run(v, _s, d, por, x) {
      const g = await x.deleteCondo(por, condoId(v.condo!), v['sem-exportacao'] === 'sim', v.confirmar);
      showGate(d, g, 'Condomínio apagado (o registro fica na auditoria da instalação).');
    },
  },
  'titular consultar': titular('titular-consultar'),
  'titular exportar': titular('titular-exportar'),
  'titular anonimizar': {
    options: ['condo', 'apto', 'bloco', 'pedido', 'confirmar'],
    flags: ['incluir-pendentes', 'contatos', 'sem-apto'],
    required: ['condo', 'apto', 'pedido'],
    async run(v, _s, d, por, x) {
      const a = apto(v);
      showGate(d, await x.anonymizeApto(por, condoId(v.condo!), a.block, a.unit, aptoOpts(v), pedido(v), v.confirmar), 'Pseudonimizado: código ANON-<id>, datas só com o dia, sem nome, retirada, motivo, detalhes e assinatura. Sem --sem-apto o apto ainda identifica a unidade.');
    },
  },
  'titular excluir': {
    options: ['condo', 'apto', 'bloco', 'pedido', 'confirmar'],
    flags: ['incluir-pendentes', 'contatos'],
    required: ['condo', 'apto', 'pedido'],
    async run(v, _s, d, por, x) {
      const a = apto(v);
      showGate(d, await x.deleteApto(por, condoId(v.condo!), a.block, a.unit, aptoOpts(v), pedido(v), v.confirmar), 'Excluído (com eventos e assinaturas).');
    },
  },
  'excluir-registro': {
    options: ['condo', 'encomenda', 'pedido', 'confirmar'],
    required: ['condo', 'encomenda', 'pedido'],
    async run(v, _s, d, por, x) {
      const enc = v.encomenda!.trim().toLowerCase();
      if (!isUuid(enc)) throw new CliError('Encomenda inválida: use o id da encomenda.');
      showGate(d, await x.deleteRecord(por, condoId(v.condo!), enc, pedido(v), v.confirmar), 'Registro excluído (com eventos e assinatura).');
    },
  },
  'access-log': {
    options: ['condo', 'desde'],
    required: ['condo'],
    async run(v, _s, d, por, x) {
      let since: string | null;
      try {
        since = parseDay(v.desde, '--desde');
      } catch {
        throw new CliError('--desde deve ser uma data AAAA-MM-DD.', 2);
      }
      const r = await x.accessLog(por, condoId(v.condo!), since);
      for (const a of r.rows) d.out(`${iso(a.at)}  ${a.ok ? 'ok' : 'falha'}  ${a.user_id}  ${a.ip}`);
      if (r.truncated) d.err(`ATENÇÃO: mais de ${ACCESS_LOG_LIMIT} registros; só os ${ACCESS_LOG_LIMIT} primeiros. Use --desde.`);
      d.out(`${r.rows.length} registro(s). Gravação de acessos: ${r.enabled ? 'ligada' : 'desligada (ACCESS_LOG=off)'}.`);
    },
  },
  'auditoria verificar': {
    options: ['condo'],
    required: ['condo'],
    async run(v, s, d, por) {
      const raw = v.condo!.trim().toLowerCase();
      const checks = await s.verifyChains(por, raw === 'todas' ? 'todas' : raw === 'instalacao' ? 'instalacao' : { condo: condoId(raw) });
      let bad = 0;
      for (const c of checks) {
        const head = c.head ? `cabeça ${c.head.seq}/${c.head.head}` : 'cadeia vazia';
        if (c.badSeq === null) d.out(`${c.chain}  íntegra (desde a linha ${c.fromSeq}; ${head})`);
        else {
          bad++;
          d.err(`ATENÇÃO: ${c.chain}  inconsistente a partir da linha ${c.badSeq}`);
        }
      }
      d.out(`${checks.length} cadeia(s) verificada(s), ${bad} inconsistente(s).`);
      return bad > 0 ? 1 : 0;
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
        `Expurgo: ${r.loginFailures} erro(s) de login, ${r.sessions} sessão(ões), ${r.invites} convite(s) encerrado(s), ${r.packages} encomenda(s) baixada(s) ` +
          `(${r.signatures} assinatura(s)), ${r.accessLog} registro(s) de acesso, ${r.auditLines} linha(s) antiga(s) da auditoria.`,
      );
      if (r.auditSkipped > 0) {
        d.err(`ATENÇÃO: ${r.auditSkipped} cadeia(s) de auditoria inconsistente(s) não foram expurgadas. Rode "auditoria".`);
        return 1;
      }
    },
  },
};

function substituir(): Command {
  return {
    options: ['condo', 'usuario', 'nome', 'antigo'],
    required: ['condo', 'usuario'],
    async run(v, s, d, por) {
      const condo = condoId(v.condo!);
      const user = username(v.usuario!);
      const name = v.nome === undefined ? null : text(v.nome, 'Nome', 60);
      const raw = v.antigo ?? 'desativar';
      if (raw !== 'desativar' && raw !== 'rebaixar') throw new CliError('--antigo deve ser "desativar" ou "rebaixar".', 2);
      const antigo: FormerSindico = raw;
      const { temp, hash } = await withTemp(d, user);
      await s.replaceSindico(por, condo, user, name, hash, antigo);
      d.out(`Síndico substituído: o anterior foi ${antigo === 'rebaixar' ? 'rebaixado a subsíndico' : 'desativado'} e as sessões dele caíram.`);
      showTemp(d, user, temp);
    },
  };
}

function titular(comando: 'titular-consultar' | 'titular-exportar'): Command {
  return {
    options: ['condo', 'usuario', 'apto', 'bloco', 'pedido', ...(comando === 'titular-exportar' ? ['para'] : [])],
    required: ['condo', 'pedido'],
    async run(v, _s, d, por, x) {
      if ((v.usuario === undefined) === (v.apto === undefined)) throw new CliError('Informe --usuario ou --apto (só um).', 2);
      if (v.usuario !== undefined && v.bloco !== undefined) throw new CliError('--bloco só vale com --apto.', 2);
      const ped = pedido(v);
      const para = comando === 'titular-exportar' ? await agePlan(d, v) : undefined;
      const condo = condoId(v.condo!);
      const sel: TitularSelector = v.usuario !== undefined ? { kind: 'pessoa', condoId: condo, username: username(v.usuario) } : { kind: 'apto', condoId: condo, ...apto(v) };
      const data = await x.titular(por, sel, comando, ped);
      if (comando === 'titular-exportar') {
        await emit(d, data, para);
        return;
      }
      for (const [k, val] of Object.entries(data)) d.out(`  ${k}: ${Array.isArray(val) ? val.length : typeof val === 'number' ? val : 1}`);
      d.out('Só contagens. Para o conteúdo: "titular exportar".');
    },
  };
}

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
  let refusalCondo: string | undefined; // condomínio da recusa, se --condo for um id válido
  let consulted = false; // depois de falar com o banco, uma recusa também fica na auditoria
  const support = createSupport(d.db, d.ssh ? { ssh: d.ssh } : {});
  const data = createSupportData(d.db, d.ssh ? { ssh: d.ssh } : {});
  try {
    const two = `${first} ${argv[1] ?? ''}`;
    key = Object.hasOwn(COMMANDS, two) ? two : first;
    const cmd = Object.hasOwn(COMMANDS, key) ? COMMANDS[key] : undefined;
    if (!cmd) {
      d.err(USAGE);
      return 2;
    }
    const rest = argv.slice(key.includes(' ') ? 2 : 1);
    const names = [...cmd.options, 'por'];
    const values: Record<string, string | undefined> = {};
    try {
      const flags = cmd.flags ?? [];
      const spec = { ...Object.fromEntries(names.map((o) => [o, OPT_STR])), ...Object.fromEntries(flags.map((f) => [f, { type: 'boolean' } as const])) };
      const parsed = parseArgs({ args: [...rest], options: spec, allowPositionals: true, strict: true });
      if (parsed.positionals.length > 0) throw new Error('argumento solto (use --opção valor)');
      for (const n of names) {
        const v = parsed.values[n];
        if (typeof v === 'string') values[n] = v;
      }
      for (const f of flags) if (parsed.values[f] === true) values[f] = 'sim';
    } catch (e) {
      throw new CliError(`Opções inválidas para "${key}": ${e instanceof Error ? e.message.split('. ')[0] : 'erro'}. Rode "ajuda".`, 2);
    }
    if (values.por === undefined || !POR_RE.test(values.por) || values.por !== values.por.trimEnd()) {
      throw new CliError('Informe --por "<operador>" (letras, números, espaço, . _ @ -; até 60).', 2);
    }
    for (const r of cmd.required) if (values[r] === undefined) throw new CliError(`Falta --${r}.`, 2);
    por = values.por;
    const rc = values.condo?.trim().toLowerCase();
    if (rc && isUuid(rc)) refusalCondo = rc;
    consulted = true;
    return (await cmd.run(values, support, d, por, data)) ?? 0;
  } catch (e) {
    if (e instanceof CliError) {
      d.err(e.message);
      return e.code;
    }
    if (e instanceof SupportError) {
      d.err(e.message);
      // Recusa depois de consultar o banco: linha `recusado` na instalação, em transação própria, só com o comando.
      if (consulted) await support.recordRefusal(por, key.replace(' ', '-'), refusalCondo).catch(() => {});
      return 1;
    }
    const code = codeOf(e);
    d.err(NETWORK_CODES.has(code) ? 'Banco inacessível. Confira se o serviço db está no ar.' : `Falha inesperada (${code}).`);
    return 1;
  }
}
