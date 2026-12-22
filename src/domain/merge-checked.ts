import { canonicalJson } from './canonical';
import { immutablesDiffer, mergePackageDetailed } from './merge';
import { MAX_LIVE_PLAINTEXT, validateSyncPackage } from './sync-envelope';
import { REPAIR_SIGNATURE_DETAIL, type PackageEvent, type PackageRecord } from './types';

export interface CheckedPackageMerge {
  /** O que gravar localmente. */
  value: PackageRecord;
  /** Enviar ao servidor: o resultado difere do remoto. */
  dirty: boolean;
  /** Contador de suspeitos: resultado inválido, imutáveis ou hash de assinatura divergentes, reparo estranho. */
  suspicious: boolean;
  /** Mostrar "duas baixas em aparelhos diferentes". */
  conflictingClosures: boolean;
  /** Mostrar "assinatura perdida": só quando a encomenda vencedora realmente está entregue sem assinatura (reparo). */
  signatureLost: boolean;
}

const PLACEHOLDER_DEVICE = '00000000-0000-4000-8000-000000000000';
const evKey = (e: PackageEvent): string => canonicalJson([e.at, e.by, e.action, e.detail ?? null]);
const isRepair = (e: PackageEvent): boolean => e.action === 'reparo' && e.detail === REPAIR_SIGNATURE_DETAIL;
const signatureLostOf = (p: PackageRecord): boolean =>
  p.status === 'entregue' && p.signatureId === undefined && p.events.some(isRepair);

/**
 * Merge de encomenda (local x remoto) com a saída revalidada pelo mesmo parser estrito do que chega e pelo
 * limite de tamanho.
 * - Há cópia local: imutáveis, recebido e hashes de assinatura do LOCAL são mantidos; divergência é suspeita
 *   e o resultado é reenviado (dirty). O que o aparelho adota nunca vem de um desempate "pelo menor".
 * - Resultado inválido: mantém o local, marca suspeito e reenvia o local (corrige o servidor).
 */
export function checkedMergePackage(local: PackageRecord, remote: PackageRecord): CheckedPackageMerge {
  const immutablesMismatch = immutablesDiffer(local, remote);
  const m = mergePackageDetailed(local, remote, { keepLocalImmutables: true });

  // Hash de assinatura é imutável como a assinatura: o hash local vence.
  // Local referencia o id mas não tem hash (dado antigo): o hash remoto NÃO é adotado (suspeito) até o
  // ID-036 calcular o do PNG local. Sem hash o resultado é inválido para o sync e cai na regra de recusa.
  let hashMismatch = false;
  let candidate = m.value;
  if (candidate.signatureHashes) {
    const hashes = { ...candidate.signatureHashes };
    const localIds = new Set([...(local.signatureId ? [local.signatureId] : []), ...(local.extraSignatureIds ?? [])]);
    for (const id of Object.keys(hashes)) {
      const mine = local.signatureHashes?.[id];
      if (mine !== undefined) {
        if (remote.signatureHashes?.[id] !== undefined && remote.signatureHashes[id] !== mine) hashMismatch = true;
        hashes[id] = mine;
      } else if (localIds.has(id)) {
        hashMismatch = true;
        delete hashes[id];
      }
    }
    const { signatureHashes: _drop, ...noHashes } = candidate;
    void _drop;
    candidate = Object.keys(hashes).length > 0 ? { ...noHashes, signatureHashes: hashes } : noHashes;
  }

  const valid = validateSyncPackage(candidate);
  const size = valid
    ? new TextEncoder().encode(JSON.stringify({ v: 1, kind: 'pkg', id: valid.id, deviceId: PLACEHOLDER_DEVICE, body: valid })).length
    : Infinity;
  if (!valid || size > MAX_LIVE_PLAINTEXT - 4) {
    // O local (legítimo) é reenviado para corrigir o servidor.
    return {
      value: local,
      dirty: canonicalJson(local) !== canonicalJson(remote),
      suspicious: true,
      conflictingClosures: m.conflictingClosures,
      signatureLost: signatureLostOf(local),
    };
  }

  // Reparo suspeito: chegou um "reparo" novo e a vencedora tem assinatura; ou uma entregue reparada
  // venceu uma baixa de outro status.
  const known = new Set(local.events.map(evKey));
  const repairArrived = remote.events.some((e) => isRepair(e) && !known.has(evKey(e)));
  const repairOverrodeOther =
    signatureLostOf(valid) && valid.events.some((e) => e.action === 'devolvido' || e.action === 'cancelado');
  const repairSuspicious = (repairArrived && valid.signatureId !== undefined) || repairOverrodeOther;

  return {
    value: valid,
    dirty: canonicalJson(valid) !== canonicalJson(remote),
    suspicious: immutablesMismatch || hashMismatch || repairSuspicious,
    conflictingClosures: m.conflictingClosures,
    signatureLost: signatureLostOf(valid),
  };
}
