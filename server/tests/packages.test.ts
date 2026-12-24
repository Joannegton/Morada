import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { ROLES, can, type Role } from '../../shared/domain/permissions.ts';
import { routeMatrix } from '../src/app.ts';
import { escapeLike } from '../src/db-packages.ts';
import { decodeBase64, inspectPng } from '../src/png.ts';
import { sha256 } from '../src/util.ts';
import { freshIp, makeApi, ORIGIN, type ApiEnv } from './helpers/api-env.ts';
import { chunk, ihdr, makePng, toB64 } from './helpers/png.ts';

let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

const P = '/api/v1/packages';
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Team {
  condo: string;
  sindico: string;
  subsindico: string;
  porteiro: string;
  porteiro2: string;
  morador: string;
  ids: Record<'sindico' | 'subsindico' | 'porteiro' | 'porteiro2' | 'morador', string>;
}

async function team(): Promise<Team> {
  const condo = await env.seedCondo();
  const out: Partial<Team> = { condo, ids: {} as Team['ids'] };
  const specs: [keyof Team['ids'], Role][] = [['sindico', 'sindico'], ['subsindico', 'subsindico'], ['porteiro', 'porteiro'], ['porteiro2', 'porteiro'], ['morador', 'morador']];
  for (const [k, role] of specs) {
    const u = await env.seedUser(condo, { role });
    (out as Record<string, unknown>)[k] = (await env.login(u.username, u.password)).cookie;
    out.ids![k] = u.id;
  }
  return out as Team;
}

let seq = 0;
const code = (): string => `ENC-${Date.now().toString(36)}-${++seq}`.toUpperCase();
const receiveBody = (o: Json = {}): Json => ({ clientOpId: randomUUID(), code: code(), carrier: 'outra', block: 'a', unit: '0102', recipientName: 'Maria  Silva', ...o });

