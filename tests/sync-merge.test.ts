import { describe, expect, it } from 'vitest';
import {
  hasConflictingClosures,
  mergePackageDetailed,
  mergeCondoSettings,
  mergeContact,
  mergeImmutable,
  mergeSignature,
  type SignatureVersion,
  mergePackage,
  type SyncedCondoSettings,
  type SyncedContact,
} from '../src/domain/merge';
import { toBase64Url } from '../src/domain/base64url';
import { canonicalJson } from '../src/domain/canonical';
import { checkedMergePackage } from '../src/domain/merge-checked';
import type { PackageEvent, PackageRecord } from '../src/domain/types';

/** PRNG determinístico (mulberry32) para os testes de propriedade. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const iso = (min: number): string => new Date(Date.UTC(2026, 5, 1, 12, min)).toISOString();
const hx = (id: string): string => 'a'.repeat(52) + id.slice(-12);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** PNG 1x1 real (67 bytes). */
const PNG_1X1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==')
    .split('')
    .map((c) => c.charCodeAt(0)),
);

const BASE: PackageRecord = {
  id: uuid(1),
  code: 'ABC123',
  carrier: 'outra',
  block: 'A',
  unit: '302',
  recipientName: 'Maria',
  status: 'aguardando',
  receivedAt: iso(0),
  receivedBy: 'Ana',
  events: [{ at: iso(0), by: 'Ana', action: 'recebido' }],
};

/** Operações determinísticas por índice. Há empates reais: mesmo at/by com detail e apto diferentes. */
function unitOp(i: number): { event: PackageEvent; block: string; unit: string } {
  const block = i % 2 ? 'B' : 'C';
  const unit = String(100 + i);
  const tie = i >= 4; // 4 e 5: mesmo at e by, só o detail muda
  return {
    event: { at: iso(tie ? 20 : 10 + i), by: tie || i % 2 ? 'Ana' : 'Bia', action: 'apto_alterado', detail: `x → ${block}${unit}` },
    block,
    unit,
  };
}
/** Baixas com datas iguais entre si: status/closedReason/assinatura/quem retirou decidem. */
function closeOp(j: number): Partial<PackageRecord> & { event: PackageEvent } {
  const at = iso(100 + (j % 2) * 5);
  const kind = (['entregue', 'devolvido', 'cancelado', 'entregue'] as const)[j % 4]!;
  const by = j % 3 === 0 ? 'Ana' : 'Bia';
  if (kind === 'entregue') {
    return {
      status: 'entregue', deliveredAt: at, deliveredBy: by, pickedUpBy: `Pessoa ${j % 3}`, signatureId: uuid(500 + (j % 5)), signatureHashes: { [uuid(500 + (j % 5))]: hx(uuid(500 + (j % 5))) },
      event: { at, by, action: 'entregue', detail: `Retirado por Pessoa ${j % 3}` },
    };
  }
  return {
    status: kind, deliveredAt: at, deliveredBy: by, closedReason: `motivo ${j % 2}`,
    event: { at, by, action: kind, detail: `motivo ${j % 2}` },
  };
}

function randomVersion(r: () => number): PackageRecord {
  // imutáveis e receivedAt variando
  const v = Math.floor(r() * 4);
  const receivedAt = v === 3 ? iso(1) : iso(0);
  const code = v === 1 ? 'ABD123' : 'ABC123';
  const name = v === 2 ? 'Mario' : 'Maria';
  let p: PackageRecord = {
    ...BASE, code, recipientName: name, receivedAt, events: [{ at: receivedAt, by: 'Ana', action: 'recebido' }],
  };
  const units = [0, 1, 2, 3, 4, 5].filter(() => r() < 0.35);
  const ops = units.map((i) => unitOp(i)).sort((a, b) => (a.event.at < b.event.at ? -1 : a.event.at > b.event.at ? 1 : 0));
  // o apto vigente é o do último evento por (at, by, detail), como no merge
  let last: (typeof ops)[number] | null = null;
  for (const o of ops) {
    p = { ...p, events: [...p.events, o.event] };
    if (last === null || (o.event.at + o.event.by + o.event.detail! > last.event.at + last.event.by + last.event.detail!)) last = o;
  }
  if (last) p = { ...p, block: last.block, unit: last.unit };
  if (r() < 0.6) {
    const { event, ...fields } = closeOp(Math.floor(r() * 8));
    p = { ...p, ...fields, events: [...p.events, event] };
  }
  if (r() < 0.3) {
    const extra = [0, 1, 2].filter(() => r() < 0.5).map((k) => uuid(600 + k)).filter((s) => s !== p.signatureId);
    if (extra.length) p = { ...p, extraSignatureIds: extra, signatureHashes: { ...(p.signatureHashes ?? {}), ...Object.fromEntries(extra.map((e) => [e, hx(e)])) } };
  }
  const byEvent = (x: PackageEvent, y: PackageEvent): number =>
    x.at.localeCompare(y.at) || x.by.localeCompare(y.by) || x.action.localeCompare(y.action) || (x.detail ?? '').localeCompare(y.detail ?? '');
  return { ...p, events: [...p.events].sort(byEvent) };
}

