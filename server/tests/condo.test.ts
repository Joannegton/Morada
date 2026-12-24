import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { ROLES, can, type Role } from '../../shared/domain/permissions.ts';
import { routeMatrix } from '../src/app.ts';
import { freshIp, makeApi, type ApiEnv } from './helpers/api-env.ts';
import { makePng, toB64 } from './helpers/png.ts';

let env: ApiEnv;
before(async () => {
  env = await makeApi();
});
after(() => env.close());

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const API = '/api/v1';

interface Team {
  condo: string;
  cookies: Record<'sindico' | 'subsindico' | 'porteiro' | 'morador', string>;
  ids: Record<'sindico' | 'subsindico' | 'porteiro' | 'morador', string>;
}

async function team(): Promise<Team> {
  const condo = await env.seedCondo();
  const out: Team = { condo, cookies: {} as Team['cookies'], ids: {} as Team['ids'] };
  for (const role of ['sindico', 'subsindico', 'porteiro', 'morador'] as const) {
    const u = await env.seedUser(condo, { role });
    out.cookies[role] = (await env.login(u.username, u.password)).cookie;
    out.ids[role] = u.id;
  }
  return out;
}

let seq = 0;
async function receive(cookie: string, o: Json = {}): Promise<Json> {
  const body = { clientOpId: randomUUID(), code: `C${Date.now().toString(36)}-${++seq}`.toUpperCase(), carrier: 'outra', block: '', unit: '101', recipientName: '', ...o };
  const r = await env.call('POST', `${API}/packages`, { cookie, body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json!.package as Json;
}
const deliver = (cookie: string, ids: string[], pickedUpBy = 'João Silva') =>
  env.call('POST', `${API}/deliveries`, { cookie, body: { clientOpId: randomUUID(), ids, pickedUpBy, signaturePng: toB64(makePng()) } });
const put = (cookie: string, path: string, body: unknown) => env.call('PUT', `${API}${path}`, { cookie, body });
const post = (cookie: string, path: string) => env.call('POST', `${API}${path}`, { cookie });
const get = (cookie: string, path: string) => env.call('GET', `${API}${path}`, { cookie });
const auditOf = (condo: string, action: string) => env.sql<{ meta: Json; actor_user_id: string }>('SELECT meta, actor_user_id FROM audit_log WHERE condo_id = $1 AND action = $2 ORDER BY seq', [condo, action]);

async function rawGet(path: string, cookie: string): Promise<{ status: number; headers: Headers; text: string }> {
  const r = await fetch(`${env.base}${path}`, { headers: { Cookie: cookie, 'X-Forwarded-For': freshIp() } });
  return { status: r.status, headers: r.headers, text: await r.text() };
}

const EXPECTED = [
  'DELETE /api/v1/contacts',
  'GET /api/v1/condo/settings',
  'GET /api/v1/contacts',
  'POST /api/v1/contacts/notice',
  'GET /api/v1/export/packages',
  'GET /api/v1/reports/monthly',
  'GET /api/v1/units',
  'POST /api/v1/packages/:id/picked-up-by',
  'PUT /api/v1/condo/settings',
  'PUT /api/v1/contacts',
  'PUT /api/v1/units',
];
const isMine = (m: { method: string; path: string }): boolean => EXPECTED.includes(`${m.method} ${m.path}`);

test('matriz rotas x papéis do condomínio (derivada do registro): porteiro só avisa e lê a lista de aptos', async () => {
  const t = await team();
  const mine = routeMatrix(env.routes).filter(isMine);
  assert.equal(mine.length, EXPECTED.length);
  const id = randomUUID();
  const takesBody = (m: { method: string; path: string }) => env.routes.find((r) => r.method === m.method && r.path === m.path)?.acceptsBody === true;
  for (const m of mine) {
    for (const role of ROLES) {
      assert.equal(m.allowed[role], m.action !== 'publica' && m.action !== 'sessao-propria' && can(role, m.action));
      const r = await env.call(m.method, m.path.replace(':id', id), { cookie: t.cookies[role], ...(takesBody(m) ? { body: {} } : {}) });
      if (m.allowed[role]) assert.notEqual(r.json?.error, 'sem_permissao', `${m.method} ${m.path} ${role}`);
      else assert.deepEqual([r.status, r.json], [403, { error: 'sem_permissao' }], `${m.method} ${m.path} ${role}`);
    }
    assert.equal((await env.call(m.method, m.path.replace(':id', id), { ...(takesBody(m) ? { body: {} } : {}) })).status, 401, m.path);
  }
  const by = Object.fromEntries(mine.map((m) => [`${m.method} ${m.path}`, m.allowed]));
  assert.deepEqual(by['GET /api/v1/contacts'], { sindico: true, subsindico: true, porteiro: false, morador: false });
  assert.deepEqual(by['POST /api/v1/contacts/notice'], { sindico: true, subsindico: true, porteiro: true, morador: false });
  assert.deepEqual(by['GET /api/v1/export/packages'], { sindico: true, subsindico: true, porteiro: false, morador: false });
  assert.deepEqual(by['GET /api/v1/units'], { sindico: true, subsindico: true, porteiro: true, morador: false });
  assert.deepEqual(by['PUT /api/v1/units'], { sindico: true, subsindico: true, porteiro: false, morador: false });
});

test('ajustes: valida faixa, grava, audita antes e depois e vale para a inatividade da sessão', async () => {
  const t = await team();
  const first = (await get(t.cookies.sindico, '/condo/settings')).json!;
  assert.deepEqual([first.retentionDays, first.autoLockMinutes, first.unitCount], [180, 5, 0]);
  for (const body of [{ retentionDays: 29, autoLockMinutes: 5 }, { retentionDays: 3651, autoLockMinutes: 5 }, { retentionDays: 90, autoLockMinutes: 1 }, { retentionDays: 90, autoLockMinutes: 31 }, { retentionDays: '90', autoLockMinutes: 5 }, { retentionDays: 90.5, autoLockMinutes: 5 }, { retentionDays: 90 }]) {
    assert.equal((await put(t.cookies.subsindico, '/condo/settings', body)).status, 400, JSON.stringify(body));
  }
  const ok = await put(t.cookies.subsindico, '/condo/settings', { retentionDays: 90, autoLockMinutes: 10, name: 'Outro' });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.json!.retentionDays, ok.json!.autoLockMinutes, ok.json!.name], [90, 10, 'Condomínio Teste'], 'nome não muda por aqui');
  const rows = await auditOf(t.condo, 'ajustes-alterados');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.meta, { retentionDays: [180, 90], autoLockMinutes: [5, 10] });
  assert.equal(rows[0]!.actor_user_id, t.ids.subsindico);
  assert.equal((await env.sql<{ n: number }>('SELECT auto_lock_minutes AS n FROM condos WHERE id = $1', [t.condo]))[0]!.n, 10);
});