async function receive(cookie: string, o: Json = {}): Promise<Json> {
  const r = await env.call('POST', P, { cookie, body: receiveBody(o) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json!.package as Json;
}

const png = (): string => toB64(makePng());
async function deliver(cookie: string, ids: string[], o: Json = {}) {
  return env.call('POST', '/api/v1/deliveries', { cookie, body: { clientOpId: randomUUID(), ids, pickedUpBy: 'João  da  Silva', signaturePng: png(), ...o } });
}

async function rawGet(path: string, cookie: string): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const r = await fetch(`${env.base}${path}`, { headers: { Cookie: cookie, 'X-Forwarded-For': freshIp() } });
  return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
}

test('receber: normaliza com o domínio, grava evento e devolve 201', async () => {
  const t = await team();
  const r = await env.call('POST', P, { cookie: t.porteiro, body: receiveBody({ code: ' ab 12 cd ', carrier: 'mercado_livre', recipientName: 'Maria\u0000  \u202eSilva' }) });
  assert.equal(r.status, 201);
  const p = r.json!.package as Json;
  assert.deepEqual([p.code, p.block, p.unit, p.status, p.receivedBy, p.recipientName], ['AB12CD', 'A', '102', 'aguardando', 'Fulano de Tal', 'Maria Silva']);
  const ev = await env.sql<{ action: string; user_name: string; user_role: string; user_id: string }>('SELECT action, user_name, user_role, user_id FROM package_events WHERE package_id = $1', [p.id]);
  assert.deepEqual(ev, [{ action: 'recebido', user_name: 'Fulano de Tal', user_role: 'porteiro', user_id: t.ids.porteiro }]);
});

test('receber: etiqueta fora do padrão, carrier e apto vazio são recusados', async () => {
  const t = await team();
  const bad = async (o: Json, status: number, error?: string) => {
    const r = await env.call('POST', P, { cookie: t.porteiro, body: receiveBody(o) });
    assert.equal(r.status, status, JSON.stringify(o));
    if (error) assert.equal(r.json?.error, error);
  };
  await bad({ code: "AB'; DROP--" }, 422, 'etiqueta_invalida');
  await bad({ code: 'AB<script>' }, 422, 'etiqueta_invalida');
  await bad({ code: 'AB1' }, 422, 'etiqueta_invalida');
  await bad({ code: 'A'.repeat(65) }, 422, 'etiqueta_invalida');
  await bad({ code: 'A'.repeat(500) }, 400);
  await bad({ carrier: 'dhl' }, 400);
  await bad({ clientOpId: 'abc' }, 400);
  await bad({ unit: '' }, 422, 'informe_apto');
  await bad({ unit: '---' }, 422, 'informe_apto');
  await bad({ unit: 12 }, 400);
});

test('receber: clientOpId repetido devolve o registro (200), com conteúdo diferente dá 409 (S21)', async () => {
  const t = await team();
  const body = receiveBody();
  const a = await env.call('POST', P, { cookie: t.porteiro, body });
  const b = await env.call('POST', P, { cookie: t.porteiro, body });
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal((b.json!.package as Json).id, (a.json!.package as Json).id);
  const n = await env.sql<{ n: number }>('SELECT count(*)::int AS n FROM packages WHERE condo_id = $1', [t.condo]);
  assert.equal(n[0]!.n, 1);
  const ev = await env.sql<{ n: number }>("SELECT count(*)::int AS n FROM package_events WHERE condo_id = $1 AND action = 'recebido'", [t.condo]);
  assert.equal(ev[0]!.n, 1, 'o replay não duplica evento');
  const c = await env.call('POST', P, { cookie: t.porteiro, body: { ...body, unit: '999' } });
  assert.equal(c.status, 409);
  assert.equal(c.json?.error, 'operacao_divergente');
  const d = await env.call('POST', P, { cookie: t.porteiro, body: { ...body, code: code() } });
  assert.equal(d.json?.error, 'operacao_divergente');
});

test('receber: duplicado pendente 409; depois de baixado pode receber de novo; fora da lista 422', async () => {
  const t = await team();
  const first = await receive(t.porteiro, { code: 'DUP-0001' });
  const dup = await env.call('POST', P, { cookie: t.porteiro, body: receiveBody({ code: 'dup-0001' }) });
  assert.equal(dup.status, 409);
  assert.equal(dup.json?.error, 'duplicado_pendente');
  assert.equal((await env.call('POST', `${P}/${first.id}/cancel`, { cookie: t.porteiro, body: { reason: 'Engano' } })).status, 200);
  assert.equal((await env.call('POST', P, { cookie: t.porteiro, body: receiveBody({ code: 'DUP-0001' }) })).status, 201);

  await env.sql("INSERT INTO units (condo_id, block, unit) VALUES ($1, 'A', '102'), ($1, '', '5')", [t.condo]);
  assert.equal((await env.call('POST', P, { cookie: t.porteiro, body: receiveBody() })).status, 201, 'A-102 consta');
  assert.equal((await env.call('POST', P, { cookie: t.porteiro, body: receiveBody({ unit: '5', block: '' }) })).status, 201);
  const out = await env.call('POST', P, { cookie: t.porteiro, body: receiveBody({ unit: '7' }) });
  assert.equal(out.status, 422);
  assert.equal(out.json?.error, 'fora_da_lista');
});

test('receber: teto de 5000 pendentes por condomínio (S20)', async () => {
  const t = await team();
  await env.sql(
    "INSERT INTO packages (condo_id, code, carrier, unit) SELECT $1, 'LOTE-' || g, 'outra', '1' FROM generate_series(1, 5000) g",
    [t.condo],
  );
  const r = await env.call('POST', P, { cookie: t.porteiro, body: receiveBody() });
  assert.equal(r.status, 422);
  assert.equal(r.json?.error, 'limite_de_pendentes');
});

test('pendentes: lista do condomínio, ETag e 304, sem renovar a sessão (S3)', async () => {
  const t = await team();
  const a = await receive(t.porteiro, { code: 'PEND-A1' });
  await receive(t.porteiro2, { code: 'PEND-B2', unit: '300', block: '' });
  const r1 = await env.call('GET', `${P}/pending`, { cookie: t.sindico });
  assert.equal(r1.status, 200);
  assert.equal((r1.json!.items as Json[]).length, 2);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  assert.equal(r1.headers.get('vary'), 'Cookie');
  const etag = r1.headers.get('etag')!;
  assert.match(etag, /^"[0-9a-f]{24}"$/);

  const same = await env.call('GET', `${P}/pending`, { cookie: t.sindico, headers: { 'If-None-Match': etag } });
  assert.equal(same.status, 304);
  assert.equal(same.json, null);
  assert.equal(same.headers.get('etag'), etag);

  // Qualquer mudança muda o ETag: nova encomenda, baixa, correção de apto.
  await receive(t.porteiro, { code: 'PEND-C3' });
  const r2 = await env.call('GET', `${P}/pending`, { cookie: t.sindico, headers: { 'If-None-Match': etag } });
  assert.equal(r2.status, 200);
  const etag2 = r2.headers.get('etag')!;
  assert.notEqual(etag2, etag);
  await env.call('POST', `${P}/${a.id}/unit`, { cookie: t.porteiro, body: { block: 'B', unit: '9' } });
  const r3 = await env.call('GET', `${P}/pending`, { cookie: t.sindico, headers: { 'If-None-Match': etag2 } });
  assert.equal(r3.status, 200);
  assert.notEqual(r3.headers.get('etag'), etag2);
  // A busca tem ETag próprio.
  const q = await env.call('GET', `${P}/pending?q=PEND-B`, { cookie: t.sindico, headers: { 'If-None-Match': r3.headers.get('etag')! } });
  assert.equal(q.status, 200);

  // Polling não renova a inatividade.
  const hash = sha256(t.sindico.split('=')[1]!);
  const seen = async () => (await env.sql<{ last_seen_at: Date }>('SELECT last_seen_at FROM sessions WHERE token_hash = $1', [hash]))[0]!.last_seen_at.getTime();
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '90 seconds' WHERE token_hash = $1", [hash]);
  const t0 = await seen();
  for (const path of [`${P}/pending`, `${P}/history`, `/api/v1/summary`, `${P}/${a.id}`]) assert.equal((await env.call('GET', path, { cookie: t.sindico })).status, 200, path);
  assert.equal(await seen(), t0);
  await env.sql("UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE token_hash = $1", [hash]);
  assert.equal((await env.call('GET', `${P}/pending`, { cookie: t.sindico })).status, 401, 'só polling: a sessão expira');
});

test('pendentes: busca por código e apto; LIKE escapa % _ e \\ (S22)', async () => {
  const t = await team();
  await receive(t.porteiro, { code: 'AB_CD1', unit: '11' });
  await receive(t.porteiro, { code: 'ABXCD2', unit: '12', block: 'C' });
  await receive(t.porteiro, { code: 'ZZ-0003', unit: '1203', block: '' });
  const find = async (qs: string) => ((await env.call('GET', `${P}/pending?q=${encodeURIComponent(qs)}`, { cookie: t.porteiro })).json!.items as Json[]).map((x) => x.code).sort();
  assert.deepEqual(await find('B_C'), ['AB_CD1'], '_ não é curinga');
  assert.deepEqual(await find('%'), [], '% não é curinga');
  assert.deepEqual(await find('\\'), []);
  assert.deepEqual(await find('abxcd'), ['ABXCD2']);
  assert.deepEqual(await find('0011'), ['AB_CD1'], 'apto normalizado');
  assert.deepEqual(await find('C12'), ['ABXCD2'], 'bloco + apto');
  assert.equal((await env.call('GET', `${P}/pending?q=${'x'.repeat(65)}`, { cookie: t.porteiro })).status, 400);
  assert.equal(escapeLike('a%b_c\\d'), 'a\\%b\\_c\\\\d');
});

test('pendentes com mais de 1 ano ficam sinalizadas para devolução (S20)', async () => {
  const t = await team();
  const old = await receive(t.porteiro, { code: 'VELHA-01' });
  const fresh = await receive(t.porteiro, { code: 'NOVA-01' });
  await env.sql("UPDATE packages SET received_at = now() - interval '13 months', updated_at = now() WHERE id = $1", [old.id]);
  const items = (await env.call('GET', `${P}/pending`, { cookie: t.porteiro })).json!.items as Json[];
  assert.equal(items.find((x) => x.id === old.id)!.returnSuggested, true);
  assert.equal(items.find((x) => x.id === fresh.id)!.returnSuggested, false);
});

test('retirar: tudo ou nada, mesmo apto, evento por encomenda, replay e 409 divergente', async () => {
  const t = await team();
  const a = await receive(t.porteiro, { unit: '10', block: '' });
  const b = await receive(t.porteiro, { unit: '10', block: '' });
  const other = await receive(t.porteiro, { unit: '11', block: '' });
  const op = randomUUID();
  const body = { clientOpId: op, ids: [b.id, a.id], pickedUpBy: 'João\u0000  Silva', signaturePng: png() };

  const mixed = await env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body: { ...body, clientOpId: randomUUID(), ids: [a.id, other.id] } });
  assert.equal(mixed.status, 422);
  assert.equal(mixed.json?.error, 'aptos_diferentes');
  const withGone = await env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body: { ...body, clientOpId: randomUUID(), ids: [a.id, randomUUID()] } });
  assert.equal(withGone.status, 404);
  assert.equal((await env.sql<{ n: number }>("SELECT count(*)::int AS n FROM packages WHERE condo_id = $1 AND status = 'entregue'", [t.condo]))[0]!.n, 0, 'nada mudou');
  assert.equal((await env.sql<{ n: number }>('SELECT count(*)::int AS n FROM signatures WHERE condo_id = $1', [t.condo]))[0]!.n, 0);

  const ok = await env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const pk = ok.json!.packages as Json[];
  assert.equal(pk.length, 2);
  for (const p of pk) assert.deepEqual([p.status, p.pickedUpBy, p.hasSignature, p.signatureVisible, p.closedBy], ['entregue', 'João Silva', true, true, 'Fulano de Tal']);
  const ev = await env.sql<{ detail: string }>("SELECT detail FROM package_events WHERE action = 'entregue' AND condo_id = $1", [t.condo]);
  assert.deepEqual(ev.map((e) => e.detail), ['Retirado por João Silva', 'Retirado por João Silva']);
  assert.equal((await env.sql<{ n: number }>('SELECT count(*)::int AS n FROM signatures WHERE condo_id = $1', [t.condo]))[0]!.n, 1);

  const replay = await env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body });
  assert.equal(replay.status, 200);
  assert.equal((replay.json!.packages as Json[]).length, 2);
  assert.equal((await env.sql<{ n: number }>('SELECT count(*)::int AS n FROM signatures WHERE condo_id = $1', [t.condo]))[0]!.n, 1);
  const div = await env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body: { ...body, pickedUpBy: 'Outro' } });
  assert.equal(div.status, 409);
  assert.equal(div.json?.error, 'operacao_divergente');

  const again = await deliver(t.porteiro, [a.id]);
  assert.equal(again.status, 409);
  assert.equal(again.json?.error, 'ja_baixada');
  const noName = await deliver(t.porteiro, [other.id], { pickedUpBy: ' \u0007 ' });
  assert.equal(noName.json?.error, 'informe_quem_retirou');
  assert.equal((await deliver(t.porteiro, [other.id, other.id])).status, 400, 'ids repetidos');
  assert.equal((await deliver(t.porteiro, [])).status, 400);
});

