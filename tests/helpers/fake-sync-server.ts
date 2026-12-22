/**
 * Servidor de sincronização falso, em memória, para Vitest (como `fetchImpl`) e para o Playwright (`page.route`,
 * via `handleSyncRequest`). Só usa Web Crypto, `btoa`/`atob` e `Response`: roda em Node e no navegador.
 * Segue o contrato de docs/arquitetura-sync.md: enroll (201), reenroll, push/pull com rev, epoch, 410, key_mismatch,
 * 401/403, `jseq` e o pareamento em duas etapas (claim, confirm, reject, result). Os botões (`restore`, `revoke`, `failNext`...) provocam as situações difíceis.
 */

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string | null;
}

export interface FakeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** A rede caiu (a resposta se perdeu ou o pedido nem chegou): quem entrega a resposta deve falhar como `fetch` falharia. */
  network?: true;
}

interface Rec {
  rev: number;
  blob: string;
  deleted: boolean;
}

interface Dev {
  id: string;
  revoked?: { reason: string; on: string };
  gone?: boolean;
  label?: string;
  /** Reivindicou um pareamento e ainda não foi confirmado por A: só acessa `/result`. */
  pending?: boolean;
  created?: string;
}

/** Evento de segurança do servidor (como `GET /v1/security-events`). */
export interface FakeEvent {
  id: number;
  type: string;
  viaRecovery: boolean;
  actorDevice: string | null;
  targetDevice: string | null;
  on: string;
}

interface Pairing {
  creator: string;
  authHash: string;
  blob: string;
  expiresAt: number;
  claimed?: { devId: string; tokenHash: Uint8Array };
  confirmed: boolean;
  failures: number;
}

/** Como o servidor falso mente no pareamento (ataque do servidor): ver `tamperPairing`. */
export type PairingTamper = 'tokenHash' | 'deviceId' | 'result-keyId' | 'result-condoId';

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

function b64Decode(text: string): Uint8Array | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_+/-]+={0,2}$/.test(text)) return null;
  const std = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
const b64std = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const b64url = (b: Uint8Array): string => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256Hex = async (b: Uint8Array): Promise<string> => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource)));

export interface FakeSyncServer {
  origin: string;
  fetch: typeof fetch;
  handle(req: FakeRequest): Promise<FakeResponse>;
  /** Todas as requisições recebidas (método e caminho), para provar "nenhuma requisição". */
  requests: { method: string; path: string }[];
  addEnrollCode(code: string): void;
  addReenrollCode(code: string): void;
  /** Registra um aparelho já aprovado e devolve o token (para montar o segundo aparelho nos testes). */
  addDevice(): Promise<{ deviceId: string; token: string }>;
  condoId(): string | null;
  epoch(): string;
  head(): number;
  jseq(): number;
  keyId(): string | null;
  records(): Map<string, Rec>;
  /** Servidor restaurado: epoch novo, aparelhos revogados com `reason=restore`, registros e diário voltam ao retrato. */
  restore(snapshot?: Snapshot): void;
  snapshot(): Snapshot;
  revoke(deviceId: string, reason?: string): void;
  forget(deviceId: string): void;
  setJseq(n: number): void;
  /** Próximas N respostas autenticadas são 503. */
  failNext(n: number): void;
  /** Próximo pull devolve 410 `resync_required`. */
  forceResync(): void;
  /** Próxima(s) resposta(s) autenticada(s): `key_mismatch`. `newEpoch` troca o epoch junto (rotação). */
  forceKeyMismatch(opts?: { newEpoch?: boolean; times?: number }): void;
  /** Epoch novo sem revogar ninguém (backup restaurado com aparelhos ainda válidos); `wipe` esvazia os registros. */
  changeEpoch(opts?: { wipe?: boolean }): void;
  /** Próximos N itens de push voltam `rejected`. */
  rejectPushItems(n: number): void;
  /** Grava direto um registro (como se outro aparelho o tivesse enviado) e devolve a rev. */
  inject(rid: string, blobB64: string, deleted?: boolean): number;
  /** Limita as páginas do pull (força `hasMore`). */
  setPageSize(n: number): void;
  /** Cada pull e push responde com um epoch novo (servidor instável). */
  flipEpochOnPull(on: boolean): void;
  /** A próxima requisição é processada, mas a resposta se perde (a rede cai antes de chegar). */
  loseNextResponse(): void;
  /** Como `loseNextResponse`, só para o caminho dado (ex.: `/v1/rotation`): o servidor aplica e a resposta se perde. */
  dropNextResponse(path: string): void;
  /** Os próximos N pedidos para o caminho dado falham ANTES de o servidor ver (nada é aplicado). */
  failBefore(path: string, n: number): void;
  /** Código `rotation` da CLI (`authorize-rotation`), de uso único. Só vale sem código de recuperação cadastrado. */
  addRotationCode(code: string): void;
  /** `rotationId` da última rotação aplicada, ou null. */
  lastRotationId(): string | null;
  /** Servidor atrás do cursor, mesmo epoch (disco restaurado): registros e head voltam a zero. */
  rewind(): void;
  /** Respostas 401 falsas por N requisições (sem remover o aparelho). */
  forceUnauthorized(times: number): void;
  deviceLabel(deviceId: string): string | undefined;
  /** Aparelhos aceitos (nem revogados, nem removidos, nem pendentes de pareamento). */
  activeDevices(): number;
  /** Aparelhos que reivindicaram um pareamento e ainda não foram confirmados. */
  pendingDevices(): number;
  /** O servidor passa a informar dados trocados no pareamento (null desliga). */
  tamperPairing(mode: PairingTamper | null): void;
  /** Eventos de segurança gravados até agora. */
  events(): FakeEvent[];
  /** Há código de recuperação cadastrado? */
  hasRecovery(): boolean;
  /** Aparelho que pode gravar o código de recuperação sem o atual (o criador, ou quem usou o código). */
  recoveryResetDevice(): string | null;
  /** Aparelhos do condomínio com o motivo da revogação (`undefined` = ativo). */
  deviceStates(): { id: string; reason?: string; pending: boolean }[];
  /** Todos os pareamentos vencem agora. */
  expirePairings(): void;
  pairingCount(): number;
  /** Os pareamentos somem do servidor (limpeza ou remoção): consultas e rejeições dão 404. */
  dropPairings(): void;
}