test('lista de aptos: importa por texto ou chaves, substitui, vazia desliga a exigência, e o recebimento obedece', async () => {
  const t = await team();
  assert.equal((await get(t.cookies.porteiro, '/units')).json!.units instanceof Array, true);
  const imp = await put(t.cookies.sindico, '/units', { text: '101\n102\nA-201\nA 202\nlixo com espaço demais\n101\n' });
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  assert.deepEqual([imp.json!.count, imp.json!.added, imp.json!.removed, imp.json!.ignoredCount], [4, 4, 0, 1]);
  const list = (await get(t.cookies.porteiro, '/units')).json!.units as Json[];
  assert.deepEqual(list.map((u) => `${u.block}|${u.unit}`).sort(), ['A|201', 'A|202', '|101', '|102'].sort());
  // O recebimento só aceita apto da lista (422); com a lista, o apto certo passa.
  const out = await env.call('POST', `${API}/packages`, { cookie: t.cookies.porteiro, body: { clientOpId: randomUUID(), code: 'FORA1', carrier: 'outra', block: '', unit: '999' } });
  assert.deepEqual([out.status, out.json!.error], [422, 'fora_da_lista']);
  await receive(t.cookies.porteiro, { unit: '102' });
  // Substitui: tira 101 e 102 e põe 301.
  const rep = await put(t.cookies.sindico, '/units', { keys: ['A|201', 'A|202', '|301', 'a|201'] });
  assert.deepEqual([rep.json!.count, rep.json!.added, rep.json!.removed], [3, 1, 2]);
  assert.equal(((await get(t.cookies.sindico, '/condo/settings')).json as Json).unitCount, 3);
  // Vazia: sem lista, tudo vale.
  assert.equal((await put(t.cookies.sindico, '/units', { keys: [] })).json!.count, 0);
  await receive(t.cookies.porteiro, { unit: '999', code: 'LIVRE1' });
  const audits = await auditOf(t.condo, 'lista-aptos-alterada');
  assert.deepEqual(audits.map((a) => a.meta), [{ count: 4, added: 4, removed: 0, contactsRemoved: 0 }, { count: 3, added: 1, removed: 2, contactsRemoved: 0 }, { count: 0, added: 0, removed: 3, contactsRemoved: 0 }]);
});