test('assinatura PNG: inválida, enorme, IHDR gigante, chunk tEXt e lixo no fim são recusados (S12)', async () => {
  const t = await team();
  const p = await receive(t.porteiro);
  const refused = async (b64: string, label: string) => {
    const r = await deliver(t.porteiro, [p.id], { signaturePng: b64 });
    assert.equal(r.status, 422, label);
    assert.equal(r.json?.error, 'assinatura_invalida', label);
  };
  await refused(toB64(Buffer.from('isto não é um png de verdade, mas é longo o bastante')), 'texto');
  await refused('', 'vazio');
  await refused('data:image/png;base64,' + png(), 'prefixo data:');
  await refused(png().slice(0, -3), 'base64 truncado');
  await refused(toB64(makePng({ width: 60_000, height: 60_000 })), 'bomba: IHDR 60000x60000');
  await refused(toB64(makePng({ width: 1601, height: 10 })), 'largura acima do teto');
  await refused(toB64(makePng({ width: 10, height: 801 })), 'altura acima do teto');
  await refused(toB64(makePng({ width: 0, height: 5 })), 'largura zero');
  await refused(toB64(makePng({ before: [chunk('tEXt', Buffer.from('Comment\0segredo'))] })), 'chunk tEXt');
  await refused(toB64(makePng({ before: [chunk('eXIf', Buffer.from('x'))] })), 'chunk eXIf');
  await refused(toB64(makePng({ trailing: Buffer.from('lixo') })), 'dados depois do IEND');
  const corrupt = makePng();
  corrupt[corrupt.length - 20]! ^= 0xff;
  await refused(toB64(corrupt), 'CRC quebrado');
  // Enorme: passa do teto de 512 KiB decodificado.
  const huge = makePng({ before: [] });
  const big = Buffer.concat([huge.subarray(0, huge.length - 12), chunk('IDAT', Buffer.alloc(129 * 1024, 7)), chunk('IEND')]);
  await refused(toB64(big), '128 KiB');
  const edge = Buffer.concat([huge.subarray(0, huge.length - 12), chunk('IDAT', Buffer.alloc(100 * 1024, 7)), chunk('IEND')]);
  assert.equal(inspectPng(edge).ok, true, 'abaixo do teto passa na inspeção');
  // Corpo acima do teto de 256 KiB: 413.
  const port = Number(new URL(env.base).port);
  const head = `POST /api/v1/deliveries HTTP/1.1\r\nHost: x\r\nOrigin: ${ORIGIN}\r\nCookie: ${t.porteiro}\r\nContent-Type: application/json\r\nContent-Length: ${256 * 1024 + 1}\r\nConnection: close\r\n\r\n`;
  const reply = await new Promise<string>((ok, fail) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(head));
    let out = '';
    sock.on('data', (d) => (out += d.toString()));
    sock.on('close', () => ok(out));
    sock.on('error', fail);
  });
  assert.match(reply, /^HTTP\/1\.1 413/);
  assert.equal((await env.sql<{ status: string }>('SELECT status FROM packages WHERE id = $1', [p.id]))[0]!.status, 'aguardando');
  // tRNS conforme a especificação.
  const trns = (n: number) => chunk('tRNS', Buffer.alloc(n));
  const idat = (w = 4, h = 2) => makePng({ width: w, height: h }).subarray(8 + 25, -12);
  const withIhdr = (colorType: number, mid: Buffer[]) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr(4, 2, 8, colorType), ...mid, idat(), chunk('IEND')]);
  const plte = (n: number) => chunk('PLTE', Buffer.alloc(n * 3));
  assert.equal(inspectPng(withIhdr(0, [trns(2)])).ok, true, 'cinza: 2 bytes');
  assert.equal(inspectPng(withIhdr(0, [trns(3)])).ok, false, 'cinza: tamanho errado');
  assert.equal(inspectPng(withIhdr(2, [trns(6)])).ok, true, 'RGB: 6 bytes');
  assert.equal(inspectPng(withIhdr(2, [trns(2)])).ok, false, 'RGB: tamanho errado');
  assert.equal(inspectPng(withIhdr(0, [trns(2), trns(2)])).ok, false, 'tRNS repetido');
  assert.equal(inspectPng(withIhdr(3, [plte(4), trns(4)])).ok, true, 'paleta: até o tamanho da paleta');
  assert.equal(inspectPng(withIhdr(3, [plte(4), trns(5)])).ok, false, 'paleta: mais que as entradas');
  assert.equal(inspectPng(withIhdr(3, [trns(1), plte(4)])).ok, false, 'paleta: tRNS antes da PLTE');
  assert.equal(inspectPng(withIhdr(3, [trns(1)])).ok, false, 'paleta sem PLTE');
  assert.equal(inspectPng(withIhdr(4, [trns(2)])).ok, false, 'cinza com alfa não tem tRNS');
  assert.equal(inspectPng(withIhdr(6, [trns(6)])).ok, false, 'RGBA não tem tRNS');
  assert.equal(inspectPng(withIhdr(3, [plte(4)])).ok, true);
  // Os limites do domínio aceitam o máximo.
  assert.equal(inspectPng(makePng({ width: 1600, height: 800 })).ok, true);
  assert.equal(inspectPng(makePng({ before: [ihdr(1, 1)] })).ok, false, 'IHDR duplicado');
  assert.equal(decodeBase64('AAAA', 3)?.length, 3);
  assert.equal(decodeBase64('AAAAAAAA', 3), null);
  assert.equal((await deliver(t.porteiro, [p.id], { signaturePng: toB64(makePng({ width: 1600, height: 800 })) })).status, 201);
});