const closedPkg = (j: number): PackageRecord => {
  const { event, ...f } = closeOp(j);
  return { ...BASE, ...f, events: [...BASE.events, event] } as PackageRecord;
};

const N = 400;

describe('mergePackage (propriedades, semente fixa)', () => {
  it('comutativo, idempotente e associativo', () => {
    const r = rng(42);
    for (let i = 0; i < N; i++) {
      const a = randomVersion(r);
      const b = randomVersion(r);
      const c = randomVersion(r);
      expect(mergePackage(a, b)).toEqual(mergePackage(b, a));
      expect(mergePackage(a, a)).toEqual(a);
      expect(mergePackage(mergePackage(a, b), b)).toEqual(mergePackage(a, b));
      expect(mergePackage(mergePackage(a, b), c)).toEqual(mergePackage(a, mergePackage(b, c)));
    }
  });

  it('monotônico: novo nunca regride diante de um estado antigo (servidor reenviando versão velha)', () => {
    const r = rng(7);
    for (let i = 0; i < N; i++) {
      const old = randomVersion(r);
      const novo = mergePackage(old, randomVersion(r));
      expect(mergePackage(novo, old)).toEqual(novo);
      expect(mergePackage(old, novo)).toEqual(novo);
      // eventos só crescem
      const keys = new Set(novo.events.map((e) => JSON.stringify(e)));
      // (o evento "recebido" de imutáveis perdedores é descartado de propósito)
      for (const e of old.events.filter((x) => x.action !== 'recebido')) expect(keys.has(JSON.stringify(e))).toBe(true);
      // baixado nunca volta a aguardando
      if (old.status !== 'aguardando') expect(novo.status).not.toBe('aguardando');
    }
  });

  it('baixa vence aguardando e a trilha é a união ordenada', () => {
    const pending = { ...BASE };
    const { event, ...f } = closeOp(0);
    const closed: PackageRecord = { ...BASE, ...f, events: [...BASE.events, event] } as PackageRecord;
    const m = mergePackage(pending, closed);
    expect(m.status).toBe('entregue');
    expect(m.events).toHaveLength(2);
  });

  it('duas baixas: entregue vence; entre entregues o menor deliveredAt; assinatura perdedora vai para extraSignatureIds', () => {
    const mk = (j: number, at: string, sig?: string): PackageRecord => {
      const c = closeOp(0);
      void c;
      return {
        ...BASE, status: 'entregue', deliveredAt: at, deliveredBy: 'Ana', pickedUpBy: `P${j}`,
        ...(sig ? { signatureId: sig } : {}),
        events: [...BASE.events, { at, by: 'Ana', action: 'entregue', detail: `P${j}` }],
      };
    };
    const a = mk(1, iso(50), uuid(11));
    const b = mk(2, iso(40), uuid(12));
    const m = mergePackage(a, b);
    expect(m.signatureId).toBe(uuid(12));
    expect(m.pickedUpBy).toBe('P2');
    expect(m.extraSignatureIds).toEqual([uuid(11)]);
    const dev: PackageRecord = { ...BASE, status: 'devolvido', deliveredAt: iso(1), deliveredBy: 'X', closedReason: 'r', events: BASE.events };
    expect(mergePackage(dev, a).status).toBe('entregue');
    // empate de deliveredAt: menor signatureId
    const t = mergePackage(mk(1, iso(50), uuid(21)), mk(2, iso(50), uuid(20)));
    expect(t.signatureId).toBe(uuid(20));
    expect(t.extraSignatureIds).toEqual([uuid(21)]);
  });

  it('bloco/apto vêm do apto_alterado mais recente; imutáveis da versão mais antiga', () => {
    const u1 = unitOp(0);
    const u2 = unitOp(1);
    const a: PackageRecord = { ...BASE, block: u1.block, unit: u1.unit, events: [...BASE.events, u1.event] };
    const b: PackageRecord = { ...BASE, block: u2.block, unit: u2.unit, events: [...BASE.events, u2.event] };
    expect(mergePackage(a, b)).toMatchObject({ block: u2.block, unit: u2.unit });
    const later: PackageRecord = { ...BASE, receivedAt: iso(5), recipientName: 'Outra' };
    expect(mergePackage(BASE, later).recipientName).toBe('Maria');
    expect(mergePackage(later, BASE).recipientName).toBe('Maria');
  });

  it('recusa ids diferentes', () => {
    expect(() => mergePackage(BASE, { ...BASE, id: uuid(2) })).toThrow();
  });
});