test('lista de aptos: entrada inválida, grande demais e ambígua é recusada e nada muda', async () => {
  const t = await team();
  assert.equal((await put(t.cookies.sindico, '/units', { keys: ['101'] })).status, 422);
  assert.equal((await put(t.cookies.sindico, '/units', { keys: [42] })).status, 422);
  assert.equal((await put(t.cookies.sindico, '/units', { keys: ['|' + 'x'.repeat(30)] })).status, 422);
  const many = Array.from({ length: 2001 }, (_, i) => `|${i + 1}`);
  assert.equal((await put(t.cookies.sindico, '/units', { keys: many })).status, 422);
  assert.equal((await put(t.cookies.sindico, '/units', { text: 'x'.repeat(61_000) })).status, 422);
  assert.equal((await put(t.cookies.sindico, '/units', { text: '101', keys: [] })).status, 400);
  assert.equal((await put(t.cookies.sindico, '/units', {})).status, 400);
  assert.equal(((await get(t.cookies.sindico, '/condo/settings')).json as Json).unitCount, 0);
});

test('telefones: só a administração lê e edita; validação do domínio; apto fora da lista; audita sem o número', async () => {
  const t = await team();
  const phone = '(11) 98765-4321';
  const ok = await put(t.cookies.sindico, '/contacts', { block: 'a', unit: '0101', entries: [{ phone, label: 'Mãe' }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(ok.json!.contact, { block: 'A', unit: '101', entries: [{ phone: '11987654321', label: 'Mãe' }], updatedAt: (ok.json!.contact as Json).updatedAt });
  for (const entries of [[], 'x', [{ phone: '123' }], [{ phone: '11987654321' }, { phone: '11987654321' }], [{ phone: '11987654321' }, { phone: '11987654322' }, { phone: '11987654323' }]]) {
    const r = await put(t.cookies.sindico, '/contacts', { block: '', unit: '5', entries });
    assert.equal(r.status, 422, JSON.stringify(entries));
    assert.equal(r.json!.error, 'telefone_invalido');
  }
  assert.equal((await put(t.cookies.sindico, '/contacts', { block: '', unit: '', entries: [{ phone }] })).status, 422);
  assert.equal(((await get(t.cookies.subsindico, '/contacts')).json!.contacts as Json[]).length, 1);
  const audits = await auditOf(t.condo, 'telefone-alterado');
  assert.deepEqual(audits.map((a) => a.meta), [{ block: 'A', unit: '101', count: 1 }]);
  assert.ok(!JSON.stringify(await env.sql('SELECT * FROM audit_log WHERE condo_id = $1', [t.condo])).includes('987654321'), 'o número nunca entra na auditoria');
  // Com a lista ativa, só apto da lista.
  await put(t.cookies.sindico, '/units', { keys: ['A|101'] });
  assert.equal((await put(t.cookies.sindico, '/contacts', { block: '', unit: '77', entries: [{ phone }] })).json!.error, 'fora_da_lista');
  // Apagar.
  assert.equal((await env.call('DELETE', `${API}/contacts?block=a&unit=101`, { cookie: t.cookies.subsindico })).status, 204);
  assert.equal((await env.call('DELETE', `${API}/contacts?block=a&unit=101`, { cookie: t.cookies.subsindico })).status, 404);
  assert.equal(((await get(t.cookies.sindico, '/contacts')).json!.contacts as Json[]).length, 0);
  assert.deepEqual((await auditOf(t.condo, 'telefone-apagado')).map((a) => a.meta), [{ block: 'A', unit: '101' }]);
});

test('Avisar: o porteiro recebe só o link do apto (texto sem nome nem código), nunca a lista; sem encomenda, 404', async () => {
  const t = await team();
  await put(t.cookies.sindico, '/contacts', { block: '', unit: '101', entries: [{ phone: '(11) 98765-4321', label: 'Mãe' }, { phone: '1134567890' }] });
  await put(t.cookies.sindico, '/contacts', { block: '', unit: '102', entries: [{ phone: '21987654321' }] });
  assert.equal((await get(t.cookies.porteiro, '/contacts')).status, 403);
  assert.equal((await post(t.cookies.porteiro, '/contacts/notice?unit=101')).status, 404, 'sem encomenda aguardando não entrega telefone');
  await receive(t.cookies.porteiro, { unit: '101', code: 'SEGREDO-123', recipientName: 'Fulana Secreta' });
  await receive(t.cookies.porteiro, { unit: '101' });
  const r = await post(t.cookies.porteiro, '/contacts/notice?block=&unit=101');
  assert.equal(r.status, 200);
  const text = 'Há 2 encomendas na portaria para o Apto 101.';
  assert.equal(r.json!.text, text);
  assert.deepEqual(r.json!.links, [
    { label: 'Avisar Mãe', href: `https://wa.me/5511987654321?text=${encodeURIComponent(text)}` },
    { label: 'Avisar telefone 2', href: `https://wa.me/551134567890?text=${encodeURIComponent(text)}` },
  ]);
  assert.ok(!JSON.stringify(r.json).includes('SEGREDO') && !JSON.stringify(r.json).includes('Secreta'));
  // Apto sem telefone: link genérico, sem número.
  await receive(t.cookies.porteiro, { unit: '103' });
  const none = (await post(t.cookies.porteiro, '/contacts/notice?unit=103')).json!;
  assert.deepEqual(none.links, [{ label: 'Abrir WhatsApp', href: `https://wa.me/?text=${encodeURIComponent('Há 1 encomenda na portaria para o Apto 103.')}` }]);
  // Retirada recente: texto de retirada com o fuso do condomínio.
  const p = await receive(t.cookies.porteiro, { unit: '102' });
  assert.equal((await deliver(t.cookies.porteiro, [p.id])).status, 201);
  const pick = (await post(t.cookies.porteiro, '/contacts/notice?unit=102&kind=pickup')).json as Json;
  assert.match(pick.text as string, /^Portaria: 1 encomenda do Apto 102 retirada em \d\d\/\d\d às \d\d:\d\d\.$/);
  assert.match(pick.links[0].href as string, /^https:\/\/wa\.me\/5521987654321\?text=/);
  assert.equal((await post(t.cookies.porteiro, '/contacts/notice?unit=101&kind=pickup')).status, 404);
  assert.equal((await post(t.cookies.porteiro, '/contacts/notice?unit=101&kind=x')).status, 400);
  assert.equal((await post(t.cookies.porteiro, '/contacts/notice')).status, 422);
});

test('Avisar tem limite por pessoa por minuto (não serve para varrer os telefones)', async () => {
  const t = await team();
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await post(t.cookies.porteiro, '/contacts/notice?unit=9')).status;
  assert.equal(last, 429);
});

test('planilha: neutraliza = + - @, nunca leva telefone, só a administração, período limitado e auditada', async () => {
  const t = await team();
  await put(t.cookies.sindico, '/contacts', { block: '', unit: '101', entries: [{ phone: '11987654321' }] });
  const a = await receive(t.cookies.porteiro, { unit: '101', code: 'ABC-1', recipientName: '=HYPERLINK("http://x")' });
  await receive(t.cookies.porteiro, { unit: '102', code: 'ABC-2', recipientName: '@SOMA(1)' });
  assert.equal((await deliver(t.cookies.porteiro, [a.id], '+55 evil;rm\n-2')).status, 201);
  assert.equal((await rawGet(`${API}/export/packages?days=30`, t.cookies.porteiro)).status, 403);
  const r = await rawGet(`${API}/export/packages?days=30`, t.cookies.subsindico);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(r.headers.get('content-disposition')!, /^attachment; filename="encomendas\.csv"$/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.text.startsWith('Código;Transportadora'));
  const raw = new Uint8Array(await (await fetch(`${env.base}${API}/export/packages?days=30`, { headers: { Cookie: t.cookies.sindico, 'X-Forwarded-For': freshIp() } })).arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM UTF-8');
  assert.ok(r.text.includes(`"'=HYPERLINK(""http://x"")"`) || r.text.includes(`'=HYPERLINK`), r.text);
  assert.ok(!/;=HYPERLINK|;@SOMA|;\+55|;-2/.test(r.text), 'nenhuma célula começa com fórmula');
  assert.ok(r.text.includes("'@SOMA(1)") && r.text.includes("'+55"));
  assert.ok(!r.text.includes('987654321') && !r.text.includes('11987'), 'sem telefone');
  assert.ok(/ABC-1;Outra;;101;/.test(r.text));
  for (const days of ['0', '367', 'x', '1.5', '', '-1']) assert.equal((await rawGet(`${API}/export/packages?days=${days}`, t.cookies.sindico)).status, 400, days);
  assert.equal((await rawGet(`${API}/export/packages`, t.cookies.sindico)).status, 400);
  const audits = await auditOf(t.condo, 'planilha-exportada');
  assert.deepEqual(audits.map((x) => x.meta), [{ days: 30, rows: 2 }, { days: 30, rows: 2 }], 'cada planilha baixada gera uma linha');
  assert.equal(audits[0]!.actor_user_id, t.ids.subsindico);
});

test('planilha: só o período pedido e o condomínio da sessão', async () => {
  const a = await team();
  const b = await team();
  const old = await receive(a.cookies.porteiro, { unit: '1', code: 'VELHA-A' });
  await env.sql("UPDATE packages SET received_at = now() - interval '40 days' WHERE id = $1", [old.id]);
  await receive(a.cookies.porteiro, { unit: '2', code: 'NOVA-A' });
  await receive(b.cookies.porteiro, { unit: '3', code: 'SO-DO-B' });
  const r = (await rawGet(`${API}/export/packages?days=30`, a.cookies.sindico)).text;
  assert.ok(r.includes('NOVA-A') && !r.includes('VELHA-A') && !r.includes('SO-DO-B'));
  assert.ok((await rawGet(`${API}/export/packages?days=100`, a.cookies.sindico)).text.includes('VELHA-A'));
});

test('relatório mensal: só contagens, no fuso do Brasil, e só do próprio condomínio', async () => {
  const a = await team();
  const b = await team();
  const now = new Date();
  const ano = now.getUTCFullYear();
  const mes = now.getUTCMonth() + 1;
  const p1 = await receive(a.cookies.porteiro, { unit: '1', block: 'B', code: 'REL-0001' });
  await receive(a.cookies.porteiro, { unit: '2', block: 'B', code: 'REL-0002' });
  await receive(a.cookies.porteiro, { unit: '3', block: 'B', code: 'REL-0003' });
  await receive(a.cookies.porteiro, { unit: '4', block: 'C', code: 'REL-0004' });
  await deliver(a.cookies.porteiro, [p1.id]);
  await receive(b.cookies.porteiro, { unit: '1', code: 'BEL-0001' });
  const r = (await get(a.cookies.sindico, `/reports/monthly?year=${ano}&month=${mes}`)).json!;
  assert.deepEqual([r.received, r.delivered, r.returned, r.cancelled, r.waitingAtEnd], [4, 1, 0, 0, 3]);
  assert.deepEqual(r.byBlock, [{ block: 'B', received: 3 }, { block: 'C', received: null }]);
  assert.ok(!JSON.stringify(r).includes('REL-0001'));
  const rb = (await get(b.cookies.sindico, `/reports/monthly?year=${ano}&month=${mes}`)).json!;
  assert.equal(rb.received, 1);
  assert.equal((await get(a.cookies.porteiro, `/reports/monthly?year=${ano}&month=${mes}`)).status, 403);
  for (const q of ['year=2026&month=13', 'year=2026&month=0', 'year=1999&month=1', 'year=x&month=1', 'month=1', `year=${ano + 2}&month=1`]) assert.equal((await get(a.cookies.sindico, `/reports/monthly?${q}`)).status, 400, q);
  const old = (await get(a.cookies.sindico, '/reports/monthly?year=2021&month=3')).json!;
  assert.deepEqual([old.received, old.waitingAtEnd], [0, 0], 'só entram as recebidas até o fim do mês pedido');
});

test('corrigir quem retirou: só administração, só entregue, com evento e auditoria', async () => {
  const t = await team();
  const p = await receive(t.cookies.porteiro, { unit: '5' });
  const url = `${API}/packages/${p.id}/picked-up-by`;
  const fix = (cookie: string, pickedUpBy: unknown, id = url) => env.call('POST', id, { cookie, body: { pickedUpBy } });
  assert.equal((await fix(t.cookies.sindico, 'Maria')).json!.error, 'nao_entregue', 'ainda aguardando');
  assert.equal((await deliver(t.cookies.porteiro, [p.id], 'Jao Sliva')).status, 201);
  assert.deepEqual([(await fix(t.cookies.porteiro, 'Maria')).status, (await fix(t.cookies.morador, 'Maria')).status], [403, 403]);
  assert.equal((await fix(t.cookies.sindico, '   ')).status, 422);
  assert.equal((await fix(t.cookies.sindico, 42)).status, 400);
  assert.equal((await fix(t.cookies.sindico, 'x'.repeat(401))).status, 400);
  const ok = await fix(t.cookies.subsindico, ' João  \u202eSilva ');
  assert.equal(ok.status, 200);
  assert.equal((ok.json!.package as Json).pickedUpBy, 'João Silva');
  const ev = await env.sql<{ action: string; detail: string; user_id: string }>("SELECT action, detail, user_id FROM package_events WHERE package_id = $1 AND action = 'reparo'", [p.id]);
  assert.deepEqual(ev, [{ action: 'reparo', detail: 'nome de quem retirou corrigido', user_id: t.ids.subsindico }]);
  assert.ok(!JSON.stringify(ev).includes('Sliva'));
  const corr = (await auditOf(t.condo, 'retirada-corrigida')).map((a) => a.meta);
  assert.deepEqual(corr, [{ packageId: p.id, previousSha256: createHash('sha256').update('Jao Sliva').digest('hex') }]);
  assert.ok(!JSON.stringify(corr).includes('Sliva'), 'o nome antigo nunca vai para a auditoria, só o hash');
  // A administração vê qual encomenda foi (e só isso: o hash não aparece).
  const seen = ((await get(t.cookies.sindico, '/audit')).json!.items as Json[]).find((i) => i.action === 'retirada-corrigida')!;
  assert.deepEqual(seen.meta, { packageId: p.id });
  assert.equal((await fix(t.cookies.sindico, 'Maria', `${API}/packages/${randomUUID()}/picked-up-by`)).status, 404);
  // Depois de 30 dias da retirada não corrige mais.
  await env.sql("UPDATE packages SET delivered_at = now() - interval '31 days' WHERE id = $1", [p.id]);
  const late = await fix(t.cookies.sindico, 'Outro Nome');
  assert.deepEqual([late.status, late.json!.error], [422, 'prazo_correcao']);
});

test('isolamento: o condomínio A não lê nem altera ajustes, aptos, telefones, planilha nem retiradas do B', async () => {
  const a = await team();
  const b = await team();
  await put(b.cookies.sindico, '/condo/settings', { retentionDays: 60, autoLockMinutes: 20 });
  await put(b.cookies.sindico, '/units', { keys: ['|B1', '|B2'] });
  await put(b.cookies.sindico, '/contacts', { block: '', unit: 'B1', entries: [{ phone: '11911112222' }] });
  const bp = await receive(b.cookies.porteiro, { unit: 'B1', code: 'DO-B-1' });
  assert.equal((await deliver(b.cookies.porteiro, [bp.id], 'Pessoa B')).status, 201);
  await receive(b.cookies.porteiro, { unit: 'B2', code: 'DO-B-2' });

  const settings = (await get(a.cookies.sindico, '/condo/settings')).json!;
  assert.deepEqual([settings.retentionDays, settings.autoLockMinutes, settings.unitCount], [180, 5, 0]);
  assert.deepEqual((await get(a.cookies.porteiro, '/units')).json!.units, []);
  assert.deepEqual((await get(a.cookies.sindico, '/contacts')).json!.contacts, []);
  assert.equal((await post(a.cookies.porteiro, '/contacts/notice?unit=B2')).status, 404);
  assert.equal((await env.call('DELETE', `${API}/contacts?unit=B1`, { cookie: a.cookies.sindico })).status, 404);
  assert.equal((await env.call('POST', `${API}/packages/${bp.id}/picked-up-by`, { cookie: a.cookies.sindico, body: { pickedUpBy: 'Invasor' } })).status, 404);
  const csv = (await rawGet(`${API}/export/packages?days=30`, a.cookies.sindico)).text;
  assert.ok(!csv.includes('DO-B') && !csv.includes('Pessoa B'));
  // A grava a própria lista: a do B continua intacta.
  await put(a.cookies.sindico, '/units', { keys: ['|1'] });
  assert.equal(((await get(b.cookies.sindico, '/condo/settings')).json as Json).unitCount, 2);
  assert.equal(((await get(b.cookies.sindico, '/contacts')).json!.contacts as Json[]).length, 1);
  assert.equal((await env.sql<{ n: number }>('SELECT retention_days AS n FROM condos WHERE id = $1', [b.condo]))[0]!.n, 60);
});

test('sessão: com a lista ativa o porteiro ainda lê a lista, e a rota de lista de telefones continua fechada', async () => {
  const t = await team();
  await put(t.cookies.sindico, '/units', { keys: ['|1'] });
  assert.equal(((await get(t.cookies.porteiro, '/units')).json!.units as Json[]).length, 1);
  for (const path of ['/contacts', '/condo/settings', '/export/packages?days=1', '/reports/monthly?year=2026&month=1']) assert.equal((await get(t.cookies.porteiro, path)).status, 403, path);
  const roles: Role[] = ['morador'];
  for (const r of roles) assert.equal((await get(t.cookies[r], '/units')).status, 403);
});

test('Avisar: teto por hora por pessoa e por condomínio; quem passou do próprio teto não gasta o do condomínio', async () => {
  const e = await makeApi({ condoLimits: { noticesPerMinute: 1000, noticesPerHour: 3, noticesPerCondoHour: 5 } });
  try {
    const condo = await e.seedCondo();
    const cookies: string[] = [];
    for (let i = 0; i < 3; i++) cookies.push((await e.login((await e.seedUser(condo, { role: 'porteiro' })).username)).cookie);
    const [u0, u1, u2] = cookies as [string, string, string];
    const call = (c: string) => e.call('POST', `${API}/contacts/notice?unit=9`, { cookie: c });
    assert.deepEqual([(await call(u0)).status, (await call(u0)).status, (await call(u0)).status], [404, 404, 404]);
    // u0 passou de 3 por hora: 429 com Retry-After, e insistir não gasta o teto do condomínio (que está em 3 de 5).
    const over = await call(u0);
    assert.equal(over.status, 429);
    assert.ok(over.headers.get('retry-after'));
    for (let i = 0; i < 10; i++) assert.equal((await call(u0)).status, 429);
    // Os outros ainda têm 2 avisos do condomínio; o terceiro dos dois é barrado pelo teto do condomínio.
    assert.deepEqual([(await call(u1)).status, (await call(u2)).status], [404, 404]);
    assert.equal((await call(u1)).status, 429);
  } finally {
    await e.close();
  }
});

test('receber -> avisar -> desfazer fica registrado: evento aviso (sem telefone) e linha na auditoria com a encomenda', async () => {
  const t = await team();
  await put(t.cookies.sindico, '/contacts', { block: '', unit: '101', entries: [{ phone: '11987654321' }] });
  const p = await receive(t.cookies.porteiro, { unit: '101', code: 'AVD-0001' });
  const r = await post(t.cookies.porteiro, '/contacts/notice?unit=101');
  assert.equal(r.status, 200);
  assert.equal((await env.call('POST', `${API}/packages/${p.id}/undo`, { cookie: t.cookies.porteiro })).status, 200);
  // Depois de desfeita, não há mais o que avisar (não entrega o telefone).
  assert.equal((await post(t.cookies.porteiro, '/contacts/notice?unit=101')).status, 404);
  const ev = await env.sql<{ action: string; detail: string | null; user_id: string }>("SELECT action, detail, user_id FROM package_events WHERE package_id = $1 ORDER BY id", [p.id]);
  assert.deepEqual(ev.map((x) => x.action), ['recebido', 'aviso', 'cancelado']);
  assert.deepEqual([ev[1]!.detail, ev[1]!.user_id], [null, t.ids.porteiro]);
  const audits = await auditOf(t.condo, 'aviso-consultado');
  assert.deepEqual(audits.map((a) => a.meta), [{ packageId: p.id, count: 1, kind: 'arrival' }]);
  assert.equal(audits[0]!.actor_user_id, t.ids.porteiro);
  assert.ok(!JSON.stringify(await env.sql('SELECT * FROM audit_log WHERE condo_id = $1', [t.condo])).includes('987654321'));
  assert.ok(!JSON.stringify(ev).includes('987654321'));
});

test('aviso de retirada conta só a retirada recém-registrada, não tudo das últimas horas', async () => {
  const t = await team();
  const first = await receive(t.cookies.porteiro, { unit: '7', code: 'RET-AAAA' });
  assert.equal((await deliver(t.cookies.porteiro, [first.id])).status, 201);
  await env.sql("UPDATE packages SET delivered_at = now() - interval '1 hour' WHERE id = $1", [first.id]);
  const a = await receive(t.cookies.porteiro, { unit: '7', code: 'RET-BBBB' });
  const b = await receive(t.cookies.porteiro, { unit: '7', code: 'RET-CCCC' });
  assert.equal((await deliver(t.cookies.porteiro, [a.id, b.id])).status, 201);
  const r = (await post(t.cookies.porteiro, '/contacts/notice?unit=7&kind=pickup')).json as Json;
  assert.match(r.text as string, /^Portaria: 2 encomendas do Apto 7 retiradas em /);
});

test('planilha: período inválido não gasta a cota de 10 por hora', async () => {
  const t = await team();
  for (let i = 0; i < 12; i++) assert.equal((await rawGet(`${API}/export/packages?days=0`, t.cookies.sindico)).status, 400);
  assert.equal((await rawGet(`${API}/export/packages?days=7`, t.cookies.sindico)).status, 200);
});

test('planilha: nome que o servidor limpou continua neutralizado (fórmula, tab e arroba)', async () => {
  const t = await team();
  await receive(t.cookies.porteiro, { unit: '1', code: 'FRM-0001', recipientName: '  =1+1' });
  await receive(t.cookies.porteiro, { unit: '2', code: 'FRM-0002', recipientName: '\n=1+1' });
  await receive(t.cookies.porteiro, { unit: '3', code: 'FRM-0003', recipientName: '\t@x' });
  const csv = (await rawGet(`${API}/export/packages?days=1`, t.cookies.sindico)).text;
  assert.equal(csv.match(/;'=1\+1;/g)?.length, 2, csv);
  assert.ok(csv.includes(";'@x;"), csv);
  assert.ok(!/;[=+@-]/.test(csv), 'nenhuma célula começa com fórmula');
});

test('lista de aptos: os telefones dos aptos que saem da lista saem juntos, na mesma transação, e a contagem é auditada', async () => {
  const t = await team();
  await put(t.cookies.sindico, '/units', { keys: ['|101', '|102', '|103'] });
  for (const unit of ['101', '102', '103']) await put(t.cookies.sindico, '/contacts', { block: '', unit, entries: [{ phone: '11987654321' }] });
  const r = await put(t.cookies.sindico, '/units', { keys: ['|101', '|104'] });
  assert.deepEqual([r.json!.count, r.json!.added, r.json!.removed, r.json!.contactsRemoved], [2, 1, 2, 2]);
  assert.deepEqual(((await get(t.cookies.sindico, '/contacts')).json!.contacts as Json[]).map((c) => c.unit), ['101']);
  assert.deepEqual((await auditOf(t.condo, 'lista-aptos-alterada')).at(-1)!.meta, { count: 2, added: 1, removed: 2, contactsRemoved: 2 });
  // Desligar a lista também leva os telefones dos aptos que estavam nela.
  const off = await put(t.cookies.sindico, '/units', { keys: [] });
  assert.equal(off.json!.contactsRemoved, 1);
  assert.deepEqual((await get(t.cookies.sindico, '/contacts')).json!.contacts, []);
});

test('isolamento: A grava telefone no mesmo apto B1, ajustes e lê relatório, e o B não muda nem conta', async () => {
  const a = await team();
  const b = await team();
  await put(b.cookies.sindico, '/contacts', { block: '', unit: 'B1', entries: [{ phone: '11911112222' }] });
  await put(b.cookies.sindico, '/condo/settings', { retentionDays: 60, autoLockMinutes: 20 });
  await receive(b.cookies.porteiro, { unit: 'B1', code: 'ISO-B001' });
  const now = new Date();
  const q = `year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`;
  const reportB = (await get(b.cookies.sindico, `/reports/monthly?${q}`)).json;
  // A grava no mesmo apto e nos ajustes.
  assert.equal((await put(a.cookies.sindico, '/contacts', { block: '', unit: 'B1', entries: [{ phone: '11933334444' }] })).status, 200);
  assert.equal((await put(a.cookies.sindico, '/condo/settings', { retentionDays: 365, autoLockMinutes: 2 })).status, 200);
  await receive(a.cookies.porteiro, { unit: 'B1', code: 'ISO-A001' });
  await receive(a.cookies.porteiro, { unit: 'B1', code: 'ISO-A002' });
  assert.deepEqual(((await get(b.cookies.sindico, '/contacts')).json!.contacts as Json[]).map((c) => c.entries), [[{ phone: '11911112222' }]]);
  const sb = (await get(b.cookies.sindico, '/condo/settings')).json!;
  assert.deepEqual([sb.retentionDays, sb.autoLockMinutes], [60, 20]);
  assert.deepEqual((await get(b.cookies.sindico, `/reports/monthly?${q}`)).json, reportB, 'o relatório do B não conta as do A');
  assert.equal(((await get(a.cookies.sindico, `/reports/monthly?${q}`)).json as Json).received, 2);
  const na = (await post(a.cookies.porteiro, '/contacts/notice?unit=B1')).json as Json;
  assert.ok(na.links[0].href.includes('5511933334444') && !JSON.stringify(na).includes('11911112222'));
});

test('logs: PUT /contacts e /contacts/notice não deixam o número no log', async () => {
  const t = await team();
  const start = env.lines.length;
  await put(t.cookies.sindico, '/contacts', { block: '', unit: '101', entries: [{ phone: '(11) 98765-4321', label: 'Mãe' }] });
  await receive(t.cookies.porteiro, { unit: '101', code: 'LOG-0001' });
  await post(t.cookies.porteiro, '/contacts/notice?unit=101');
  await put(t.cookies.sindico, '/contacts', { block: '', unit: '101', entries: [{ phone: '123' }] });
  const logged = env.lines.slice(start).join('\n');
  assert.ok(logged.includes('PUT /api/v1/contacts') && logged.includes('POST /api/v1/contacts/notice'));
  assert.ok(!/987654321|98765|4321|Mãe/.test(logged), logged);
});

test('relatório mensal: 02:30 UTC do dia 1º ainda é o mês anterior no fuso do condomínio (-03:00)', async () => {
  const t = await team();
  const p = await receive(t.cookies.porteiro, { unit: '1', code: 'FUS-0001' });
  await env.sql("UPDATE packages SET received_at = '2026-03-01T02:30:00Z' WHERE id = $1", [p.id]);
  const fev = (await get(t.cookies.sindico, '/reports/monthly?year=2026&month=2')).json!;
  const mar = (await get(t.cookies.sindico, '/reports/monthly?year=2026&month=3')).json!;
  assert.deepEqual([fev.received, mar.received], [1, 0]);
  await env.sql("UPDATE packages SET received_at = '2026-03-01T03:00:00Z' WHERE id = $1", [p.id]);
  assert.deepEqual([(await get(t.cookies.sindico, '/reports/monthly?year=2026&month=2')).json!.received, (await get(t.cookies.sindico, '/reports/monthly?year=2026&month=3')).json!.received], [0, 1]);
});
