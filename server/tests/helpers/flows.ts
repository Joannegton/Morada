import { randomBytes, randomUUID } from 'node:crypto';
import { sha256 } from '../../src/util.ts';
import { newToken, type Account, type Env, type Res } from './env.ts';

export interface Pairing {
  id: string;
  /** `auth` que B apresenta no claim (o servidor guarda só o SHA-256). */
  auth: Buffer;
}

export async function createPairing(env: Env, a: Account, p: Pairing = { id: randomUUID(), auth: randomBytes(32) }): Promise<Pairing & { res: Res }> {
  const res = await env.call('POST', '/v1/pairings', {
    token: a.token,
    body: { pairingId: p.id, authHash: sha256(p.auth).toString('base64'), blob: randomBytes(100).toString('base64') },
  });
  return { ...p, res };
}

/** B reivindica o pareamento com um token novo. */
export async function claimPairing(env: Env, p: Pairing, t = newToken(), auth = p.auth): Promise<{ res: Res; token: string; hashB64: string; deviceId: string }> {
  const res = await env.call('POST', `/v1/pairings/${p.id}/claim`, { body: { auth: auth.toString('base64'), tokenHash: t.hashB64 } });
  return { res, token: t.token, hashB64: t.hashB64, deviceId: res.json?.deviceId as string };
}

export const confirmPairing = (env: Env, a: Account, id: string, deviceId: string, tokenHash: string, code = '482913'): Promise<Res> =>
  env.call('POST', `/v1/pairings/${id}/confirm`, { token: a.token, body: { code, deviceId, tokenHash } });

/** Cria, reivindica e confirma: devolve B ativo. */
export async function pairDevice(env: Env, a: Account): Promise<Account & { pairingId: string }> {
  const p = await createPairing(env, a);
  if (p.res.status !== 201) throw new Error(`createPairing: ${p.res.status}`);
  const c = await claimPairing(env, p);
  if (c.res.status !== 200) throw new Error(`claim: ${c.res.status}`);
  const ok = await confirmPairing(env, a, p.id, c.deviceId, c.hashB64);
  if (ok.status !== 204) throw new Error(`confirm: ${ok.status}`);
  return { condoId: a.condoId, deviceId: c.deviceId, token: c.token, pairingId: p.id };
}

export const b64 = (b: Buffer): string => b.toString('base64');

export interface Recovery {
  auth: Buffer;
  authHash: Buffer;
  blob: Buffer;
}

export function newRecovery(): Recovery {
  const auth = randomBytes(32);
  return { auth, authHash: sha256(auth), blob: randomBytes(120) };
}

export function putRecovery(env: Env, a: Account, r: Recovery, currentAuth?: Buffer): Promise<Res> {
  return env.call('PUT', '/v1/condo/recovery', {
    token: a.token,
    body: { authHash: b64(r.authHash), blob: b64(r.blob), ...(currentAuth ? { currentAuth: b64(currentAuth) } : {}) },
  });
}

export async function keyIdOf(env: Env, condoId: string): Promise<Buffer> {
  const { rows } = await env.db.query<{ key_id: Uint8Array }>('SELECT key_id FROM sync_condos WHERE id = $1', [condoId]);
  return Buffer.from(rows[0]!.key_id);
}

export function postRotation(
  env: Env,
  a: Account,
  o: { rotationId?: string; keyId: Buffer; newKeyId?: Buffer; recoveryAuth: string; next?: Recovery },
): Promise<Res & { rotationId: string; newKeyId: Buffer; next: Recovery }> {
  const rotationId = o.rotationId ?? randomUUID();
  const newKeyId = o.newKeyId ?? randomBytes(16);
  const next = o.next ?? newRecovery();
  return env
    .call('POST', '/v1/rotation', {
      token: a.token,
      headers: { 'X-Key-Id': b64(o.keyId) },
      body: { rotationId, newKeyId: b64(newKeyId), recoveryAuth: o.recoveryAuth, newRecoveryAuthHash: b64(next.authHash), newRecoveryBlob: b64(next.blob) },
    })
    .then((res) => ({ ...res, rotationId, newKeyId, next }));
}
