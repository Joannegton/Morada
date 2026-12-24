import { createHash, randomInt } from 'node:crypto';
import type { Db, Queryable } from './db.ts';
import { cleanSsh, lockChain, makeAudit, num, requireCondo, SupportError, type SupportOptions } from './db-support.ts';

/**
 * Pedidos de titulares (LGPD) e fim de contrato, pela CLI de suporte (ID-091; S6, S11, S20). Roda como `portaria_maint`
 * (BYPASSRLS): toda consulta filtra `condo_id` explicitamente. Toda operação, inclusive de leitura, grava `audit_log`
 * na MESMA transação. Nada grava em arquivo: os dados voltam para quem chamou, que os põe no stdout ou os cifra com age.
 * Comandos destrutivos: a primeira chamada só mostra o que seria feito e grava um código; a segunda traz `--confirmar`.
 */

export const CONFIRM_MINUTES = 15;
export const ACCESS_LOG_LIMIT = 5000;
/** Fim de contrato: dias de suspensão antes de poder apagar o condomínio. */
export const CONDO_DELETE_WAIT_DAYS = 30;

export type Summary = Record<string, number | string | boolean>;
export type Gate = { done: false; code: string; resumo: Summary } | { done: true; resumo: Summary };

export type TitularSelector = { kind: 'pessoa'; condoId: string; username: string } | { kind: 'apto'; condoId: string; block: string; unit: string };

export type AccessRow = {
  user_id: string;
  at: Date;
  ok: boolean;
  ip: string;
};

export interface AptoOptions {
  /** Anonimizar: também apaga bloco e apto (sem isso é pseudonimização: o apto fica). */
  semApto?: boolean;
  /** Também as encomendas ainda aguardando (por padrão só as baixadas). */
  pendentes: boolean;
  /** Também os telefones do apto. */
  contatos: boolean;
}

export interface SupportData {
  exportCondo(por: string, condoId: string): Promise<Record<string, unknown>>;
  /** `pedido`: referência da instrução registrada do síndico (controlador), gravada na auditoria. */
  titular(por: string, sel: TitularSelector, comando: 'titular-consultar' | 'titular-exportar', pedido: string): Promise<Record<string, unknown>>;
  accessLog(por: string, condoId: string, since: string | null): Promise<{ enabled: boolean; truncated: boolean; rows: AccessRow[] }>;
  /** Depois que a exportação saiu (stdout ou age): é o que libera `condo apagar`. */
  recordDelivery(por: string, condoId: string, comando: string, cifrado: boolean): Promise<void>;
  anonymizeApto(por: string, condoId: string, block: string, unit: string, opts: AptoOptions, pedido: string, confirmar?: string): Promise<Gate>;
  deleteApto(por: string, condoId: string, block: string, unit: string, opts: AptoOptions, pedido: string, confirmar?: string): Promise<Gate>;
  deleteRecord(por: string, condoId: string, packageId: string, pedido: string, confirmar?: string): Promise<Gate>;
  deleteCondo(por: string, condoId: string, semExportacao: boolean, confirmar?: string): Promise<Gate>;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = (): string => Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!).join('');
const hashCode = (c: string): string => createHash('sha256').update(c).digest('hex');

type Audit = ReturnType<typeof makeAudit>;