test('GET assinatura: cabeçalhos de S12; porteiro só vê a própria retirada; administração vê todas', async () => {
  const t = await team();
  const p = await receive(t.porteiro, { unit: '20' });
  assert.equal((await deliver(t.porteiro, [p.id])).status, 201);
  const path = `${P}/${p.id}/signature`;

  const own = await rawGet(path, t.porteiro);
  assert.equal(own.status, 200);
  assert.deepEqual(own.body, Buffer.from(png(), 'base64'));
  const h = (n: string) => own.headers.get(n);
  assert.equal(h('content-type'), 'image/png');
  assert.equal(h('x-content-type-options'), 'nosniff');
  assert.equal(h('cache-control'), 'no-store');
  assert.equal(h('content-security-policy'), "sandbox; default-src 'none'; frame-ancestors 'none'");
  assert.equal(h('x-frame-options'), 'DENY');
  assert.equal(h('content-disposition'), 'inline');
  assert.equal(h('cross-origin-resource-policy'), 'same-origin');
  assert.equal(h('vary'), 'Cookie');

  const stranger = await rawGet(path, t.porteiro2);
  assert.equal(stranger.status, 403);
  assert.deepEqual(JSON.parse(stranger.body.toString()), { error: 'sem_permissao' });
  assert.equal((await rawGet(path, t.sindico)).status, 200);
  assert.equal((await rawGet(path, t.subsindico)).status, 200);
  assert.equal((await rawGet(path, t.morador)).status, 403);
  assert.equal((await rawGet(`${P}/${randomUUID()}/signature`, t.sindico)).status, 404);
  const pending = await receive(t.porteiro, { unit: '21' });
  assert.equal((await rawGet(`${P}/${pending.id}/signature`, t.sindico)).status, 404, 'sem assinatura');

  // O detalhe e a lista dizem se quem olha pode abrir a assinatura.
  const seenBy = async (cookie: string) => ((await env.call('GET', `${P}/${p.id}`, { cookie })).json!.package as Json).signatureVisible;
  assert.deepEqual([await seenBy(t.porteiro), await seenBy(t.porteiro2), await seenBy(t.sindico)], [true, false, true]);
});