export interface Snapshot {
  records: [string, Rec][];
  head: number;
  jseq: number;
}

let counter = 0;
const uuid = (): string => crypto.randomUUID();

export function createFakeSyncServer(origin = 'https://sync.test'): FakeSyncServer {
  let condo: { id: string; keyId: string; epoch: string } | null = null;
  let head = 0;
  let jseq = 0;
  let records = new Map<string, Rec>();
  const devices = new Map<string, Dev>(); // chave: hash do token em hex
  const enrollCodes = new Set<string>();
  const reenrollCodes = new Set<string>();
  const requests: { method: string; path: string }[] = [];
  let failures = 0;
  let resync = false;
  let mismatch: { newEpoch: boolean; times: number } | null = null;
  let unauthorized = 0;
  let rejectItems = 0;
  let dropPath: string | null = null;
  const failBeforeCount = new Map<string, number>();
  let lastRotation: string | null = null;
  const rotationCodes = new Set<string>();
  let flipEpoch = false;
  let pageSize = 1000;
  const pairings = new Map<string, Pairing>();
  let pairingTamper: PairingTamper | null = null;
  const enrolled = new Map<string, { code: string; keyId: string; condoId: string; deviceId: string }>();
  let recovery: { authHash: string; blob: string } | null = null;
  let resetDevice: string | null = null;
  let eventSeq = 0;
  const events: FakeEvent[] = [];
  const addEvent = (type: string, o: { via?: boolean; actor?: string | null; target?: string | null } = {}): void => {
    events.push({ id: ++eventSeq, type, viaRecovery: o.via === true, actorDevice: o.actor ?? null, targetDevice: o.target ?? null, on: new Date().toISOString().slice(0, 10) });
  };
  const stdKeyId = (): string => b64std(b64Decode(condo!.keyId)!);

  const json = (status: number, body: unknown, extra: Record<string, string> = {}): FakeResponse => ({
    status,
    headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  const err = (status: number, error: string, more: Record<string, unknown> = {}, extra: Record<string, string> = {}): FakeResponse =>
    json(status, { error, ...more }, extra);
  const stateHeaders = (): Record<string, string> => ({ 'x-epoch': condo?.epoch ?? uuid(), 'x-head': String(head), 'x-jseq': String(jseq) });
  const today = (): string => new Date().toISOString().slice(0, 10);

  async function authenticate(req: FakeRequest, allowPending = false, checkKey = true): Promise<{ dev: Dev } | { fail: FakeResponse }> {
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
    const token = m ? b64Decode(m[1]!) : null;
    if (!token || !condo) return { fail: err(401, 'unauthorized') };
    const dev = devices.get(await sha256Hex(token));
    if (!dev || dev.gone) return { fail: err(401, 'unauthorized') };
    if (unauthorized > 0) {
      unauthorized--;
      return { fail: err(401, 'unauthorized') };
    }
    if (dev.revoked) return { fail: err(403, 'revoked', { reason: dev.revoked.reason, on: dev.revoked.on }, stateHeaders()) };
    if (dev.pending && !allowPending) return { fail: err(403, 'pending', {}, stateHeaders()) };
    if (failures > 0) {
      failures--;
      return { fail: err(503, 'unavailable') };
    }
    const sent = req.headers['x-key-id'];
    if (mismatch && mismatch.times > 0) {
      mismatch.times--;
      if (mismatch.newEpoch) condo.epoch = uuid();
      return { fail: err(409, 'key_mismatch', { epoch: condo.epoch, head }, stateHeaders()) };
    }
    const sentBytes = sent ? b64Decode(sent) : null;
    if (checkKey && sent && (!sentBytes || b64url(sentBytes) !== condo.keyId)) return { fail: err(409, 'key_mismatch', { epoch: condo.epoch, head }, stateHeaders()) };
    return { dev };
  }

  function parseBody(req: FakeRequest): Record<string, unknown> | null {
    try {
      const v = JSON.parse(req.body ?? '') as unknown;
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  async function newDevice(tokenHash: Uint8Array, pending = false): Promise<Dev> {
    const dev: Dev = { id: uuid(), created: new Date().toISOString().slice(0, 10), ...(pending && { pending: true }) };
    devices.set(hex(tokenHash), dev);
    jseq++;
    return dev;
  }

  const NETWORK_ERROR: FakeResponse = { status: 0, headers: {}, body: '', network: true };

  async function handle(req: FakeRequest): Promise<FakeResponse> {
    requests.push({ method: req.method, path: req.path });
    const before = failBeforeCount.get(req.path) ?? 0;
    if (before > 0) {
      failBeforeCount.set(req.path, before - 1);
      return NETWORK_ERROR;
    }
    const out = await handleCore(req);
    if (dropPath !== null && (dropPath === '' || req.path === dropPath)) {
      dropPath = null;
      return NETWORK_ERROR;
    }
    return out;
  }

  async function handleCore(req: FakeRequest): Promise<FakeResponse> {
    const path = req.path;

    if (req.method === 'POST' && path === '/v1/condos') {
      const b = parseBody(req);
      const keyId = typeof b?.keyId === 'string' ? b64Decode(b.keyId) : null;
      const tokenHash = typeof b?.tokenHash === 'string' ? b64Decode(b.tokenHash) : null;
      if (!b || typeof b.enrollCode !== 'string' || keyId?.length !== 16 || tokenHash?.length !== 32) return err(400, 'bad_request');
      // Repetição idempotente (como o servidor real): mesmo tokenHash + keyId + código já consumido do criador.
      const prior = enrolled.get(hex(tokenHash));
      if (prior && prior.code === b.enrollCode && prior.keyId === b64url(keyId) && condo?.id === prior.condoId) {
        return json(201, { condoId: prior.condoId, deviceId: prior.deviceId, epoch: condo.epoch });
      }
      if (!enrollCodes.delete(b.enrollCode)) return err(404, 'not_found');
      condo = { id: uuid(), keyId: b64url(keyId), epoch: uuid() };
      records = new Map();
      devices.clear();
      head = 0;
      jseq = 0;
      recovery = null;
      lastRotation = null;
      events.length = 0;
      const dev = await newDevice(tokenHash);
      resetDevice = dev.id;
      addEvent('device-added', { actor: dev.id, target: dev.id });
      enrolled.set(hex(tokenHash), { code: b.enrollCode, keyId: b64url(keyId), condoId: condo.id, deviceId: dev.id });
      return json(201, { condoId: condo.id, deviceId: dev.id, epoch: condo.epoch });
    }

    const re = /^\/v1\/condos\/([0-9a-f-]{36})\/reenroll$/.exec(path);
    if (req.method === 'POST' && re) {
      const b = parseBody(req);
      const keyId = typeof b?.keyId === 'string' ? b64Decode(b.keyId) : null;
      const tokenHash = typeof b?.tokenHash === 'string' ? b64Decode(b.tokenHash) : null;
      if (!b || typeof b.code !== 'string' || keyId?.length !== 16 || tokenHash?.length !== 32) return err(400, 'bad_request');
      if (!condo || condo.id !== re[1] || !reenrollCodes.has(b.code)) return err(404, 'not_found');
      if ([...devices.values()].some((d) => !d.revoked && !d.gone)) return err(409, 'devices_active');
      reenrollCodes.delete(b.code);
      if (b64url(keyId) !== condo.keyId) {
        records = new Map();
        head = 0;
        condo.keyId = b64url(keyId);
        condo.epoch = uuid();
      }
      const dev = await newDevice(tokenHash);
      recovery = null; // o código vigente é aposentado (3.6)
      resetDevice = dev.id;
      addEvent('condo-reenrolled', { actor: dev.id, target: dev.id });
      return json(201, { deviceId: dev.id, epoch: condo.epoch });
    }

    // Claim de B: sem token (a prova é o segredo S, via `auth`).
    const claim = /^\/v1\/pairings\/([0-9a-f-]{36})\/claim$/.exec(path);
    if (req.method === 'POST' && claim) {
      const b = parseBody(req);
      const auth = typeof b?.auth === 'string' ? b64Decode(b.auth) : null;
      const tokenHash = typeof b?.tokenHash === 'string' ? b64Decode(b.tokenHash) : null;
      if (auth?.length !== 32 || tokenHash?.length !== 32) return err(400, 'bad_request');
      const p = pairings.get(claim[1]!);
      const creator = p ? [...devices.values()].find((d) => d.id === p.creator) : undefined;
      const valid = !!p && !p.claimed && Date.now() < p.expiresAt && p.failures < 5 && !creator?.revoked && !creator?.gone && (await sha256Hex(auth)) === p.authHash;
      if (!p || !valid) {
        if (p) p.failures++;
        return err(404, 'not_found');
      }
      const dev = await newDevice(tokenHash, true);
      p.claimed = { devId: dev.id, tokenHash };
      return json(200, { deviceId: dev.id });
    }

    // Abrir o código (sem token): devolve o blob sem consumir nada.
    if (req.method === 'POST' && path === '/v1/recovery/open') {
      const b = parseBody(req);
      const auth = typeof b?.auth === 'string' ? b64Decode(b.auth) : null;
      if (auth?.length !== 32) return err(400, 'bad_request');
      if (!condo || !recovery || recovery.authHash !== (await sha256Hex(auth))) return err(404, 'not_found');
      addEvent('recovery-opened', { via: true });
      return json(200, { condoId: condo.id, epoch: condo.epoch, keyId: stdKeyId(), blob: recovery.blob });
    }
    // Uso do código (sem token): atômico. Consome R, grava R′ com o blob e cria o aparelho já ativo. Idempotente.
    if (req.method === 'POST' && path === '/v1/recovery/claim') {
      const b = parseBody(req);
      const auth = typeof b?.auth === 'string' ? b64Decode(b.auth) : null;
      const tokenHash = typeof b?.tokenHash === 'string' ? b64Decode(b.tokenHash) : null;
      const newHash = typeof b?.newAuthHash === 'string' ? b64Decode(b.newAuthHash) : null;
      const newBlobBytes = typeof b?.newBlob === 'string' ? b64Decode(b.newBlob) : null;
      const newBlob = newBlobBytes && newBlobBytes.length > 0 && newBlobBytes.length <= 512 ? (b!.newBlob as string) : null;
      if (auth?.length !== 32 || tokenHash?.length !== 32 || newHash?.length !== 32 || newBlob === null) return err(400, 'bad_request');
      const authHashHex = await sha256Hex(auth);
      if (authHashHex === hex(newHash)) return err(400, 'bad_request');
      if (condo && recovery && recovery.authHash === hex(newHash) && recovery.blob === newBlob) {
        const prior = devices.get(hex(tokenHash));
        if (prior && !prior.revoked && !prior.gone) return json(200, { deviceId: prior.id, condoId: condo.id, epoch: condo.epoch, keyId: stdKeyId() });
      }
      if (!condo || !recovery || recovery.authHash !== authHashHex) return err(404, 'not_found');
      const dev = await newDevice(tokenHash);
      recovery = { authHash: hex(newHash), blob: newBlob };
      resetDevice = null;
      addEvent('device-added', { via: true, actor: dev.id, target: dev.id });
      addEvent('recovery-used', { via: true, actor: dev.id, target: dev.id });
      addEvent('recovery-created', { actor: dev.id });
      return json(200, { deviceId: dev.id, condoId: condo.id, epoch: condo.epoch, keyId: stdKeyId() });
    }
    // Revogar com o código (sem token e sem limite diário).
    if (req.method === 'POST' && path === '/v1/recovery/revoke') {
      const b = parseBody(req);
      const auth = typeof b?.auth === 'string' ? b64Decode(b.auth) : null;
      if (auth?.length !== 32 || typeof b?.deviceId !== 'string') return err(400, 'bad_request');
      if (!condo || !recovery || recovery.authHash !== (await sha256Hex(auth))) return err(404, 'not_found');
      const target = [...devices.values()].find((d) => d.id === b.deviceId);
      if (!target) return err(404, 'not_found');
      if (!target.revoked && !target.gone) {
        target.revoked = { reason: 'revoked', on: today() };
        addEvent('device-revoked', { via: true, actor: null, target: target.id });
        jseq++;
      }
      return { status: 204, headers: stateHeaders(), body: '' };
    }

    // As rotas de rotação não conferem o `X-Key-Id` aqui: o POST confere sozinho e só para rotationId novo; o GET nunca (como o servidor real).
    const a = await authenticate(req, /^\/v1\/pairings\/[0-9a-f-]{36}\/result$/.test(path), !/^\/v1\/rotation(\/|$)/.test(path));
    if ('fail' in a) return a.fail;
    const { dev } = a;
    if (flipEpoch && (path === '/v1/sync/pull' || path === '/v1/sync/push')) condo!.epoch = uuid();
    const sh = stateHeaders();

    // Rotação da chave (docs/arquitetura-sync.md, 3.9): mesma semântica do servidor real (server/src/rotation.ts).
    if (path === '/v1/rotation' && req.method === 'POST') {
      const b = parseBody(req);
      const newKeyId = typeof b?.newKeyId === 'string' ? b64Decode(b.newKeyId) : null;
      const newHash = typeof b?.newRecoveryAuthHash === 'string' ? b64Decode(b.newRecoveryAuthHash) : null;
      const newBlob = typeof b?.newRecoveryBlob === 'string' ? b64Decode(b.newRecoveryBlob) : null;
      const proof = b?.recoveryAuth;
      if (!b || typeof b.rotationId !== 'string' || !/^[0-9a-f-]{36}$/.test(b.rotationId) || newKeyId?.length !== 16 || newHash?.length !== 32 || !newBlob || newBlob.length > 512 || typeof proof !== 'string' || proof.length === 0 || proof.length > 64) {
        return err(400, 'bad_request', {}, sh);
      }
      const applied = (): FakeResponse => json(200, { epoch: condo!.epoch, head, jseq }, stateHeaders());
      if (lastRotation === b.rotationId) {
        // Repetição: o aparelho ainda manda a chave antiga, então o X-Key-Id não conta; o newKeyId tem de ser o adotado.
        return condo!.keyId === b64url(newKeyId) ? applied() : err(409, 'rotation_conflict', {}, sh);
      }
      const sentKey = req.headers['x-key-id'] ? b64Decode(req.headers['x-key-id']) : null;
      if (!sentKey || b64url(sentKey) !== condo!.keyId) return err(409, 'key_mismatch', { epoch: condo!.epoch, head }, sh);
      if (b64url(newKeyId) === condo!.keyId) return err(409, 'rotation_conflict', {}, sh);
      if (recovery) {
        const given = b64Decode(proof);
        if (given?.length !== 32 || (await sha256Hex(given)) !== recovery.authHash) return err(403, 'recovery_auth_required', {}, sh);
        if (recovery.authHash === hex(newHash)) return err(400, 'bad_request', {}, sh);
      } else if (!rotationCodes.delete(proof.toUpperCase().replace(/[\s-]+/g, ''))) {
        return err(403, 'recovery_auth_required', {}, sh); // sem código cadastrado: só o código `rotation` da CLI
      }
      records = new Map();
      condo!.keyId = b64url(newKeyId);
      condo!.epoch = uuid();
      lastRotation = b.rotationId;
      const hadRecovery = recovery !== null;
      recovery = { authHash: hex(newHash), blob: b.newRecoveryBlob as string };
      resetDevice = null;
      rotationCodes.clear();
      pairings.clear();
      for (const d of devices.values()) {
        if (d.id === dev.id || d.revoked || d.gone) continue;
        d.revoked = { reason: 'key-rotated', on: today() };
        addEvent('device-revoked', { via: true, actor: dev.id, target: d.id });
        jseq++;
      }
      addEvent('key-rotated', { actor: dev.id });
      addEvent(hadRecovery ? 'recovery-changed' : 'recovery-created', { actor: dev.id });
      jseq++;
      return applied();
    }
    const rg = /^\/v1\/rotation\/([0-9a-f-]{36})$/.exec(path);
    if (rg && req.method === 'GET') {
      // 200 só para a rotação vigente; a nunca aplicada e a superada por uma posterior dão 404.
      return lastRotation === rg[1] ? json(200, { epoch: condo!.epoch, head, jseq }, sh) : err(404, 'not_found', {}, sh);
    }

    if (path === '/v1/pairings' && req.method === 'POST') {
      const b = parseBody(req);
      const authHash = typeof b?.authHash === 'string' ? b64Decode(b.authHash) : null;
      const blob = typeof b?.blob === 'string' ? b64Decode(b.blob) : null;
      if (!b || typeof b.pairingId !== 'string' || !/^[0-9a-f-]{36}$/.test(b.pairingId) || authHash?.length !== 32 || !blob || blob.length > 512) return err(400, 'bad_request', {}, sh);
      if ([...pairings.values()].filter((p) => p.expiresAt > Date.now()).length >= 3) return err(429, 'rate_limited', {}, { ...sh, 'retry-after': '60' });
      if (pairings.has(b.pairingId)) return err(400, 'bad_request', {}, sh); // id repetido
      const expiresAt = Date.now() + 5 * 60_000;
      pairings.set(b.pairingId, { creator: dev.id, authHash: hex(authHash), blob: b.blob as string, expiresAt, confirmed: false, failures: 0 });
      return json(201, { expiresAt: new Date(expiresAt).toISOString(), epoch: condo!.epoch, head, jseq }, sh);
    }

    const pr = /^\/v1\/pairings\/([0-9a-f-]{36})(?:\/(confirm|reject|result))?$/.exec(path);
    if (pr) {
      const p = pairings.get(pr[1]!);
      const action = pr[2];
      const live = !!p && Date.now() < p.expiresAt;
      const body = (extra: Record<string, unknown>) => ({ ...extra, epoch: condo!.epoch, head, jseq });
      if (!action && req.method === 'GET') {
        if (!p || p.creator !== dev.id) return err(404, 'not_found', {}, sh);
        if (p.confirmed) return json(200, body({ status: 'confirmed' }), sh);
        if (!live) return json(200, body({ status: 'expired' }), sh);
        if (!p.claimed) return json(200, body({ status: 'waiting' }), sh);
        const hash = new Uint8Array(p.claimed.tokenHash);
        if (pairingTamper === 'tokenHash') hash[0] = hash[0]! ^ 0xff;
        const deviceId = pairingTamper === 'deviceId' ? uuid() : p.claimed.devId;
        return json(200, body({ status: 'claimed', deviceId, tokenHash: b64std(hash) }), sh);
      }
      if (action === 'confirm' && req.method === 'POST') {
        const b = parseBody(req);
        const tokenHash = typeof b?.tokenHash === 'string' ? b64Decode(b.tokenHash) : null;
        if (!b || typeof b.code !== 'string' || !/^\d{6}$/.test(b.code) || typeof b.deviceId !== 'string' || tokenHash?.length !== 32) return err(400, 'bad_request', {}, sh);
        const target = p?.claimed && [...devices.values()].find((d) => d.id === p.claimed!.devId);
        if (!p || p.creator !== dev.id || p.confirmed || !live || !p.claimed || p.claimed.devId !== b.deviceId || hex(p.claimed.tokenHash) !== hex(tokenHash) || !target || !target.pending || target.revoked) {
          return err(404, 'not_found', {}, sh);
        }
        p.confirmed = true;
        target.pending = false;
        addEvent('device-added', { actor: dev.id, target: target.id });
        jseq++;
        return { status: 204, headers: { ...sh, 'x-jseq': String(jseq) }, body: '' };
      }
      if (action === 'reject' && req.method === 'POST') {
        if (!p || p.creator !== dev.id || p.confirmed) return err(404, 'not_found', {}, sh);
        const target = p.claimed && [...devices.values()].find((d) => d.id === p.claimed!.devId);
        if (target && target.pending) {
          target.revoked = { reason: 'pairing-rejected', on: today() };
          addEvent('pairing-rejected', { actor: dev.id, target: target.id });
        }
        pairings.delete(pr[1]!);
        jseq++;
        return { status: 204, headers: { ...sh, 'x-jseq': String(jseq) }, body: '' };
      }
      if (action === 'result' && req.method === 'GET') {
        if (!p || p.claimed?.devId !== dev.id) return err(404, 'not_found', {}, sh);
        if (p.confirmed) {
          const keyId = new Uint8Array(b64Decode(condo!.keyId)!);
          if (pairingTamper === 'result-keyId') keyId[0] = keyId[0]! ^ 0xff;
          return json(200, body({ blob: p.blob, condoId: pairingTamper === 'result-condoId' ? uuid() : condo!.id, keyId: b64std(keyId) }), sh);
        }
        return live ? json(202, body({ status: 'waiting' }), sh) : err(404, 'not_found', {}, sh);
      }
      return err(404, 'not_found', {}, sh);
    }

    if (path === '/v1/devices' && req.method === 'GET') {
      const list = [...devices.values()]
        .filter((d) => !d.gone)
        .sort((x, y) => Number(!!x.revoked) - Number(!!y.revoked))
        .map((d) => ({
          id: d.id,
          label: d.label ?? null,
          pending: !!d.pending,
          createdOn: d.created ?? today(),
          lastSeenOn: today(),
          ...(d.revoked ? { revokedOn: d.revoked.on, revokedReason: d.revoked.reason } : {}),
          self: d.id === dev.id,
        }));
      return json(200, { devices: list, hasRecovery: recovery !== null, epoch: condo!.epoch, head, jseq }, sh);
    }
    const del = /^\/v1\/devices\/([0-9a-f-]{36})$/.exec(path);
    if (del && req.method === 'DELETE') {
      if (del[1] === dev.id) return err(409, 'cannot_revoke_self', {}, sh);
      const target = [...devices.values()].find((d) => d.id === del[1] && !d.gone);
      if (!target) return err(404, 'not_found', {}, sh);
      if (!target.revoked) {
        if (target.pending) {
          target.revoked = { reason: 'pairing-rejected', on: today() };
          addEvent('pairing-rejected', { actor: dev.id, target: target.id });
        } else {
          if (events.filter((e) => e.type === 'device-revoked' && !e.viaRecovery && e.on === today()).length >= 2) return err(429, 'revoke_limit', {}, { ...sh, 'retry-after': '3600' });
          target.revoked = { reason: 'revoked', on: today() };
          addEvent('device-revoked', { actor: dev.id, target: target.id });
        }
        jseq++;
      }
      return { status: 204, headers: { ...sh, 'x-jseq': String(jseq) }, body: '' };
    }
    if (path === '/v1/condo/recovery' && req.method === 'PUT') {
      const b = parseBody(req);
      const authHash = typeof b?.authHash === 'string' ? b64Decode(b.authHash) : null;
      const blob = typeof b?.blob === 'string' ? b64Decode(b.blob) : null;
      const current = b?.currentAuth === undefined ? undefined : typeof b.currentAuth === 'string' ? b64Decode(b.currentAuth) : null;
      if (!b || authHash?.length !== 32 || !blob || blob.length > 512 || current === null || (current !== undefined && current.length !== 32)) return err(400, 'bad_request', {}, sh);
      const sameHash = recovery !== null && recovery.authHash === hex(authHash);
      if (sameHash && recovery!.blob === (b.blob as string)) return { status: 204, headers: sh, body: '' }; // idempotente
      if (current) {
        if (!recovery || recovery.authHash !== (await sha256Hex(current))) return err(403, 'recovery_auth_required', {}, sh);
      } else if (recovery) return err(403, 'recovery_auth_required', {}, sh);
      else if (resetDevice !== dev.id) return err(403, 'recovery_not_reset_device', {}, sh);
      if (sameHash) return err(400, 'bad_request', {}, sh);
      const changed = recovery !== null;
      recovery = { authHash: hex(authHash), blob: b.blob as string };
      resetDevice = null;
      addEvent(changed ? 'recovery-changed' : 'recovery-created', { actor: dev.id });
      jseq++;
      return { status: 204, headers: { ...sh, 'x-jseq': String(jseq) }, body: '' };
    }
    if (path === '/v1/security-events' && req.method === 'GET') {
      const before = req.query.get('before');
      const list = events.filter((e) => before === null || e.id < Number(before)).sort((x, y) => y.id - x.id);
      return json(200, { events: list.slice(0, 200), epoch: condo!.epoch, head, jseq }, sh);
    }

    if (path === '/v1/devices/me' && req.method === 'PUT') {
      const b = parseBody(req);
      if (!b || typeof b.label !== 'string' || !b64Decode(b.label)) return err(400, 'bad_request', {}, sh);
      dev.label = b.label;
      return { status: 204, headers: sh, body: '' };
    }
    if (path === '/v1/devices/me' && req.method === 'DELETE') {
      dev.gone = true;
      addEvent('device-left', { actor: dev.id, target: dev.id });
      jseq++;
      return { status: 204, headers: { ...sh, 'x-jseq': String(jseq) }, body: '' };
    }

    if (path === '/v1/sync/pull' && req.method === 'GET') {
      if (resync) {
        resync = false;
        return err(410, 'resync_required', { epoch: condo!.epoch, head }, sh);
      }
      const since = Number(req.query.get('since') ?? '0');
      const limit = Math.min(Number(req.query.get('limit') ?? '500'), 1000, pageSize);
      const all = [...records.entries()].filter(([, r]) => r.rev > since).sort((x, y) => x[1].rev - y[1].rev);
      const page = all.slice(0, limit);
      const hasMore = all.length > page.length;
      // Como o servidor real: `next` é a última rev entregue (ou o próprio since, em página vazia).
      const next = page.length > 0 ? page[page.length - 1]![1].rev : since;
      const changes = page.map(([rid, r]) => ({ rid, rev: r.rev, blob: r.blob, deleted: r.deleted }));
      return json(200, { changes, next, hasMore, epoch: condo!.epoch, head, jseq }, sh);
    }

    if (path === '/v1/sync/push' && req.method === 'POST') {
      const b = parseBody(req);
      if (!b || !Array.isArray(b.changes) || b.changes.length < 1 || b.changes.length > 100) return err(400, 'bad_request', {}, sh);
      const results: unknown[] = [];
      for (const raw of b.changes as Record<string, unknown>[]) {
        const rid = String(raw.rid);
        const baseRev = raw.baseRev;
        const blob = raw.blob;
        const deleted = raw.deleted === true;
        const bytes = typeof blob === 'string' ? b64Decode(blob) : null;
        if (!/^[0-9a-f]{32}$/.test(rid) || typeof baseRev !== 'number' || !Number.isInteger(baseRev) || baseRev < 0 || !bytes || (deleted && bytes.length !== 284) || (!deleted && bytes.length === 284)) {
          results.push({ rid, status: 'rejected', reason: 'invalid' });
          continue;
        }
        if (rejectItems > 0) {
          rejectItems--;
          results.push({ rid, status: 'rejected', reason: 'invalid' });
          continue;
        }
        const cur = records.get(rid);
        if (cur ? cur.rev !== baseRev : baseRev > 0) {
          results.push({ rid, status: 'conflict', current: cur ? { rev: cur.rev, blob: cur.blob, deleted: cur.deleted } : null });
          continue;
        }
        head++;
        jseq++;
        records.set(rid, { rev: head, blob: blob as string, deleted });
        results.push({ rid, status: 'ok', rev: head });
      }
      return json(200, { results, epoch: condo!.epoch, head, jseq }, stateHeaders());
    }

    return err(404, 'not_found', {}, sh);
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const out = await handle({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      headers,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    if (out.network) throw new TypeError('network error');
    return new Response(out.status === 204 ? null : out.body, { status: out.status, headers: out.headers });
  };

  return {
    origin,
    fetch: fakeFetch,
    handle,
    requests,
    addEnrollCode: (c) => void enrollCodes.add(c),
    addReenrollCode: (c) => void reenrollCodes.add(c),
    async addDevice() {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const dev = await newDevice(new Uint8Array(await crypto.subtle.digest('SHA-256', raw as BufferSource)));
      return { deviceId: dev.id, token: b64url(raw) };
    },
    condoId: () => condo?.id ?? null,
    epoch: () => condo?.epoch ?? '',
    head: () => head,
    jseq: () => jseq,
    keyId: () => condo?.keyId ?? null,
    records: () => records,
    snapshot: () => ({ records: [...records.entries()].map(([k, v]) => [k, { ...v }] as [string, Rec]), head, jseq }),
    restore(s) {
      if (!condo) return;
      condo.epoch = uuid();
      if (s) {
        records = new Map(s.records.map(([k, v]) => [k, { ...v }]));
        head = s.head;
        jseq = s.jseq;
      }
      for (const d of devices.values()) if (!d.gone) d.revoked = { reason: 'restore', on: today() };
    },
    revoke(id, reason = 'revoked') {
      for (const d of devices.values()) if (d.id === id) d.revoked = { reason, on: today() };
      jseq++;
    },
    forget(id) {
      for (const d of devices.values()) if (d.id === id) d.gone = true;
    },
    setJseq: (n) => void (jseq = n),
    failNext: (n) => void (failures = n),
    forceResync: () => void (resync = true),
    forceKeyMismatch: (o = {}) => void (mismatch = { newEpoch: o.newEpoch === true, times: o.times ?? 1 }),
    changeEpoch(o = {}) {
      if (!condo) return;
      condo.epoch = uuid();
      if (o.wipe) {
        records = new Map();
        head = 0;
      }
    },
    inject(rid, blobB64, deleted = false) {
      head++;
      jseq++;
      records.set(rid, { rev: head, blob: blobB64, deleted });
      return head;
    },
    setPageSize: (n) => void (pageSize = n),
    flipEpochOnPull: (on) => void (flipEpoch = on),
    loseNextResponse: () => void (dropPath = ''),
    dropNextResponse: (path) => void (dropPath = path),
    failBefore: (path, n) => void failBeforeCount.set(path, n),
    addRotationCode: (c) => void rotationCodes.add(c.toUpperCase().replace(/[\s-]+/g, '')),
    lastRotationId: () => lastRotation,
    rewind() {
      records = new Map();
      head = 0;
    },
    rejectPushItems: (n) => void (rejectItems = n),
    forceUnauthorized: (n) => void (unauthorized = n),
    deviceLabel: (id) => [...devices.values()].find((d) => d.id === id)?.label,
    activeDevices: () => [...devices.values()].filter((d) => !d.revoked && !d.gone && !d.pending).length,
    pendingDevices: () => [...devices.values()].filter((d) => !d.revoked && !d.gone && d.pending).length,
    tamperPairing: (mode) => void (pairingTamper = mode),
    expirePairings() {
      for (const p of pairings.values()) p.expiresAt = Date.now() - 1;
    },
    events: () => events.map((e) => ({ ...e })),
    hasRecovery: () => recovery !== null,
    recoveryResetDevice: () => resetDevice,
    deviceStates: () => [...devices.values()].filter((d) => !d.gone).map((d) => ({ id: d.id, ...(d.revoked && { reason: d.revoked.reason }), pending: !!d.pending })),
    pairingCount: () => pairings.size,
    dropPairings: () => pairings.clear(),
  };
}

/** Texto único por chamada (bancos diferentes por teste). */
export const uniqueName = (prefix: string): string => `${prefix}-${++counter}`;