/** Confirmação dupla: sem código, grava o pedido; com código, confere (mesmo operador, mesmo alvo, 15 min, uso único) e executa. */
async function gate(
  tx: Queryable,
  audit: Audit,
  por: string,
  condoId: string,
  comando: string,
  alvo: string,
  pedido: string | null,
  confirmar: string | undefined,
  preview: () => Promise<Summary>,
  run: () => Promise<Summary>,
): Promise<Gate> {
  await lockChain(tx, condoId);
  if (confirmar === undefined) {
    const resumo = await preview();
    const code = newCode();
    await audit(tx, por, condoId, 'confirmacao-pedida', null, { comando, alvo, codigo: hashCode(code), efeito: hashCode(JSON.stringify(resumo)), minutos: CONFIRM_MINUTES, ...(pedido ? { pedido } : {}), ...resumo });
    return { done: false, code, resumo };
  }
  const h = hashCode(confirmar.trim().toUpperCase());
  const ok = await tx.query<{ efeito: string }>(
    `SELECT a.meta->>'efeito' AS efeito FROM audit_log a
      WHERE a.condo_id = $1::uuid AND a.actor_kind = 'suporte' AND a.actor_support = $2 AND a.action = 'confirmacao-pedida'
        AND a.meta->>'comando' = $3 AND a.meta->>'alvo' = $4 AND a.meta->>'codigo' = $5
        AND a.at > now() - interval '${CONFIRM_MINUTES} minutes'
        AND NOT EXISTS (SELECT 1 FROM audit_log u WHERE u.condo_id = a.condo_id AND u.action = 'confirmacao-usada' AND u.meta->>'codigo' = $5)`,
    [condoId, por, comando, alvo, h],
  );
  if (ok.rows.length === 0) throw new SupportError('Código de confirmação inválido, vencido ou já usado. Rode de novo sem --confirmar.');
  // O código amarra o EFEITO: se os números mudaram desde o pedido (dados novos, outra suspensão...), peça outro.
  if (ok.rows[0]!.efeito !== hashCode(JSON.stringify(await preview()))) throw new SupportError('O efeito mudou desde o pedido de confirmação. Rode de novo sem --confirmar.');
  await audit(tx, por, condoId, 'confirmacao-usada', null, { comando, alvo, codigo: h, ...(pedido ? { pedido } : {}) });
  return { done: true, resumo: await run() };
}

const aptoAlvo = (b: string, u: string, o: AptoOptions, pedido: string): string => `apto|${b}|${u}|p${o.pendentes ? 1 : 0}|c${o.contatos ? 1 : 0}|a${o.semApto ? 1 : 0}|${pedido}`;
const STATUS = (o: AptoOptions): string => (o.pendentes ? 'TRUE' : "p.status <> 'aguardando'");