const C = (updatedAt: string, deviceId: string, phone: string): SyncedContact => ({
  block: 'A', unit: '302', entries: [{ phone }], updatedAt, deviceId,
});

describe('mergeContact e mergeCondoSettings (LWW)', () => {
  it('propriedades e não regressão', () => {
    const r = rng(99);
    const gen = (): SyncedContact =>
      C(iso(Math.floor(r() * 5)), pick(r, [uuid(1), uuid(2)]), pick(r, ['11999990000', '11999990001']));
    for (let i = 0; i < N; i++) {
      const a = gen(), b = gen(), c = gen();
      expect(mergeContact(a, b)).toEqual(mergeContact(b, a));
      expect(mergeContact(a, a)).toEqual(a);
      expect(mergeContact(mergeContact(a, b), c)).toEqual(mergeContact(a, mergeContact(b, c)));
      const novo = mergeContact(a, b);
      expect(mergeContact(novo, a)).toEqual(novo);
    }
  });

  it('versão antiga reenviada pelo servidor não regride; exclusão lógica vence se mais nova', () => {
    const novo = C(iso(10), uuid(1), '11999990000');
    const velho = C(iso(5), uuid(2), '11999990001');
    expect(mergeContact(novo, velho)).toEqual(novo);
    expect(mergeContact(velho, novo)).toEqual(novo);
    const del: SyncedContact = { block: 'A', unit: '302', entries: [], updatedAt: iso(20), deleted: true, deviceId: uuid(2) };
    expect(mergeContact(novo, del).deleted).toBe(true);
    expect(mergeContact(del, novo).deleted).toBe(true);
    expect(() => mergeContact(novo, { ...novo, unit: '303' })).toThrow();
  });

  it('ajustes: LWW por (updatedAt, deviceId) e versão velha não regride', () => {
    const s = (t: string, d: string, days: number): SyncedCondoSettings => ({ retentionDays: days, autoLockMinutes: 5, updatedAt: t, deviceId: d });
    const novo = s(iso(9), uuid(1), 90);
    const velho = s(iso(3), uuid(2), 180);
    expect(mergeCondoSettings(novo, velho)).toEqual(novo);
    expect(mergeCondoSettings(velho, novo)).toEqual(novo);
    expect(mergeCondoSettings(s(iso(9), uuid(1), 60), s(iso(9), uuid(2), 70)).deviceId).toBe(uuid(2));
    expect(mergeCondoSettings(novo, novo)).toEqual(novo);
  });
});