test('desfazer: só quem recebeu, dentro de 15 s; vira cancelado com evento', async () => {
  const t = await team();
  const p = await receive(t.porteiro);
  const other = await env.call('POST', `${P}/${p.id}/undo`, { cookie: t.porteiro2 });
  assert.equal(other.status, 403);
  assert.equal(other.json?.error, 'so_quem_recebeu');
  assert.equal((await env.call('POST', `${P}/${p.id}/undo`, { cookie: t.sindico })).json?.error, 'so_quem_recebeu');
  const ok = await env.call('POST', `${P}/${p.id}/undo`, { cookie: t.porteiro });
  assert.equal(ok.status, 200);
  assert.equal((ok.json!.package as Json).status, 'cancelado');
  assert.equal((await env.call('POST', `${P}/${p.id}/undo`, { cookie: t.porteiro })).json?.error, 'ja_baixada');
  const ev = await env.sql<{ action: string }>('SELECT action FROM package_events WHERE package_id = $1 ORDER BY id', [p.id]);
  assert.deepEqual(ev.map((e) => e.action), ['recebido', 'cancelado']);

  const late = await receive(t.porteiro);
  await env.sql("UPDATE packages SET received_at = now() - interval '16 seconds' WHERE id = $1", [late.id]);
  const r = await env.call('POST', `${P}/${late.id}/undo`, { cookie: t.porteiro });
  assert.equal(r.status, 409);
  assert.equal(r.json?.error, 'fora_do_prazo');
});

test('corrigir apto, devolver e cancelar com motivo, sempre com evento', async () => {
  const t = await team();
  const a = await receive(t.porteiro, { unit: '30', block: '' });
  const moved = await env.call('POST', `${P}/${a.id}/unit`, { cookie: t.porteiro, body: { block: 'b', unit: '0031' } });
  assert.equal(moved.status, 200);
  assert.deepEqual([(moved.json!.package as Json).block, (moved.json!.package as Json).unit], ['B', '31']);
  assert.equal((await env.call('POST', `${P}/${a.id}/unit`, { cookie: t.porteiro, body: { block: 'B', unit: '' } })).json?.error, 'informe_apto');

  assert.equal((await env.call('POST', `${P}/${a.id}/return`, { cookie: t.porteiro, body: { reason: '  ' } })).json?.error, 'informe_o_motivo');
  const ret = await env.call('POST', `${P}/${a.id}/return`, { cookie: t.porteiro, body: { reason: 'Morador\u0000 mudou-se' } });
  assert.equal(ret.status, 200);
  const rp = ret.json!.package as Json;
  assert.deepEqual([rp.status, rp.closedReason, rp.closedBy], ['devolvido', 'Morador mudou-se', 'Fulano de Tal']);
  for (const path of ['unit', 'return', 'cancel']) {
    const r = await env.call('POST', `${P}/${a.id}/${path}`, { cookie: t.porteiro, body: { reason: 'x', unit: '1' } });
    assert.equal(r.status, 409, path);
  }
  const c = await receive(t.porteiro);
  assert.equal((await env.call('POST', `${P}/${c.id}/cancel`, { cookie: t.porteiro2, body: { reason: 'Duplicada' } })).status, 200);
  const trail = ((await env.call('GET', `${P}/${a.id}`, { cookie: t.porteiro })).json!.events as Json[]).map((e) => [e.action, e.detail]);
  assert.deepEqual(trail, [['recebido', null], ['apto_alterado', 'Apto 30 → Bl. B · Apto 31'], ['devolvido', 'Morador mudou-se']]);
});