export function createSupportData(db: Db, options: SupportOptions = {}): SupportData {
  const audit = makeAudit(cleanSsh(options.ssh));
  const rows = async <T extends Record<string, unknown>>(tx: Queryable, sql: string, params: readonly unknown[]): Promise<T[]> => (await tx.query<T>(sql, params)).rows;
  const cnt = async (tx: Queryable, sql: string, params: readonly unknown[]): Promise<number> =>
    num((await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM (${sql}) x`, params)).rows[0]?.n);

  const aptoCounts = async (tx: Queryable, condoId: string, b: string, u: string, o: AptoOptions): Promise<Summary> => {
    const where = `p.condo_id = $1 AND p.block = $2 AND p.unit = $3`;
    const alvo = await cnt(tx, `SELECT 1 FROM packages p WHERE ${where} AND ${STATUS(o)}`, [condoId, b, u]);
    const mantidas = await cnt(tx, `SELECT 1 FROM packages p WHERE ${where} AND NOT (${STATUS(o)})`, [condoId, b, u]);
    const assinaturas = await cnt(tx, `SELECT 1 FROM signatures s JOIN packages p ON p.condo_id = s.condo_id AND p.id = s.delivery_id WHERE ${where} AND ${STATUS(o)}`, [condoId, b, u]);
    const contatos = o.contatos ? await cnt(tx, 'SELECT 1 FROM contacts WHERE condo_id = $1 AND block = $2 AND unit = $3', [condoId, b, u]) : 0;
    return { encomendas: alvo, pendentes_mantidas: mantidas, assinaturas, contatos };
  };

  const aptoGate = (kind: 'anonimizar' | 'excluir') => async (por: string, condoId: string, b: string, u: string, o: AptoOptions, pedido: string, confirmar?: string): Promise<Gate> =>
    db.transaction(async (tx) => {
      await requireCondo(tx, condoId);
      const comando = `titular-${kind}`;
      const preview = async (): Promise<Summary> => {
        const c = await aptoCounts(tx, condoId, b, u, o);
        if (Number(c.encomendas) + Number(c.contatos) === 0) throw new SupportError('Nenhum registro desse apto para tratar.');
        return c;
      };
      const run = async (): Promise<Summary> => {
        const c = await preview();
        const ids = `SELECT p.id FROM packages p WHERE p.condo_id = $1 AND p.block = $2 AND p.unit = $3 AND ${STATUS(o)}`;
        const p = [condoId, b, u];
        if (kind === 'anonimizar') {
          // Pseudonimização: código genérico (ANON-<8 primeiros do id>, sem repetir), datas só com o dia, sem nome, retirada, motivo, detalhes e assinatura.
          // O apto fica (estatística), salvo com --sem-apto, que também apaga bloco e apto.
          await tx.query(`UPDATE package_events SET detail = NULL, at = date_trunc('day', at) WHERE condo_id = $1 AND package_id IN (${ids})`, p);
          await tx.query(`DELETE FROM signatures WHERE condo_id = $1 AND delivery_id IN (${ids})`, p);
          await tx.query(
            `UPDATE packages k SET code = 'ANON-' || substr(k.id::text, 1, 8), recipient_name = '', picked_up_by = NULL, closed_reason = NULL,
                    received_at = date_trunc('day', k.received_at), delivered_at = date_trunc('day', k.delivered_at), updated_at = date_trunc('day', now())${o.semApto ? ", block = '', unit = 'ANON'" : ''}
              WHERE k.condo_id = $1 AND k.id IN (${ids})`,
            p,
          );
        } else {
          await tx.query(`DELETE FROM packages WHERE condo_id = $1 AND id IN (${ids})`, p);
        }
        if (o.contatos) await tx.query('DELETE FROM contacts WHERE condo_id = $1 AND block = $2 AND unit = $3', p);
        await audit(tx, por, condoId, comando, null, { apto: `${b}/${u}`, pedido, sem_apto: Boolean(o.semApto), ...c });
        return c;
      };
      return gate(tx, audit, por, condoId, comando, aptoAlvo(b, u, o, pedido), pedido, confirmar, preview, run);
    });

  return {
    exportCondo: (por, condoId) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, condoId);
        await audit(tx, por, condoId, 'leitura', null, { comando: 'condo-exportar' });
        const c = [condoId];
        const [condo] = await rows(tx, 'SELECT id, name, status, retention_days, auto_lock_minutes, created_at FROM condos WHERE id = $1', c);
        return {
          formato: 'portaria-condominio-v1',
          exportado_em: new Date().toISOString(),
          condominio: condo,
          aptos: await rows(tx, 'SELECT block, unit FROM units WHERE condo_id = $1 ORDER BY block, unit', c),
          usuarios: await rows(tx, 'SELECT id, username, name, role, block, unit, active, created_at, deactivated_at FROM users WHERE condo_id = $1 ORDER BY created_at, id', c),
          contatos: await rows(tx, 'SELECT block, unit, entries, updated_at FROM contacts WHERE condo_id = $1 ORDER BY block, unit', c),
          encomendas: await rows(
            tx,
            `SELECT id, code, carrier, block, unit, recipient_name, status, received_at, received_by, delivered_at, delivered_by, picked_up_by, closed_reason, updated_at
               FROM packages WHERE condo_id = $1 ORDER BY received_at, id`,
            c,
          ),
          eventos: await rows(tx, 'SELECT id::text AS id, package_id, at, user_id, user_name, user_role, action, detail FROM package_events WHERE condo_id = $1 ORDER BY id', c),
          assinaturas: await rows(tx, "SELECT delivery_id, encode(png, 'base64') AS png_base64, created_at FROM signatures WHERE condo_id = $1 ORDER BY created_at", c),
          convites: await rows(tx, 'SELECT block, unit, created_at, expires_at, used_at, used_by, revoked_at FROM resident_invites WHERE condo_id = $1 ORDER BY created_at', c),
          acessos: await rows(tx, 'SELECT user_id, at, ok, ip FROM access_log WHERE condo_id = $1 ORDER BY at', c),
          auditoria: await rows(tx, 'SELECT seq::text AS seq, at, actor_kind, actor_support, action, target_user_id, meta FROM audit_log WHERE condo_id = $1 ORDER BY seq', c),
        };
      }),

    titular: (por, sel, comando, pedido) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, sel.condoId);
        const c = sel.condoId;
        if (sel.kind === 'pessoa') {
          const u = (
            await rows<{ id: string }>(tx, 'SELECT id, username, name, role, block, unit, active, created_at, deactivated_at FROM users WHERE condo_id = $1 AND username = $2', [c, sel.username])
          )[0];
          if (!u) throw new SupportError('Usuário não encontrado neste condomínio.');
          await audit(tx, por, c, 'leitura', u.id, { comando, pedido });
          const p = [c, u.id];
          // recipient_name fica de fora: é dado de outra pessoa (o destinatário), não do titular.
          return {
            usuario: u,
            eventos: await rows(tx, 'SELECT e.at, e.action, p.code FROM package_events e JOIN packages p ON p.condo_id = e.condo_id AND p.id = e.package_id WHERE e.condo_id = $1 AND e.user_id = $2 ORDER BY e.at', p),
            recebidas: await rows(tx, 'SELECT code, carrier, block, unit, status, received_at FROM packages WHERE condo_id = $1 AND received_by = $2 ORDER BY received_at', p),
            retiradas_registradas: await rows(tx, 'SELECT code, block, unit, delivered_at FROM packages WHERE condo_id = $1 AND delivered_by = $2 ORDER BY delivered_at', p),
            convites_usados: await rows(tx, 'SELECT block, unit, used_at FROM resident_invites WHERE condo_id = $1 AND used_by = $2', p),
            acessos: await rows(tx, 'SELECT at, ok, ip FROM access_log WHERE condo_id = $1 AND user_id = $2 ORDER BY at', p),
            auditoria: await rows(tx, 'SELECT seq::text AS seq, at, action FROM audit_log WHERE condo_id = $1 AND target_user_id = $2 ORDER BY seq', p),
            acoes_na_auditoria: await rows(tx, 'SELECT seq::text AS seq, at, action FROM audit_log WHERE condo_id = $1 AND actor_user_id = $2 ORDER BY seq', p),
          };
        }
        await audit(tx, por, c, 'leitura', null, { comando, pedido, apto: `${sel.block}/${sel.unit}` });
        const p = [c, sel.block, sel.unit];
        const pk = 'p.condo_id = $1 AND p.block = $2 AND p.unit = $3';
        return {
          encomendas: await rows(
            tx,
            `SELECT p.id, p.code, p.carrier, p.recipient_name, p.status, p.received_at, p.delivered_at, p.picked_up_by, p.closed_reason FROM packages p WHERE ${pk} ORDER BY p.received_at`,
            p,
          ),
          eventos: await rows(tx, `SELECT e.package_id, e.at, e.user_name, e.user_role, e.action, e.detail FROM package_events e JOIN packages p ON p.condo_id = e.condo_id AND p.id = e.package_id WHERE ${pk} ORDER BY e.at`, p),
          assinaturas: await rows(tx, `SELECT s.delivery_id, encode(s.png, 'base64') AS png_base64 FROM signatures s JOIN packages p ON p.condo_id = s.condo_id AND p.id = s.delivery_id WHERE ${pk}`, p),
          contatos: await rows(tx, 'SELECT entries, updated_at FROM contacts WHERE condo_id = $1 AND block = $2 AND unit = $3', p),
          // Dados de outros moradores do apto ficam de fora: só a quantidade.
          moradores_quantidade: await cnt(tx, "SELECT 1 FROM users WHERE condo_id = $1 AND role = 'morador' AND coalesce(block, '') = $2 AND unit = $3", p),
          convites: await rows(tx, 'SELECT created_at, expires_at, used_at, revoked_at FROM resident_invites WHERE condo_id = $1 AND block = $2 AND unit = $3', p),
        };
      }),

    accessLog: (por, condoId, since) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, condoId);
        await audit(tx, por, condoId, 'leitura', null, { comando: 'access-log', ...(since ? { desde: since } : {}) });
        const enabled = (await rows<{ access_log: boolean }>(tx, 'SELECT access_log FROM instance_settings', []))[0]?.access_log ?? false;
        const r = await rows<AccessRow>(tx, `SELECT user_id, at, ok, ip FROM access_log WHERE condo_id = $1 AND ($2::timestamptz IS NULL OR at >= $2::timestamptz) ORDER BY at LIMIT ${ACCESS_LOG_LIMIT + 1}`, [condoId, since]);
        return { enabled, truncated: r.length > ACCESS_LOG_LIMIT, rows: r.slice(0, ACCESS_LOG_LIMIT) };
      }),

    recordDelivery: (por, condoId, comando, cifrado) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, condoId);
        await audit(tx, por, condoId, 'exportacao-entregue', null, { comando, cifrado });
      }),

    anonymizeApto: aptoGate('anonimizar'),
    deleteApto: aptoGate('excluir'),

    deleteRecord: (por, condoId, packageId, pedido, confirmar) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, condoId);
        const find = async (): Promise<Summary> => {
          const r = (await rows<{ status: string }>(tx, 'SELECT status FROM packages WHERE condo_id = $1 AND id = $2', [condoId, packageId]))[0];
          if (!r) throw new SupportError('Registro não encontrado neste condomínio.');
          const ev = await cnt(tx, 'SELECT 1 FROM package_events WHERE condo_id = $1 AND package_id = $2', [condoId, packageId]);
          return { encomendas: 1, status: r.status, eventos: ev };
        };
        const run = async (): Promise<Summary> => {
          const c = await find();
          await tx.query('DELETE FROM packages WHERE condo_id = $1 AND id = $2', [condoId, packageId]);
          await audit(tx, por, condoId, 'excluir-registro', null, { encomenda: packageId, pedido, ...c });
          return c;
        };
        return gate(tx, audit, por, condoId, 'excluir-registro', `registro|${packageId}|${pedido}`, pedido, confirmar, find, run);
      }),

    deleteCondo: (por, condoId, semExportacao, confirmar) =>
      db.transaction(async (tx) => {
        await requireCondo(tx, condoId);
        await lockChain(tx, null); // ordem única de travas: instalação primeiro, depois o condomínio
        // Pré-condições (conferidas de novo na confirmação): suspenso há 30 dias e exportação entregue depois da suspensão.
        const check = async (): Promise<Summary> => {
          const st = (await rows<{ status: string }>(tx, 'SELECT status FROM condos WHERE id = $1', [condoId]))[0]!.status;
          const last = (
            await rows<{ seq: string; action: string; vencido: boolean }>(
              tx,
              `SELECT seq::text AS seq, action, (at <= now() - interval '${CONDO_DELETE_WAIT_DAYS} days') AS vencido FROM audit_log
                WHERE condo_id = $1 AND actor_kind = 'suporte' AND action IN ('condo-suspender', 'condo-reativar') ORDER BY seq DESC LIMIT 1`,
              [condoId],
            )
          )[0];
          if (st !== 'suspenso' || last?.action !== 'condo-suspender') throw new SupportError('Suspenda o condomínio antes ("condo suspender").');
          if (!last.vencido) throw new SupportError(`O condomínio precisa ficar suspenso por ${CONDO_DELETE_WAIT_DAYS} dias antes de apagar.`);
          if (!semExportacao) {
            const ex = await cnt(
              tx,
              `SELECT 1 FROM audit_log WHERE condo_id = $1 AND action = 'exportacao-entregue' AND meta->>'comando' = 'condo-exportar' AND meta->>'cifrado' = 'true' AND seq > $2::bigint`,
              [condoId, last.seq],
            );
            if (ex === 0) throw new SupportError('Exporte o condomínio CIFRADO depois da suspensão ("condo exportar --para <chave age>") ou use --sem-exportacao.');
          }
          return {
            usuarios: await cnt(tx, 'SELECT 1 FROM users WHERE condo_id = $1', [condoId]),
            encomendas: await cnt(tx, 'SELECT 1 FROM packages WHERE condo_id = $1', [condoId]),
            sem_exportacao: semExportacao,
          };
        };
        const run = async (): Promise<Summary> => {
          const c = await check();
          const h = (await rows<{ seq: string; head: string }>(tx, 'SELECT seq::text AS seq, head FROM audit_head($1::uuid)', [condoId]))[0];
          await tx.query('DELETE FROM access_log WHERE condo_id = $1', [condoId]);
          await tx.query('DELETE FROM login_failures WHERE username IN (SELECT username FROM users WHERE condo_id = $1)', [condoId]);
          await tx.query('DELETE FROM condos WHERE id = $1', [condoId]); // o resto sai em cascata (inclusive a auditoria do condomínio)
          // A cadeia do condomínio some junto: o registro do apagamento fica na cadeia da instalação.
          await lockChain(tx, null);
          await audit(tx, por, null, 'condo-apagar', null, { condo: condoId, ...c, ...(h ? { cabeca_seq: Number(h.seq), cabeca: h.head } : {}) });
          return c;
        };
        return gate(tx, audit, por, condoId, 'condo-apagar', `condo|${condoId}|s${semExportacao ? 1 : 0}`, null, confirmar, check, run);
      }),
  };
}