describe('mergeImmutable e mergeSignature', () => {
  const png1x1 = toBase64Url(PNG_1X1);
  const good: SignatureVersion = { png: png1x1, sha256: 'a'.repeat(64) };
  const other: SignatureVersion = { png: toBase64Url(Uint8Array.from([...PNG_1X1, 0])), sha256: 'b'.repeat(64) };
  it('iguais: sem divergência e sem perdedora', () => {
    expect(mergeImmutable({ png: 'a' }, { png: 'a' })).toEqual({ winner: { png: 'a' }, divergent: false });
    expect(mergeSignature(good, { ...good })).toEqual({ winner: good, divergent: false });
  });
  it('assinatura divergente: a LOCAL vale sempre, com as duas marcadas e a incoming em quarentena (em qualquer hash)', () => {
    expect(mergeSignature(other, good)).toEqual({ winner: other, loser: good, divergent: true });
    expect(mergeSignature(good, other)).toEqual({ winner: good, loser: other, divergent: true });
  });
  it('auditoria: vale a local + divergente (sem menor canonicalJson)', () => {
    expect(mergeImmutable({ png: 'b' }, { png: 'a' })).toEqual({ winner: { png: 'b' }, loser: { png: 'a' }, divergent: true });
  });
  it('sem divergência é comutativo e idempotente (propriedade)', () => {
    const rr = rng(5);
    for (let i = 0; i < N; i++) {
      const a = { png: pick(rr, ['a', 'b']) }, b = { png: pick(rr, ['a', 'b']) };
      if (canonicalJson(a) === canonicalJson(b)) {
        expect(mergeImmutable(a, b)).toEqual(mergeImmutable(b, a));
      }
      expect(mergeImmutable(a, a).divergent).toBe(false);
    }
  });
});

describe('divergência de imutáveis e baixas conflitantes', () => {
  it('mergePackageDetailed sinaliza imutáveis diferentes, nunca em silêncio', () => {
    const other = { ...BASE, code: 'XYZ999' };
    expect(mergePackageDetailed(BASE, other).immutablesDiverge).toBe(true);
    expect(mergePackageDetailed(BASE, BASE).immutablesDiverge).toBe(false);
  });
  it('mais de uma baixa distinta é sinalizada mesmo sem assinatura extra', () => {
    const dev = closedPkg(1);
    const can = closedPkg(2);
    const m = mergePackage(dev, can);
    expect(m.extraSignatureIds).toBeUndefined();
    expect(hasConflictingClosures(m)).toBe(true);
    expect(hasConflictingClosures(dev)).toBe(false);
  });
});

describe('checkedMergePackage', () => {
  const legit = (): PackageRecord => ({ ...BASE, code: 'ABC123' });
  it('resultado que estoura o limite de eventos mantém o local, marca suspeito e reenvia o local', () => {
    const mk = (p: string): PackageRecord => ({
      ...legit(),
      events: [BASE.events[0]!, ...Array.from({ length: 99 }, (_, i) => ({ at: iso(10), by: `${p}${i}`, action: 'apto_alterado' as const }))],
    });
    const local = mk('a');
    const r = checkedMergePackage(local, mk('b'));
    expect(r).toMatchObject({ dirty: true, suspicious: true }); // o local legítimo é reenviado
    expect(r.value).toBe(local);
  });
  it('imutáveis divergentes com cópia local: o local fica (imutáveis e recebido), suspeito e dirty', () => {
    const other: PackageRecord = { ...BASE, code: 'XYZ999', recipientName: 'Fulano', receivedAt: iso(-5), receivedBy: 'Outro', events: [{ at: iso(-5), by: 'Outro', action: 'recebido' }] };
    const r = checkedMergePackage(BASE, other);
    expect(r).toMatchObject({ suspicious: true, dirty: true });
    expect(r.value).toMatchObject({ code: 'ABC123', recipientName: 'Maria', receivedAt: iso(0), receivedBy: 'Ana' });
    expect(r.value.events).toEqual(BASE.events);
  });
  it('imutáveis divergentes: o resto (baixa, eventos) ainda é unido', () => {
    const other: PackageRecord = { ...closedPkg(0), code: 'XYZ999' };
    const r = checkedMergePackage(BASE, other);
    expect(r.value.status).toBe('entregue');
    expect(r.value.code).toBe('ABC123');
    expect(r.suspicious).toBe(true);
  });
  it('hash de assinatura local é imutável: remoto com outro hash é suspeito e o local fica', () => {
    const local = closedPkg(0);
    const sid = local.signatureId!;
    const evil = { ...local, signatureHashes: { [sid]: '0'.repeat(63) + '1' } };
    const r = checkedMergePackage(local, evil);
    expect(r.value.signatureHashes).toEqual(local.signatureHashes);
    expect(r).toMatchObject({ suspicious: true, dirty: true });
    // sem divergência: nada suspeito
    expect(checkedMergePackage(local, local)).toMatchObject({ suspicious: false, dirty: false });
  });
  it('merge legítimo: dirty quando o resultado difere do remoto', () => {
    const remote = BASE;
    const local = closedPkg(0);
    const r = checkedMergePackage(local, remote);
    expect(r).toMatchObject({ dirty: true, suspicious: false });
    expect(r.value.status).toBe('entregue');
    const same = checkedMergePackage(local, local);
    expect(same.value).toEqual(local);
    expect(same.dirty).toBe(false);
  });
});