test('devolver em lote: só administração, tudo ou nada, auditado', async () => {
  const t = await team();
  const a = await receive(t.porteiro);
  const b = await receive(t.porteiro);
  const done = await receive(t.porteiro);
  await env.call('POST', `${P}/${done.id}/cancel`, { cookie: t.porteiro, body: { reason: 'x' } });
  const body = (ids: string[]) => ({ ids, reason: 'Pendência antiga' });
  assert.equal((await env.call('POST', `${P}/close-many`, { cookie: t.porteiro, body: body([a.id]) })).status, 403);
  const partial = await env.call('POST', `${P}/close-many`, { cookie: t.sindico, body: body([a.id, done.id]) });
  assert.equal(partial.status, 409);
  const missing = await env.call('POST', `${P}/close-many`, { cookie: t.sindico, body: body([a.id, randomUUID()]) });
  assert.equal(missing.status, 404);
  assert.equal((await env.sql<{ status: string }>('SELECT status FROM packages WHERE id = $1', [a.id]))[0]!.status, 'aguardando', 'nada mudou');
  const ok = await env.call('POST', `${P}/close-many`, { cookie: t.subsindico, body: body([a.id, b.id]) });
  assert.equal(ok.status, 200);
  assert.deepEqual((ok.json!.items as Json[]).map((x) => x.status), ['devolvido', 'devolvido']);
  const audit = await env.sql<{ action: string; meta: Json; actor_user_id: string }>("SELECT action, meta, actor_user_id FROM audit_log WHERE condo_id = $1 AND action = 'devolucao-lote'", [t.condo]);
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.actor_user_id, t.ids.subsindico);
  const times = await env.sql<{ at: Date }>('SELECT received_at AS at FROM packages WHERE id = ANY($1) ORDER BY received_at', [[a.id, b.id]]);
  assert.deepEqual(audit[0]!.meta, {
    count: 2,
    reason: 'Pendência antiga',
    idsSha256: sha256([a.id, b.id].sort().join(',')).toString('hex'),
    receivedMin: times[0]!.at.toISOString(),
    receivedMax: times[1]!.at.toISOString(),
  });
  assert.ok(JSON.stringify(audit[0]!.meta).length < 4096);
  // Um limite só para o motivo: coluna e evento iguais.
  const long = 'm'.repeat(150);
  const c1 = await receive(t.porteiro);
  const rc = (await env.call('POST', `${P}/${c1.id}/return`, { cookie: t.porteiro, body: { reason: long } })).json!.package as Json;
  assert.equal(rc.closedReason.length, 80);
  const evd = await env.sql<{ detail: string }>("SELECT detail FROM package_events WHERE package_id = $1 AND action = 'devolvido'", [c1.id]);
  assert.equal(evd[0]!.detail, rc.closedReason);
  assert.equal((await env.call('POST', `${P}/close-many`, { cookie: t.sindico, body: { ids: Array.from({ length: 201 }, () => randomUUID()), reason: 'x' } })).status, 400);
});

test('retirada: mesma clientOpId ao mesmo tempo dá 201 e 200; ids diferentes na mesma encomenda dá 201 e 409', async () => {
  const t = await team();
  const a = await receive(t.porteiro, { unit: '70', block: '' });
  const body = { clientOpId: randomUUID(), ids: [a.id], pickedUpBy: 'Ana', signaturePng: png() };
  const same = await Promise.all([1, 2, 3].map(() => env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body })));
  assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal((await env.sql<{ n: number }>('SELECT count(*)::int AS n FROM signatures WHERE condo_id = $1', [t.condo]))[0]!.n, 1);

  const b = await receive(t.porteiro, { unit: '71', block: '' });
  const diff = await Promise.all([1, 2].map(() => env.call('POST', '/api/v1/deliveries', { cookie: t.porteiro, body: { ...body, clientOpId: randomUUID(), ids: [b.id] } })));
  assert.deepEqual(diff.map((r) => r.status).sort(), [201, 409]);
  assert.ok(diff.some((r) => r.json?.error === 'ja_baixada'));
});

test('retiradas: limite por pessoa por minuto (429 com Retry-After); outra pessoa não é afetada', async () => {
  const t = await team();
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await deliver(t.porteiro, [randomUUID()])).status;
  assert.equal(last, 429);
  const r = await deliver(t.porteiro, [randomUUID()]);
  assert.ok(r.headers.get('retry-after'));
  assert.equal((await deliver(t.porteiro2, [randomUUID()])).status, 404);
});

test('teto de pendentes é atômico: recebimentos simultâneos não passam de 5000', async () => {
  const t = await team();
  await env.sql("INSERT INTO packages (condo_id, code, carrier, unit) SELECT $1, 'T-' || g, 'outra', '1' FROM generate_series(1, 4998) g", [t.condo]);
  const rs = await Promise.all([1, 2, 3, 4].map(() => env.call('POST', P, { cookie: t.porteiro, body: receiveBody() })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 201, 422, 422]);
  assert.equal((await env.sql<{ n: number }>("SELECT count(*)::int AS n FROM packages WHERE condo_id = $1 AND status = 'aguardando'", [t.condo]))[0]!.n, 5000);
});

