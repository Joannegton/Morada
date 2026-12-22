import { describe, expect, it } from 'vitest';
import {
  canDiscard,
  classifyPostFailure,
  classifyStatusFailure,
  isCliCodeFormat,
  isPostedAt,
  isRotationId,
  parseRotationReply,
  parseSealedRotation,
  proofKind,
  proofLabel,
  rotationStep,
  type RotationEvent,
  type RotationPhase,
} from '../src/domain/rotation';
import { expectsAuditPair } from '../src/domain/security';
import { statusText, type SyncStatus } from '../src/domain/sync-status';
import { ROTATION_PENDING_TEXT } from '../src/domain/rotation';

const UUID = '11111111-1111-4111-8111-111111111111';
const sealed = { condoId: UUID, code: 'ABCD-ABCD-ABCD-ABCD-ABCD-ABCD-ABCD', authHash: 'A'.repeat(43), blob: 'QUJD'.repeat(20), hadRecovery: true };

describe('rotação: classificação das falhas', () => {
  it('POST: sem resposta e 5xx são dúvida; recovery_auth_required pede o código; o resto é recusa', () => {
    expect(classifyPostFailure(null)).toBe('uncertain');
    expect(classifyPostFailure({ status: 500, code: 'x' })).toBe('uncertain');
    expect(classifyPostFailure({ status: 503, code: 'x' })).toBe('uncertain');
    expect(classifyPostFailure({ status: 403, code: 'recovery_auth_required' })).toBe('need-code');
    expect(classifyPostFailure({ status: 403, code: 'other' })).toBe('refused');
    expect(classifyPostFailure({ status: 409, code: 'key_mismatch' })).toBe('refused');
    expect(classifyPostFailure({ status: 409, code: 'rotation_conflict' })).toBe('refused');
    expect(classifyPostFailure({ status: 400, code: 'bad_request' })).toBe('refused');
  });

  it('GET: só o 404 diz que não aplicou', () => {
    expect(classifyStatusFailure({ status: 404, code: 'not_found' })).toBe('not-applied');
    expect(classifyStatusFailure({ status: 500, code: 'x' })).toBe('uncertain');
    expect(classifyStatusFailure({ status: 403, code: 'revoked' })).toBe('uncertain');
    expect(classifyStatusFailure(null)).toBe('uncertain');
  });

  it('descartar: sem envio sempre; com envio, só com o 404', () => {
    expect(canDiscard(false, null)).toBe(true);
    expect(canDiscard(false, 'applied')).toBe(true);
    expect(canDiscard(true, 'not-applied')).toBe(true);
    expect(canDiscard(true, 'applied')).toBe(false);
    expect(canDiscard(true, 'unknown')).toBe(false);
    expect(canDiscard(true, null)).toBe(false);
  });

  it('prova pedida e rótulo', () => {
    expect(proofKind(true)).toBe('recovery');
    expect(proofKind(false)).toBe('cli');
    expect(proofLabel('recovery')).toBe('Código de recuperação atual');
    expect(proofLabel('cli')).toBe('Código de autorização do administrador');
  });
});

describe('rotação: máquina de estados', () => {
  const step = (p: RotationPhase, ...ev: RotationEvent[]): RotationPhase | null => ev.reduce<RotationPhase | null>((acc, e) => (acc === null ? null : rotationStep(acc, e)), p);

  it('caminho feliz e as quedas', () => {
    expect(step('idle', 'prepare', 'noted', 'ok', 'commit')).toBe('done');
    expect(step('idle', 'prepare', 'noted', 'network', 'retry', 'ok', 'commit')).toBe('done');
    expect(step('idle', 'prepare', 'noted', 'wrong-code', 'code', 'ok', 'commit')).toBe('done');
    expect(step('idle', 'prepare', 'noted', 'network', 'applied', 'commit')).toBe('done');
  });

  it('o POST só sai depois do "Anotei"; recusada só cancela ou conclui', () => {
    expect(rotationStep('prepared', 'ok')).toBeNull();
    expect(rotationStep('prepared', 'retry')).toBeNull();
    expect(rotationStep('refused', 'retry')).toBeNull();
    expect(rotationStep('refused', 'code')).toBeNull();
    expect(rotationStep('refused', 'discard')).toBe('idle');
    expect(rotationStep('refused', 'applied')).toBe('activating');
  });

  it('concluída não aceita mais nada; ativar não se cancela', () => {
    for (const e of ['prepare', 'noted', 'ok', 'applied', 'commit', 'network', 'wrong-code', 'refuse', 'retry', 'code', 'discard'] as const) {
      expect(rotationStep('done', e)).toBeNull();
    }
    expect(rotationStep('activating', 'discard')).toBeNull();
  });
});