describe('assinatura monotônica (reparo)', () => {
  const REPARO = 'assinatura perdida (reparo)';
  const signed = (): PackageRecord => closedPkg(0);
  const repaired = (): PackageRecord => {
    const s = closedPkg(0);
    const { signatureId, signatureHashes, ...rest } = s;
    void signatureId; void signatureHashes;
    return { ...rest, events: [...rest.events, { at: iso(300), by: 'Ana', action: 'reparo', detail: REPARO }] };
  };
  it('versão reparada nunca derruba a referência existente (comutativo)', () => {
    const a = repaired(), b = signed();
    const m1 = mergePackage(a, b), m2 = mergePackage(b, a);
    expect(m1).toEqual(m2);
    expect(m1.signatureId).toBe(b.signatureId);
    expect(m1.signatureHashes).toEqual(b.signatureHashes);
    expect(m1.events.some((e) => e.action === 'reparo')).toBe(true);
    expect(checkedMergePackage(a, b).value.signatureId).toBe(b.signatureId);
    expect(checkedMergePackage(b, a).suspicious).toBe(true); // reparo chegando com vencedora assinada
    expect(checkedMergePackage(a, b).suspicious).toBe(false); // a assinatura legítima chegando ao reparado
  });
  it('reparada com data de baixa anterior também não derruba a assinatura', () => {
    const early = { ...repaired(), deliveredAt: iso(50), events: repaired().events.map((e) => (e.action === 'entregue' ? { ...e, at: iso(50) } : e)) };
    expect(mergePackage(early, signed()).signatureId).toBe(signed().signatureId);
    expect(mergePackage(signed(), early).signatureId).toBe(signed().signatureId);
  });
  it('propriedades com versões reparadas', () => {
    const r = rng(11);
    for (let i = 0; i < N; i++) {
      const v = (): PackageRecord => (r() < 0.4 ? { ...repaired(), deliveredAt: pick(r, [iso(100), iso(105)]) } : randomVersion(r));
      const a = v(), b = v(), c = v();
      expect(mergePackage(a, b)).toEqual(mergePackage(b, a));
      expect(mergePackage(mergePackage(a, b), c)).toEqual(mergePackage(a, mergePackage(b, c)));
      expect(mergePackage(a, a)).toEqual(a);
      const m = mergePackage(a, b);
      if (a.signatureId || b.signatureId) expect(m.signatureId).toBeDefined();
    }
  });
});

describe('reparo: suspeita e indicador "assinatura perdida"', () => {
  const REPARO = 'assinatura perdida (reparo)';
  const rep = (base: PackageRecord): PackageRecord => {
    const { signatureId, signatureHashes, ...rest } = base;
    void signatureId; void signatureHashes;
    return { ...rest, events: [...rest.events, { at: iso(300), by: 'Ana', action: 'reparo', detail: REPARO }] };
  };
  it('reparo chegando com vencedora assinada: suspeito, e sem indicador de assinatura perdida', () => {
    const signed = closedPkg(0);
    const r = checkedMergePackage(signed, rep(signed));
    expect(r.value.signatureId).toBe(signed.signatureId);
    expect(r).toMatchObject({ suspicious: true, signatureLost: false });
  });
  it('reparada vencendo uma baixa de outro status: suspeito; indicador ligado só se realmente sem assinatura', () => {
    const dev = closedPkg(1); // devolvido
    const r = checkedMergePackage(dev, rep(closedPkg(0)));
    expect(r.value.status).toBe('entregue');
    expect(r.value.signatureId).toBeUndefined();
    expect(r).toMatchObject({ suspicious: true, signatureLost: true });
  });
  it('reparo legítimo local (sem conflito): indicador ligado, sem suspeita', () => {
    const only = rep(closedPkg(0));
    expect(checkedMergePackage(only, only)).toMatchObject({ suspicious: false, signatureLost: true });
    expect(checkedMergePackage(closedPkg(0), closedPkg(0)).signatureLost).toBe(false);
  });
});