test('ETag: * não vale; a contagem de pendentes com mais de 1 ano entra; resumo limita o since', async () => {
  const t = await team();
  const p = await receive(t.porteiro);
  const r1 = await env.call('GET', `${P}/pending`, { cookie: t.porteiro });
  const star = await env.call('GET', `${P}/pending`, { cookie: t.porteiro, headers: { 'If-None-Match': '*' } });
  assert.equal(star.status, 200);
  const listed = await env.call('GET', `${P}/pending`, { cookie: t.porteiro, headers: { 'If-None-Match': `"x", W/${r1.headers.get('etag')}` } });
  assert.equal(listed.status, 304);
  // Cruzar a marca de 1 ano muda a bandeira sem mexer em updated_at: o ETag muda mesmo assim.
  await env.sql("UPDATE packages SET received_at = now() - interval '2 years' WHERE id = $1", [p.id]);
  const r2 = await env.call('GET', `${P}/pending`, { cookie: t.porteiro, headers: { 'If-None-Match': r1.headers.get('etag')! } });
  assert.equal(r2.status, 200);
  assert.equal((r2.json!.items as Json[])[0]!.returnSuggested, true);
  const old = new Date(Date.now() - 401 * 86_400_000).toISOString();
  assert.equal((await env.call('GET', `/api/v1/summary?since=${encodeURIComponent(old)}`, { cookie: t.porteiro })).status, 400);
});

test('histórico: paginado em 200, filtros, busca e cursor sem repetir nem pular', async () => {
  const t = await team();
  await env.sql(
    `INSERT INTO packages (condo_id, code, carrier, block, unit, status, received_at)
     SELECT $1, 'H-' || g, 'outra', '', (g % 7 + 1)::text, CASE WHEN g % 3 = 0 THEN 'entregue' ELSE 'aguardando' END,
            timestamptz '2026-01-01' + g * interval '1 second' + (g % 5) * interval '1 microsecond'
       FROM generate_series(1, 450) g`,
    [t.condo],
  );
  const seen: string[] = [];
  let cursor: string | null = null;
  const sizes: number[] = [];
  do {
    const r = await env.call('GET', `${P}/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { cookie: t.porteiro });
    assert.equal(r.status, 200);
    const items = r.json!.items as Json[];
    sizes.push(items.length);
    seen.push(...items.map((x) => x.id));
    cursor = r.json!.nextCursor as string | null;
  } while (cursor);
  assert.deepEqual(sizes, [200, 200, 50]);
  assert.equal(new Set(seen).size, 450);

  const get = async (qs: string) => (await env.call('GET', `${P}/history?${qs}`, { cookie: t.sindico })).json as Json;
  assert.equal(((await get('status=entregue')).items as Json[]).length, 150);
  const codes = ((await get('q=H-45&status=entregue')).items as Json[]).map((x) => x.code);
  assert.ok(codes.length > 0 && codes.every((c) => c.includes('H-45')));
  const period = (await get('from=2026-01-01T00:01:00Z&to=2026-01-01T00:02:00Z')).items as Json[];
  assert.equal(period.length, 60);
  assert.equal(((await get('from=2026-01-01')).items as Json[]).length, 200);
  for (const qs of ['status=x', 'from=ontem', 'cursor=abc', `q=${'a'.repeat(65)}`, `cursor=2026-01-01T00:00:00.000001Z_nao-uuid`]) {
    assert.equal((await env.call('GET', `${P}/history?${qs}`, { cookie: t.sindico })).status, 400, qs);
  }
  // LIKE escapado: % e _ não são curingas.
  assert.deepEqual(((await get('q=%25')).items as Json[]), []);
  assert.deepEqual(((await get('q=H_1')).items as Json[]), []);
});

test('detalhe com trilha e resumo', async () => {
  const t = await team();
  const a = await receive(t.porteiro, { unit: '40', block: '' });
  await deliver(t.porteiro, [a.id]);
  await receive(t.porteiro);
  const d = (await env.call('GET', `${P}/${a.id}`, { cookie: t.porteiro2 })).json as Json;
  assert.deepEqual((d.events as Json[]).map((e) => [e.action, e.by, e.role]), [['recebido', 'Fulano de Tal', 'porteiro'], ['entregue', 'Fulano de Tal', 'porteiro']]);
  assert.equal((await env.call('GET', `${P}/nao-e-uuid`, { cookie: t.porteiro })).status, 404);
  const s = (await env.call('GET', '/api/v1/summary', { cookie: t.porteiro })).json as Json;
  assert.deepEqual([s.received, s.delivered, s.waitingNow, s.staleNow, s.returned, s.cancelled], [2, 1, 1, 0, 0, 0]);
  assert.equal(typeof s.avgPickupMs, 'number');
  assert.equal(((await env.call('GET', `/api/v1/summary?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, { cookie: t.porteiro })).json as Json).received, 0);
});

const takesBody = (m: { method: string; path: string }): boolean => env.routes.find((r) => r.method === m.method && r.path === m.path)?.acceptsBody === true;

