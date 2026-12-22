import { describe, expect, it } from 'vitest';
import { parsePackage } from '../src/domain/package-parse';
import { UserError } from '../src/errors';

const AT = '2026-01-10T12:00:00.000Z';

const waiting = () => ({
  id: 'p1',
  code: 'ML1',
  carrier: 'mercado_livre',
  block: '',
  unit: '302',
  recipientName: 'Maria',
  status: 'aguardando',
  receivedAt: AT,
  receivedBy: 'Ana',
  events: [{ at: AT, by: 'Ana', action: 'recebido' }],
});

const delivered = () => ({
  ...waiting(),
  status: 'entregue',
  deliveredAt: AT,
  deliveredBy: 'Ana',
  pickedUpBy: 'João',
  signatureId: 's1',
  events: [
    { at: AT, by: 'Ana', action: 'recebido' },
    { at: AT, by: 'Ana', action: 'entregue', detail: 'Retirado por João' },
  ],
});

describe('parsePackage', () => {
  it('aceita encomenda aguardando', () => {
    expect(parsePackage(waiting())).toEqual(waiting());
  });

  it('aceita encomenda entregue e devolvida', () => {
    expect(parsePackage(delivered())).toEqual(delivered());
    const closed = { ...waiting(), status: 'devolvido', deliveredAt: AT, deliveredBy: 'Ana', closedReason: 'Recusada' };
    expect(parsePackage(closed)).toEqual(closed);
  });

  it('descarta campos desconhecidos', () => {
    expect(parsePackage({ ...waiting(), extra: 1 })).toEqual(waiting());
  });

  it.each([null, undefined, 'x', 5, [], [waiting()]])('recusa valor que não é objeto: %j', (v) => {
    expect(() => parsePackage(v)).toThrow(UserError);
  });

  const without = (field: string) => {
    const o: Record<string, unknown> = waiting();
    delete o[field];
    return o;
  };

  it.each(['id', 'code', 'carrier', 'unit', 'block', 'recipientName', 'status', 'receivedAt', 'receivedBy', 'events'])(
    'recusa sem o campo obrigatório %s',
    (field) => {
      expect(() => parsePackage(without(field))).toThrow(UserError);
    },
  );

  it.each([
    ['id', 7],
    ['id', ''],
    ['code', ''],
    ['code', null],
    ['carrier', 'sedex'],
    ['unit', ''],
    ['block', 1],
    ['recipientName', {}],
    ['status', 'perdido'],
    ['receivedAt', 'ontem'],
    ['receivedAt', 123],
    ['receivedBy', null],
    ['events', {}],
    ['deliveredBy', 3],
    ['closedReason', 3],
  ])('recusa %s inválido: %j', (field, value) => {
    expect(() => parsePackage({ ...waiting(), [field]: value })).toThrow(UserError);
  });

  it.each([
    ['deliveredAt', 5],
    ['deliveredAt', 'x'],
    ['pickedUpBy', 5],
    ['signatureId', 5],
  ])('recusa opcional %s com tipo errado em encomenda entregue: %j', (field, value) => {
    expect(() => parsePackage({ ...delivered(), [field]: value })).toThrow(UserError);
  });

  it('recusa aguardando com dados de entrega', () => {
    expect(() => parsePackage({ ...waiting(), deliveredAt: AT })).toThrow(UserError);
    expect(() => parsePackage({ ...waiting(), signatureId: 's1' })).toThrow(UserError);
  });

  it('recusa baixada sem deliveredAt e entregue sem pickedUpBy', () => {
    const { deliveredAt: _a, ...noDate } = delivered();
    expect(() => parsePackage(noDate)).toThrow(UserError);
    const { pickedUpBy: _b, ...noPicker } = delivered();
    expect(() => parsePackage(noPicker)).toThrow(UserError);
  });

  it.each([
    ['evento não objeto', ['x']],
    ['evento nulo', [null]],
    ['at ausente', [{ by: 'Ana', action: 'recebido' }]],
    ['by inválido', [{ at: AT, by: 1, action: 'recebido' }]],
    ['action inválida', [{ at: AT, by: 'Ana', action: 'apagado' }]],
    ['detail inválido', [{ at: AT, by: 'Ana', action: 'recebido', detail: 2 }]],
  ])('recusa events com %s', (_nome, events) => {
    expect(() => parsePackage({ ...waiting(), events })).toThrow(UserError);
  });
});
