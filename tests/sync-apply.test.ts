import { describe, expect, it } from 'vitest';
import { parseEnvelope } from '../src/domain/sync-envelope';
import { decideAudit, decidePackage, decideSignature, type ApplyEnv } from '../src/domain/sync-apply';
import { normalizeCondoFields } from '../src/domain/sync-normalize';
import { SYNC_MIN_PIN_LENGTH, syncPinProblem } from '../src/domain/sync-pin';
import { parseUnitList } from '../src/domain/unit-list';
import { suspensionText } from '../src/domain/sync-status';
import { fingerprint } from '../src/db/sync-store';
import type { PackageRecord } from '../src/domain/types';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const DAY = 86_400_000;
const ago = (d: number): string => new Date(NOW.getTime() - d * DAY).toISOString();
const env = (packages: ApplyEnv['packages'] = []): ApplyEnv => ({ now: NOW, retentionDays: 180, ownDeviceId: '22222222-2222-4222-8222-222222222222', packages });
const SID = '33333333-3333-4333-8333-333333333333';

const pkg = (over: Partial<PackageRecord> = {}): PackageRecord => ({
  id: '11111111-1111-4111-8111-111111111111',
  code: 'ABC1234',
  carrier: 'correios',
  block: '',
  unit: '101',
  recipientName: 'Ana',
  status: 'aguardando',
  receivedAt: ago(1),
  receivedBy: 'P',
  events: [{ at: ago(1), by: 'P', action: 'recebido' }],
  ...over,
});
const closed = (d: number, over: Partial<PackageRecord> = {}): PackageRecord =>
  pkg({
    status: 'cancelado',
    deliveredAt: ago(d),
    deliveredBy: 'P',
    closedReason: 'x',
    receivedAt: ago(d + 1),
    events: [{ at: ago(d + 1), by: 'P', action: 'recebido' }, { at: ago(d), by: 'P', action: 'cancelado' }],
    ...over,
  });

describe('decidePackage sem cópia local', () => {
  it('baixa vencida pelas próprias datas não é adotada: suspeita, sem gravar', () => {
    const d = decidePackage({ id: pkg().id, remote: closed(400), purged: false, env: env() });
    expect(d.op).toBe('none');
    expect(d.suspicious).toBe(1);
  });
  it('baixa dentro do prazo e encomenda aguardando entram normalmente', () => {
    expect(decidePackage({ id: pkg().id, remote: closed(10), purged: false, env: env() }).op).toBe('put');
    expect(decidePackage({ id: pkg().id, remote: pkg(), purged: false, env: env() }).op).toBe('put');
  });
});

describe('decideAudit sem cópia local', () => {
  const ev = (d: number) => ({ type: 'device-added', at: ago(d), by: 'P', deviceLabel: 'A1' });
  it('auditoria vencida (mais de 365 dias) não é adotada: suspeita', () => {
    const d = decideAudit({ id: SID, local: undefined, remote: ev(400), purged: false, env: env() });
    expect(d).toMatchObject({ op: 'none', suspicious: 1 });
  });
  it('auditoria dentro do prazo é adotada', () => {
    expect(decideAudit({ id: SID, local: undefined, remote: ev(10), purged: false, env: env() }).op).toBe('put');
  });
});

describe('decideSignature', () => {
  const png = (n: string) => ({ png: n, sha256: n.repeat(4) });
  it('PNG local legível sempre vence: o remoto divergente vai para a quarentena e o local volta ao servidor', () => {
    const d = decideSignature({ id: SID, local: png('a'), remote: png('b'), expectedHash: 'bbbb', purged: false, env: env() });
    expect(d.op).toBe('none');
    expect(d.dirty).toBe(true);
    expect(d.quarantine).toEqual(png('b'));
    expect(d.suspicious).toBe(1);
  });
  it('igual: nada a fazer', () => {
    expect(decideSignature({ id: SID, local: png('a'), remote: png('a'), purged: false, env: env() })).toMatchObject({ op: 'none', dirty: false, suspicious: 0 });
  });
  it('sem cópia local: seenAt é a data da encomenda local que a cita, não agora', () => {
    const p = closed(90, { signatureId: SID });
    const d = decideSignature({ id: SID, remote: png('a'), purged: false, env: env([{ record: p }]) });
    expect(d.op).toBe('put');
    expect(d.seenAt).toBe(p.deliveredAt);
  });
  it('sem encomenda que a cite, vale o instante atual', () => {
    expect(decideSignature({ id: SID, remote: png('a'), purged: false, env: env() }).seenAt).toBe(NOW.toISOString());
  });
  it('hash diferente do declarado pela encomenda vai para a quarentena', () => {
    const d = decideSignature({ id: SID, remote: png('a'), expectedHash: 'zzzz', purged: false, env: env() });
    expect(d.op).toBe('none');
    expect(d.quarantine).toBeDefined();
  });
});

describe('ajustes e PIN', () => {
  it('lista de 1500 apartamentos cabe em um envelope de ajustes (16 KiB)', () => {
    const text = Array.from({ length: 1500 }, (_, i) => `A-${1000 + i}`).join('\n');
    const { keys } = parseUnitList(text);
    expect(keys).toHaveLength(1500);
    const unitList = normalizeCondoFields({ retentionDays: 180, autoLockMinutes: 5, unitList: [...keys].reverse() }).unitList!;
    expect(unitList).toEqual([...keys].sort()); // canônica: ordenada
    const json = JSON.stringify({ v: 1, kind: 'condo-settings', id: 'condo-settings', deviceId: '22222222-2222-4222-8222-222222222222', body: { retentionDays: 180, autoLockMinutes: 5, unitList, updatedAt: NOW.toISOString() } });
    expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(16 * 1024 - 4);
    expect(parseEnvelope(json).ok).toBe(true);
    // omitida quando vazia
    expect('unitList' in normalizeCondoFields({ retentionDays: 180, autoLockMinutes: 5, unitList: [] })).toBe(false);
  });

  it('PIN curto não serve para sincronizar', () => {
    expect(SYNC_MIN_PIN_LENGTH).toBe(8);
    expect(syncPinProblem('1234567')).toMatch(/8 ou mais/);
    expect(syncPinProblem('12345678')).toBeNull();
  });
});

describe('impressão do conteúdo enviado', () => {
  it('é HMAC com a chave de ids: depende da chave e não é o SHA-256 simples', async () => {
    const k1 = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const k2 = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const a = await fingerprint(k1, { x: 1 });
    expect(a).toBe(await fingerprint(k1, { x: 1 }));
    expect(a).not.toBe(await fingerprint(k2, { x: 1 }));
    expect(a).not.toBe(await fingerprint(k1, { x: 2 }));
    const plain = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('{"x":1}'))).toString('hex').slice(0, 24);
    expect(a).not.toBe(plain);
  });
});

describe('textos de suspensão', () => {
  it('key_mismatch com epoch novo avisa e não oferece parear', () => {
    const t = suspensionText({ reason: 'key-mismatch-epoch', since: NOW.toISOString() });
    expect(t).toMatch(/troca de chave/);
    expect(t.toLowerCase()).not.toMatch(/parear|pareamento/);
  });
});