test('matriz rotas x papéis das encomendas (derivada do registro) e morador sem acesso', async () => {
  const t = await team();
  const mine = routeMatrix(env.routes).filter((m) => m.path.startsWith(P) || m.path === '/api/v1/deliveries' || m.path === '/api/v1/summary');
  assert.deepEqual(
    mine.map((m) => `${m.method} ${m.path}`).sort(),
    [
      `GET ${P}/:id`, `GET ${P}/:id/signature`, `GET ${P}/history`, `GET ${P}/pending`, 'GET /api/v1/summary',
      `POST ${P}`, `POST ${P}/:id/cancel`, `POST ${P}/:id/picked-up-by`, `POST ${P}/:id/return`, `POST ${P}/:id/undo`, `POST ${P}/:id/unit`,
      `POST ${P}/close-many`, 'POST /api/v1/deliveries',
    ].sort(),
  );
  const id = randomUUID();
  for (const m of mine) {
    for (const role of ROLES) {
      assert.equal(m.allowed[role], m.action !== 'publica' && m.action !== 'sessao-propria' && can(role, m.action));
      const cookie = { sindico: t.sindico, subsindico: t.subsindico, porteiro: t.porteiro, morador: t.morador }[role];
      const path = m.path.replace(':id', id);
      const r = await env.call(m.method, path, { cookie, ...(takesBody(m) ? { body: {} } : {}) });
      if (m.allowed[role]) assert.notEqual(r.json?.error, 'sem_permissao', `${m.method} ${m.path} ${role}`);
      else assert.deepEqual([r.status, r.json], [403, { error: 'sem_permissao' }], `${m.method} ${m.path} ${role}`);
    }
  }
  assert.equal(routeMatrix(env.routes).find((m) => m.path === `${P}/close-many`)!.allowed.porteiro, false);
  // Sem sessão: 401 em todas.
  for (const m of mine) assert.equal((await env.call(m.method, m.path.replace(':id', id), { ...(takesBody(m) ? { body: {} } : {}) })).status, 401, m.path);
  // Escrita exige Origin do app.
  const noOrigin = await env.call('POST', P, { cookie: t.porteiro, body: receiveBody(), origin: 'https://evil.example' });
  assert.equal(noOrigin.status, 403);
  assert.ok(ORIGIN);
});

test('isolamento: o condomínio A não vê nem altera o B, nem por id de B, em todas as rotas', async () => {
  const a = await team();
  const b = await team();
  const bp = await receive(b.porteiro, { code: 'SO-DO-B-1', unit: '50', block: '' });
  const bp2 = await receive(b.porteiro, { code: 'SO-DO-B-2', unit: '50', block: '' });
  const bd = await receive(b.porteiro, { code: 'SO-DO-B-3', unit: '51', block: '' });
  assert.equal((await deliver(b.porteiro, [bd.id])).status, 201);
  const ap = await receive(a.porteiro, { code: 'SO-DO-A-1', unit: '60', block: '' });

  for (const cookie of [a.sindico, a.porteiro]) {
    const pend = (await env.call('GET', `${P}/pending`, { cookie })).json!.items as Json[];
    assert.deepEqual(pend.map((x) => x.code), ['SO-DO-A-1']);
    const hist = (await env.call('GET', `${P}/history?q=SO-DO-B`, { cookie })).json!.items as Json[];
    assert.deepEqual(hist, []);
    assert.deepEqual(((await env.call('GET', `${P}/history`, { cookie })).json!.items as Json[]).map((x) => x.code), ['SO-DO-A-1']);
  }
  assert.equal(((await env.call('GET', '/api/v1/summary', { cookie: a.sindico })).json as Json).received, 1);

  const forB = async (method: string, path: string, body?: unknown) => (await env.call(method, path, { cookie: a.sindico, ...(body !== undefined ? { body } : {}) })).status;
  assert.equal(await forB('GET', `${P}/${bp.id}`), 404);
  assert.equal((await rawGet(`${P}/${bd.id}/signature`, a.sindico)).status, 404);
  assert.equal(await forB('POST', `${P}/${bp.id}/undo`), 404);
  assert.equal(await forB('POST', `${P}/${bp.id}/unit`, { block: '', unit: '9' }), 404);
  assert.equal(await forB('POST', `${P}/${bp.id}/return`, { reason: 'x' }), 404);
  assert.equal(await forB('POST', `${P}/${bp.id}/cancel`, { reason: 'x' }), 404);
  assert.equal(await forB('POST', `${P}/close-many`, { ids: [bp.id, bp2.id], reason: 'x' }), 404);
  assert.equal(await forB('POST', `${P}/close-many`, { ids: [bp.id, ap.id], reason: 'x' }), 404, 'lote misturado não baixa nem a do A');
  assert.equal((await deliver(a.sindico, [bp.id, bp2.id])).status, 404);
  assert.equal((await deliver(a.sindico, [ap.id, bp.id])).status, 404, 'mistura não baixa nem a do A');
  const st = await env.sql<{ code: string; status: string }>('SELECT code, status FROM packages WHERE id = ANY($1) ORDER BY code', [[bp.id, bp2.id, ap.id]]);
  assert.deepEqual(st.map((x) => x.status), ['aguardando', 'aguardando', 'aguardando']);
  // clientOpId do B reaproveitado no A não devolve o registro do B (a chave é por condomínio).
  const opB = (await env.sql<{ client_op_id: string }>('SELECT client_op_id FROM packages WHERE id = $1', [bp.id]))[0]!.client_op_id;
  const r = await env.call('POST', P, { cookie: a.porteiro, body: receiveBody({ clientOpId: opB }) });
  assert.equal(r.status, 201);
  assert.notEqual((r.json!.package as Json).id, bp.id);
  // O mesmo código pendente pode existir nos dois condomínios.
  assert.equal((await env.call('POST', P, { cookie: a.porteiro, body: receiveBody({ code: 'SO-DO-B-1' }) })).status, 201);
});

test('logs não carregam código de etiqueta, nome nem assinatura', async () => {
  const t = await team();
  await receive(t.porteiro, { code: 'LOG-SECRETO-1', recipientName: 'Nome Que Nao Vai' });
  const log = env.lines.join('\n');
  assert.ok(!log.includes('LOG-SECRETO-1') && !log.includes('Nome Que Nao Vai'));
  assert.ok(env.lines.some((l) => l.startsWith('POST /api/v1/packages 201')));
});
