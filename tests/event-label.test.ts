import { describe, expect, it } from 'vitest';
import { EVENT_LABEL } from '../src/domain/event-label';
import type { EventAction } from '../src/domain/types';

// Se uma ação nova entrar em EventAction, o typecheck quebra aqui até ela ser listada.
const ACTIONS: Record<EventAction, true> = {
  recebido: true,
  apto_alterado: true,
  entregue: true,
  devolvido: true,
  cancelado: true,
  reparo: true,
  aviso: true,
};

describe('EVENT_LABEL', () => {
  it('tem rótulo legível para toda ação', () => {
    for (const action of Object.keys(ACTIONS) as EventAction[]) {
      const label = EVENT_LABEL[action];
      expect(label, action).toBeTruthy();
      expect(label, action).not.toContain('_');
      expect(label[0]).toBe(label[0]!.toUpperCase());
    }
    expect(Object.keys(EVENT_LABEL).sort()).toEqual(Object.keys(ACTIONS).sort());
  });
});