describe('rotação: formatos', () => {
  it('SealedRotation estrito', () => {
    expect(parseSealedRotation(sealed)).toEqual(sealed);
    expect(parseSealedRotation({ ...sealed, extra: 1 })).toBeNull();
    expect(parseSealedRotation({ ...sealed, condoId: 'x' })).toBeNull();
    expect(parseSealedRotation({ ...sealed, code: 'abcd' })).toBeNull();
    expect(parseSealedRotation({ ...sealed, authHash: '!!' })).toBeNull();
    expect(parseSealedRotation({ ...sealed, blob: '*'.repeat(10) })).toBeNull();
    expect(parseSealedRotation({ ...sealed, blob: 'A'.repeat(701) })).toBeNull();
    expect(parseSealedRotation({ ...sealed, hadRecovery: 'sim' })).toBeNull();
    expect(parseSealedRotation(null)).toBeNull();
    expect(parseSealedRotation([])).toBeNull();
  });

  it('rotationId, postedAt e resposta', () => {
    expect(isRotationId(UUID)).toBe(true);
    expect(isRotationId('x')).toBe(false);
    expect(isRotationId(5)).toBe(false);
    expect(isPostedAt('2026-01-01T10:00:00.000Z')).toBe(true);
    expect(isPostedAt('2026-01-01')).toBe(false);
    expect(isPostedAt('2026-13-45T10:00:00.000Z')).toBe(false);
    expect(parseRotationReply({ epoch: UUID, head: 3 })).toEqual({ epoch: UUID });
    expect(parseRotationReply({ epoch: 'x' })).toBeNull();
    expect(parseRotationReply(null)).toBeNull();
  });
});

describe('rotação: código da CLI', () => {
  it('20 caracteres do alfabeto do servidor, com ou sem hífens', () => {
    expect(isCliCodeFormat('ABCD-EFGH-JKMN-PQRS-TVWX')).toBe(true);
    expect(isCliCodeFormat('abcd efgh jkmn pqrs tvwx')).toBe(true);
    expect(isCliCodeFormat('ABCDEFGHJKMNPQRSTVWX')).toBe(true);
    expect(isCliCodeFormat('ABCD-EFGH-IJKL-OPQR-UVWX')).toBe(false);
    expect(isCliCodeFormat('ABCD-EFGH')).toBe(false);
    expect(isCliCodeFormat('')).toBe(false);
  });
});

describe('rotação: auditoria e status', () => {
  it('key-rotated passa a ter par cifrado', () => {
    expect(expectsAuditPair({ id: 1, type: 'key-rotated', at: 'x' } as never)).toBe(true);
  });

  it('o texto de pendente vem primeiro, menos quando suspenso ou desligado', () => {
    const base = { state: 'idle', pending: 0, rotationPending: true } as unknown as SyncStatus;
    expect(statusText(base)).toBe(ROTATION_PENDING_TEXT);
    expect(statusText({ ...base, state: 'off' })).not.toBe(ROTATION_PENDING_TEXT);
    expect(statusText({ ...base, state: 'suspended' })).not.toBe(ROTATION_PENDING_TEXT);
  });
});
