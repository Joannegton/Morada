import { fromBase64Url, toBase64Url } from '../domain/base64url';
import { fromHex, toHex } from '../domain/hex';
import { confirmationCode } from '../domain/pairing-confirm';
import {
  boxTierFor,
  cardFromWire,
  cardToWire,
  CARD_PLAIN_BYTES,
  ENVELOPE_PLAIN_BYTES,
  isUuid,
  padFrame,
  parseEnvelopePayload,
  parseUnitBox,
  parseUnitCard,
  unpadFrame,
  type EnvelopePayload,
  type RevokedEntry,
  type UnitBox,
  type UnitCard,
  type UnitMember,
} from '../domain/unit-wire';
import { SigningKeyMismatchError, UnitBoxTooLargeError, UnitCardTooLargeError, UnitDeliveryRefusedError, UnitFormatError } from '../errors';
import { concat, u32be } from './bytes';
import { SHA256_BYTES, sha256, UUID_BYTES, uuidBytes } from './keys';
import { isCanonicalSignature, lowS } from './locks';
import { hkdf, IV_BYTES, randomBytes, sameBytes, type Bytes } from './vault';

/**
 * Cripto da área do morador (docs/area-morador.md, seções 2 e 13).
 * - K_u: 32 bytes sorteados a cada geração, nunca derivados de M nem da geração anterior.
 * - Cartão e `sign` (Ks) cifrados com Kw (derivada de M em `deriveUseKeys`); caixa cifrada com a chave derivada de K_u.
 * - Todas as mensagens assinadas e o `ctx` do envelope usam só campos de tamanho fixo (N7).
 */

export const KU_BYTES = 32;
export const TAG_BYTES = 16;
export const EC_PUB_BYTES = 65;
export const SIG_BYTES = 64;
const GCM_OVERHEAD = IV_BYTES + 16;
export const CARD_BLOB_BYTES = CARD_PLAIN_BYTES + GCM_OVERHEAD; // 16412
export const ENVELOPE_BLOB_BYTES = EC_PUB_BYTES + ENVELOPE_PLAIN_BYTES + GCM_OVERHEAD; // 605
export const BOX_BLOB_SIZES = [2076, 4124, 8220, 16412] as const;
export const CTX_BYTES = 11 + UUID_BYTES + TAG_BYTES + UUID_BYTES + 4 + EC_PUB_BYTES + EC_PUB_BYTES; // 193
export const BOX_MESSAGE_BYTES = 11 + UUID_BYTES + TAG_BYTES + 4 + SHA256_BYTES; // 79
export const DELIVERY_MESSAGE_BYTES = CTX_BYTES + SHA256_BYTES; // 225
/** `sign` = IV + ksPub (65) + pkcs8 (~138 B) + tag; o servidor aceita até 512 B. */
export const SIGN_BLOB_MAX = 512;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Prefixos de 11 B, distintos por tipo de mensagem (separação de domínio). */
const PREFIX_ENV_FIRST = encoder.encode('unit-en1:v1');
const PREFIX_ENV_NEXT = encoder.encode('unit-enN:v1');
const PREFIX_BOX = encoder.encode('unit-box:v1');
const INFO_BOX = 'pe:unit-box:v1';
const INFO_PID = 'pe:unit-pid:v1';
const INFO_INVITE_AUTH = 'pe:invite-auth:v1';
const INFO_INVITE_CONFIRM = 'pe:invite-confirm:v1';
const INFO_INVITE_BIND = 'pe:invite-bind:v1';

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

// --- codificação fixa (N7) --------------------------------------------------------------------------------------------

function fixed(name: string, b: Bytes, n: number): Bytes {
  if (b.length !== n) throw new UnitFormatError(`${name} precisa de ${n} bytes`);
  return b;
}

/** UUID em minúsculas (como o servidor devolve) em 16 B. Lança `UnitFormatError` para qualquer outra forma. */
function uuid16(name: string, v: string): Bytes {
  if (!isUuid(v)) throw new UnitFormatError(`${name} inválido`);
  return uuidBytes(v);
}

export interface UnitIds {
  /** UUID do condomínio, em minúsculas. */
  condoId: string;
  /** 16 bytes. */
  tag: Bytes;
}

export interface EnvelopeIds extends UnitIds {
  /** UUID do membro, em minúsculas. */
  memberId: string;
  gen: number;
}

/** Primeira entrega (amarrada a S) ou troca de geração (assinada por Ks): prefixos diferentes no `ctx`. */
export type EnvelopeKind = 'first' | 'next';

/** ctx = prefixo(11) ‖ condoId(16) ‖ tag(16) ‖ memberId(16) ‖ gen(u32 BE) ‖ ephPub(65) ‖ memberPub(65): 193 B. */
export function encodeEnvelopeCtx(kind: EnvelopeKind, ids: EnvelopeIds, ephPub: Bytes, memberPub: Bytes): Bytes {
  return concat(
    kind === 'first' ? PREFIX_ENV_FIRST : PREFIX_ENV_NEXT,
    uuid16('condoId', ids.condoId),
    fixed('tag', ids.tag, TAG_BYTES),
    uuid16('memberId', ids.memberId),
    u32be(ids.gen),
    fixed('ephPub', ephPub, EC_PUB_BYTES),
    fixed('memberPub', memberPub, EC_PUB_BYTES),
  );
}

/** "unit-box:v1" ‖ condoId(16) ‖ tag(16) ‖ gen(u32 BE) ‖ SHA-256(blob): 79 B. */
export async function encodeBoxMessage(ids: UnitIds, gen: number, blob: Bytes): Promise<Bytes> {
  return concat(PREFIX_BOX, uuid16('condoId', ids.condoId), fixed('tag', ids.tag, TAG_BYTES), u32be(gen), await sha256(blob));
}

/** ctx ‖ SHA-256(env): 225 B. */
export async function encodeDeliveryMessage(ctx: Bytes, env: Bytes): Promise<Bytes> {
  return concat(fixed('ctx', ctx, CTX_BYTES), await sha256(env));
}

// --- AES-GCM com AAD em texto -------------------------------------------------------------------------------------------

async function gcmSeal(key: CryptoKey, plain: Bytes, aad: Bytes): Promise<Bytes> {
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain));
  return concat(iv, ct);
}

async function gcmOpen(key: CryptoKey, blob: Uint8Array, aad: Bytes): Promise<Bytes | null> {
  if (blob.length < GCM_OVERHEAD) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(blob.subarray(0, IV_BYTES)), additionalData: aad },
      key,
      Uint8Array.from(blob.subarray(IV_BYTES)),
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

/** O condoId entra nos AADs em texto: só UUID em minúsculas, senão duas grafias abririam o mesmo blob. */
function checkCondoId(condoId: string): string {
  if (!isUuid(condoId)) throw new UnitFormatError('condoId inválido');
  return condoId;
}

const cardAad = (condoId: string, keyId: Bytes, tag: Bytes) => encoder.encode(`unit-card:v1:${checkCondoId(condoId)}:${toHex(keyId)}:${toHex(tag)}`);
const signAad = (condoId: string, keyId: Bytes) => encoder.encode(`unit-sign:v1:${checkCondoId(condoId)}:${toHex(keyId)}`);
const boxAad = (ids: UnitIds, gen: number) => encoder.encode(`unit-box:v1:${checkCondoId(ids.condoId)}:${toHex(ids.tag)}:${gen}`);

// --- K_u e derivações ---------------------------------------------------------------------------------------------------

/** K_u nova: sorteada, sem relação com M nem com a geração anterior. */
export const newUnitKey = (): Bytes => randomBytes(KU_BYTES);
export const newUnitTag = (): Bytes => randomBytes(TAG_BYTES);
export const unitKeyToText = (ku: Bytes): string => toBase64Url(fixed('ku', ku, KU_BYTES));
export function unitKeyFromText(text: string): Bytes | null {
  const b = fromBase64Url(text);
  return b !== null && b.length === KU_BYTES ? b : null;
}

export interface UnitDerived {
  /** AES-GCM, só da caixa. */
  box: CryptoKey;
  /** HMAC, só dos ids da projeção. */
  pid: CryptoKey;
}

/** Chaves de uso de K_u (não extraíveis). Quem chama zera K_u depois. */
export async function deriveUnitKeys(ku: Bytes): Promise<UnitDerived> {
  const hk = await crypto.subtle.importKey('raw', fixed('ku', ku, KU_BYTES), 'HKDF', false, ['deriveKey']);
  const box = await crypto.subtle.deriveKey(hkdf(INFO_BOX), hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const pid = await crypto.subtle.deriveKey(hkdf(INFO_PID), hk, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  return { box, pid };
}

/** `p` da projeção: 16 bytes de HMAC(chave de ids, id da encomenda), base64url (22 caracteres). */
export async function unitPid(pid: CryptoKey, packageId: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', pid, encoder.encode(packageId)));
  return toBase64Url(mac.slice(0, 16));
}

/** `pkh`: 16 primeiros bytes do SHA-256 da chave pública do membro, em hex. */
export async function memberPkh(pubKey: Bytes): Promise<string> {
  return toHex((await sha256(fixed('pubKey', pubKey, EC_PUB_BYTES))).slice(0, 16));
}

function parseJson<T>(bytes: Uint8Array, parse: (raw: unknown) => T | null): T | null {
  try {
    return parse(JSON.parse(decoder.decode(bytes)));
  } catch {
    return null;
  }
}

// --- cartão (Kw) ----------------------------------------------------------------------------------------------------------

/**
 * AES-GCM(Kw, cartão com enchimento de 16 KiB). Saída: IV ‖ cifra, sempre 16412 B.
 * `UnitFormatError` se o cartão não passa no parse (por exemplo, mais de 16 membros); `UnitCardTooLargeError` se não cabe.
 */
export async function sealCard(kw: CryptoKey, condoId: string, keyId: Bytes, card: UnitCard): Promise<Bytes> {
  const parsed = parseUnitCard(card);
  if (parsed === null) throw new UnitFormatError('cartão inválido');
  const json = encoder.encode(JSON.stringify(cardToWire(parsed))); // contém K_u
  const framed = padFrame(json, CARD_PLAIN_BYTES);
  try {
    if (framed === null) throw new UnitCardTooLargeError();
    return await gcmSeal(kw, framed, cardAad(condoId, keyId, fromHex(parsed.tag) ?? new Uint8Array(0)));
  } finally {
    json.fill(0);
    framed?.fill(0);
  }
}

/**
 * null se não abre (Kw, condomínio, keyId ou tag trocados), se o enchimento estiver errado ou o formato não for estrito.
 * `nowMin`: na leitura da portaria, datas até agora + 1 dia.
 */
export async function openCard(kw: CryptoKey, condoId: string, keyId: Bytes, tag: Bytes, blob: Bytes, nowMin: number | null = null): Promise<UnitCard | null> {
  if (blob.length !== CARD_BLOB_BYTES || !isUuid(condoId)) return null;
  const framed = await gcmOpen(kw, blob, cardAad(condoId, keyId, tag));
  if (framed === null) return null;
  const json = unpadFrame(framed);
  try {
    if (json === null) return null;
    const card = parseJson(json, (raw) => cardFromWire(raw, nowMin));
    return card !== null && card.tag === toHex(tag) ? card : null;
  } finally {
    framed.fill(0);
    json?.fill(0);
  }
}

// --- Ks (assinatura do condomínio) -----------------------------------------------------------------------------------------

export interface SigningKey {
  /** ECDSA P-256, não extraível, só `sign`. */
  privateKey: CryptoKey;
  /** 65 B raw. */
  ksPub: Bytes;
}

declare const checkedBrand: unique symbol;
/** Ks cuja `ksPub` externa foi conferida por `checkedKsPub`. Só dela sai a primeira entrega. */
export interface CheckedSigningKey extends SigningKey {
  readonly [checkedBrand]: true;
}

/** Ks nova. `sign` = AES-GCM(Kw, ksPub(65) ‖ pkcs8), AAD `unit-sign:v1:<condoId>:<keyId>`. O pkcs8 é zerado. */
export async function generateSigningKey(kw: CryptoKey, condoId: string, keyId: Bytes): Promise<SigningKey & { sign: Bytes }> {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  const ksPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const plain = concat(ksPub, pkcs8);
  try {
    const sign = await gcmSeal(kw, plain, signAad(condoId, keyId));
    const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, ECDSA, false, ['sign']);
    return { sign, ksPub, privateKey };
  } finally {
    pkcs8.fill(0);
    plain.fill(0);
  }
}

/** Abre `sign`: privada não extraível e a `ksPub` de dentro. null se não abrir (Kw, AAD, tamanho ou blob adulterado). */
export async function openSigningKey(kw: CryptoKey, condoId: string, keyId: Bytes, sign: Bytes): Promise<SigningKey | null> {
  if (sign.length > SIGN_BLOB_MAX || !isUuid(condoId)) return null;
  const plain = await gcmOpen(kw, sign, signAad(condoId, keyId));
  if (plain === null || plain.length <= EC_PUB_BYTES) return null;
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', plain.subarray(EC_PUB_BYTES), ECDSA, false, ['sign']);
    return { privateKey, ksPub: plain.slice(0, EC_PUB_BYTES) };
  } catch {
    return null;
  } finally {
    plain.fill(0);
  }
}

/**
 * N1: decifra `sign`, compara a `ksPub` de dentro com a externa (a do servidor) e confere que a pública bate com a
 * privada (assina e verifica um desafio aleatório). Qualquer divergência lança `SigningKeyMismatchError`.
 */
export async function checkedKsPub(kw: CryptoKey, condoId: string, keyId: Bytes, sign: Bytes, ksPubExterna: Bytes): Promise<CheckedSigningKey> {
  const opened = await openSigningKey(kw, condoId, keyId, sign);
  if (opened === null || !sameBytes(opened.ksPub, ksPubExterna)) throw new SigningKeyMismatchError();
  const challenge = randomBytes(32);
  if (!(await verifyMessage(opened.ksPub, challenge, await signMessage(opened.privateKey, challenge)))) throw new SigningKeyMismatchError();
  // Única criação da marca: só esta função chega aqui depois de conferir a `ksPub` externa e o par.
  return opened as CheckedSigningKey;
}

/** ECDSA P-256/SHA-256 em r‖s (64 B), normalizada para s baixo. Não exportada: só assina as mensagens fixas deste módulo. */
async function signMessage(privateKey: CryptoKey, message: Bytes): Promise<Bytes> {
  return lowS(new Uint8Array(await crypto.subtle.sign(ECDSA_SIGN, privateKey, message)));
}

/** Recusa assinatura que não tem 64 B ou tem s alto (sem maleabilidade). */
async function verifyMessage(ksPub: Bytes, message: Bytes, sig: Bytes): Promise<boolean> {
  try {
    if (ksPub.length !== EC_PUB_BYTES || sig.length !== SIG_BYTES || !isCanonicalSignature(sig)) return false;
    const key = await crypto.subtle.importKey('raw', ksPub, ECDSA, false, ['verify']);
    return await crypto.subtle.verify(ECDSA_SIGN, key, sig, message);
  } catch {
    return false;
  }
}

// --- caixa -------------------------------------------------------------------------------------------------------------------

/** Cifra a caixa na menor faixa (2/4/8/16 KiB). `UnitBoxTooLargeError` se passar de 16 KiB. AAD `unit-box:v1:<condoId>:<tag>:<gen>`. */
export async function sealBox(boxKey: CryptoKey, ids: UnitIds, box: UnitBox): Promise<Bytes> {
  const json = encoder.encode(JSON.stringify(box));
  const tier = boxTierFor(json.length);
  const framed = tier === null ? null : padFrame(json, tier);
  if (framed === null) throw new UnitBoxTooLargeError();
  return gcmSeal(boxKey, framed, boxAad(ids, box.gen));
}

/**
 * Decifra e valida a caixa (B2) **sem** conferir assinatura nem rótulo: só para a portaria, que cifra a própria caixa.
 * O morador usa `openSignedBox`. null se algo falhar, inclusive `gen` interna diferente da esperada.
 */
export async function openBoxUnverified(boxKey: CryptoKey, ids: UnitIds, gen: number, blob: Bytes, nowMin: number): Promise<UnitBox | null> {
  if (!(BOX_BLOB_SIZES as readonly number[]).includes(blob.length) || !isUuid(ids.condoId)) return null;
  const framed = await gcmOpen(boxKey, blob, boxAad(ids, gen));
  const json = framed === null ? null : unpadFrame(framed);
  if (json === null) return null;
  const box = parseJson(json, (raw) => parseUnitBox(raw, nowMin));
  return box !== null && box.gen === gen ? box : null;
}

/** Cifra e assina a caixa com Ks. */
export async function sealSignedBox(boxKey: CryptoKey, ks: CryptoKey, ids: UnitIds, box: UnitBox): Promise<{ blob: Bytes; sig: Bytes }> {
  const blob = await sealBox(boxKey, ids, box);
  return { blob, sig: await signMessage(ks, await encodeBoxMessage(ids, box.gen, blob)) };
}

/** Lado do morador: confere a assinatura com a `ksPub` fixada **antes** de decifrar, e o rótulo depois (`label` do convite). */
export async function openSignedBox(
  boxKey: CryptoKey,
  ksPub: Bytes,
  ids: UnitIds,
  gen: number,
  expectedLabel: string,
  blob: Bytes,
  sig: Bytes,
  nowMin: number,
): Promise<UnitBox | null> {
  if (!isUuid(ids.condoId) || ids.tag.length !== TAG_BYTES) return null;
  if (!(await verifyMessage(ksPub, await encodeBoxMessage(ids, gen, blob), sig))) return null;
  const box = await openBoxUnverified(boxKey, ids, gen, blob, nowMin);
  return box !== null && box.label === expectedLabel ? box : null;
}

// --- convite ----------------------------------------------------------------------------------------------------------------------

export interface InviteKeys {
  /** Vira `authHash` no servidor. */
  auth: Bytes;
  /** Só assina o código de 6 dígitos. */
  confirm: CryptoKey;
  /** `extra` da primeira entrega. Quem chama zera depois de usar. */
  bind: Bytes;
}

/** S (32 B) -> auth, Kc e bind, cada um com seu `info` HKDF. Quem chama zera S. */
export async function deriveInviteKeys(secret: Bytes): Promise<InviteKeys> {
  const hk = await crypto.subtle.importKey('raw', fixed('S', secret, 32), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const bits = async (info: string) => new Uint8Array(await crypto.subtle.deriveBits(hkdf(info), hk, 256));
  const confirm = await crypto.subtle.deriveKey(hkdf(INFO_INVITE_CONFIRM), hk, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  return { auth: await bits(INFO_INVITE_AUTH), confirm, bind: await bits(INFO_INVITE_BIND) };
}

/** HMAC(Kc, inviteId(16) ‖ tokenHash(32) ‖ memberId(16) ‖ SHA-256(pubKey)(32)). */
export async function inviteConfirmationMac(confirm: CryptoKey, inviteId: string, tokenHash: Bytes, memberId: string, pubKey: Bytes): Promise<Bytes> {
  const msg = concat(
    uuid16('inviteId', inviteId),
    fixed('tokenHash', tokenHash, SHA256_BYTES),
    uuid16('memberId', memberId),
    await sha256(fixed('pubKey', pubKey, EC_PUB_BYTES)),
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', confirm, msg));
}

/** Código de 6 dígitos. Muda com a chave pública: um servidor que troque a `pubKey` não acerta o código. */
export async function inviteConfirmationCode(confirm: CryptoKey, inviteId: string, tokenHash: Bytes, memberId: string, pubKey: Bytes): Promise<string> {
  return confirmationCode(await inviteConfirmationMac(confirm, inviteId, tokenHash, memberId, pubKey));
}

// --- chave ECDH do membro (B3) -----------------------------------------------------------------------------------------------------

export interface MemberKey {
  publicKey: Bytes;
  /** ECDH P-256, não extraível, só `deriveBits`. */
  privateKey: CryptoKey;
  /** IV ‖ AES-GCM(wrapKey, pkcs8), para guardar no cofre do morador. */
  wrapped: Bytes;
}

/**
 * Par ECDH do membro: a privada nasce extraível só para ser embrulhada com a chave do cofre local; depois é
 * reimportada como não extraível e o pkcs8 é zerado.
 */
export async function generateMemberKey(wrapKey: CryptoKey, aad: string): Promise<MemberKey> {
  const pair = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  try {
    const wrapped = await gcmSeal(wrapKey, pkcs8, encoder.encode(aad));
    const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, ECDH, false, ['deriveBits']);
    return { publicKey, privateKey, wrapped };
  } finally {
    pkcs8.fill(0);
  }
}

/** Reabre a privada do membro (não extraível). null se não abrir. */
export async function openMemberKey(wrapKey: CryptoKey, aad: string, wrapped: Bytes): Promise<CryptoKey | null> {
  const pkcs8 = await gcmOpen(wrapKey, wrapped, encoder.encode(aad));
  if (pkcs8 === null) return null;
  try {
    return await crypto.subtle.importKey('pkcs8', pkcs8, ECDH, false, ['deriveBits']);
  } catch {
    return null;
  } finally {
    pkcs8.fill(0);
  }
}

// --- envelope (2.4) -------------------------------------------------------------------------------------------------------------------

export interface SealedEnvelope {
  /** ephPub(65) ‖ IV ‖ cifra: sempre 605 B. */
  env: Bytes;
  /** Ausente só na primeira entrega. */
  sig?: Bytes;
}

async function envelopeKey(ecdhBits: ArrayBuffer, extra: Bytes | undefined, ctx: Bytes): Promise<CryptoKey> {
  const bits = new Uint8Array(ecdhBits);
  const ikm = concat(bits, extra ?? new Uint8Array(0));
  try {
    const material = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: ctx },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  } finally {
    ikm.fill(0);
    bits.fill(0);
  }
}

function payloadMatches(p: EnvelopePayload, ids: EnvelopeIds): boolean {
  return p.condoId === ids.condoId && p.tag === toHex(ids.tag) && p.gen === ids.gen;
}

/**
 * A entrega só vai para um membro do cartão: o `memberId` e o `pkh` da chave pública têm de bater com o membro do
 * cartão autenticado e o `pkh` não pode estar em `revoked`. Fecha a troca de `pubKey` pelo servidor.
 */
async function checkRecipient(ids: EnvelopeIds, member: UnitMember, revoked: readonly RevokedEntry[], memberPub: Bytes): Promise<void> {
  if (member.id !== ids.memberId || revoked.some((e) => e.pkh === member.pkh) || (await memberPkh(memberPub)) !== member.pkh) {
    throw new UnitDeliveryRefusedError();
  }
}

async function sealEnvelopeWith(
  kind: EnvelopeKind,
  ids: EnvelopeIds,
  memberPub: Bytes,
  payload: EnvelopePayload,
  extra: Bytes | undefined,
): Promise<{ env: Bytes; ctx: Bytes }> {
  const parsed = parseEnvelopePayload(payload);
  if (parsed === null || !payloadMatches(parsed, ids)) throw new UnitFormatError('conteúdo do envelope inválido');
  const json = encoder.encode(JSON.stringify(parsed)); // contém K_u
  const framed = padFrame(json, ENVELOPE_PLAIN_BYTES);
  try {
    if (framed === null) throw new UnitFormatError('conteúdo do envelope grande demais');
    const memberKey = await crypto.subtle.importKey('raw', fixed('memberPub', memberPub, EC_PUB_BYTES), ECDH, false, []);
    const eph = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
    const ephPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
    const ctx = encodeEnvelopeCtx(kind, ids, ephPub, memberPub);
    const key = await envelopeKey(await crypto.subtle.deriveBits({ name: 'ECDH', public: memberKey }, eph.privateKey, 256), extra, ctx);
    return { env: concat(ephPub, await gcmSeal(key, framed, ctx)), ctx };
  } finally {
    json.fill(0);
    framed?.fill(0);
  }
}

/**
 * Primeira entrega (no convite): amarrada a S por `bind`, leva a `ksPub` e não tem assinatura. Só aceita uma Ks
 * conferida por `checkedKsPub` (N1): a `ksPub` que vai no envelope é a de dentro de `sign`.
 * `member` e `revoked` vêm do cartão autenticado; `memberPub` tem de ser a chave dele (`UnitDeliveryRefusedError`).
 */
export async function sealFirstEnvelope(
  ids: EnvelopeIds,
  member: UnitMember,
  revoked: readonly RevokedEntry[],
  memberPub: Bytes,
  payload: Omit<EnvelopePayload, 'ksPub'>,
  bind: Bytes,
  checked: CheckedSigningKey,
): Promise<SealedEnvelope> {
  fixed('bind', bind, 32);
  await checkRecipient(ids, member, revoked, memberPub);
  const { env } = await sealEnvelopeWith('first', ids, memberPub, { ...payload, ksPub: toBase64Url(checked.ksPub) }, bind);
  return { env };
}

/** Trocas de geração: sem `extra`, sem `ksPub`, assinada por Ks. Mesma regra de destinatário da primeira. */
export async function sealNextEnvelope(
  ids: EnvelopeIds,
  member: UnitMember,
  revoked: readonly RevokedEntry[],
  memberPub: Bytes,
  payload: Omit<EnvelopePayload, 'ksPub'>,
  ks: CryptoKey,
): Promise<SealedEnvelope> {
  await checkRecipient(ids, member, revoked, memberPub);
  const { env, ctx } = await sealEnvelopeWith('next', ids, memberPub, payload, undefined);
  return { env, sig: await signMessage(ks, await encodeDeliveryMessage(ctx, env)) };
}

async function openEnvelopeWith(
  kind: EnvelopeKind,
  memberPrivate: CryptoKey,
  memberPub: Bytes,
  ids: EnvelopeIds,
  env: Bytes,
  extra: Bytes | undefined,
): Promise<EnvelopePayload | null> {
  if (env.length !== ENVELOPE_BLOB_BYTES) return null;
  try {
    const ephPub = env.slice(0, EC_PUB_BYTES);
    const ctx = encodeEnvelopeCtx(kind, ids, ephPub, memberPub);
    const eph = await crypto.subtle.importKey('raw', ephPub, ECDH, false, []);
    const key = await envelopeKey(await crypto.subtle.deriveBits({ name: 'ECDH', public: eph }, memberPrivate, 256), extra, ctx);
    const framed = await gcmOpen(key, env.subarray(EC_PUB_BYTES), ctx);
    if (framed === null) return null;
    const json = unpadFrame(framed);
    try {
      const payload = json === null ? null : parseJson(json, parseEnvelopePayload);
      return payload !== null && payloadMatches(payload, ids) ? payload : null;
    } finally {
      framed.fill(0);
      json?.fill(0);
    }
  } catch {
    return null;
  }
}

/**
 * Primeira entrega: abre com S (`bind`). Exige `ksPub` no conteúdo, que o morador fixa. null se algo falhar.
 * O morador aceita a primeira entrega uma única vez e apaga S e `bind` em seguida.
 */
export async function openFirstEnvelope(memberPrivate: CryptoKey, memberPub: Bytes, ids: EnvelopeIds, env: Bytes, bind: Bytes): Promise<EnvelopePayload | null> {
  const payload = await openEnvelopeWith('first', memberPrivate, memberPub, ids, env, fixed('bind', bind, 32));
  return payload !== null && payload.ksPub !== undefined ? payload : null;
}

/** Trocas de geração: exige assinatura válida da `ksPub` fixada (conferida antes de decifrar) e conteúdo sem `ksPub`. */
export async function openNextEnvelope(
  memberPrivate: CryptoKey,
  memberPub: Bytes,
  ids: EnvelopeIds,
  env: Bytes,
  sig: Bytes | null | undefined,
  pinnedKsPub: Bytes,
): Promise<EnvelopePayload | null> {
  if (!sig || env.length !== ENVELOPE_BLOB_BYTES || !isUuid(ids.condoId) || !isUuid(ids.memberId)) return null;
  const ctx = encodeEnvelopeCtx('next', ids, env.slice(0, EC_PUB_BYTES), memberPub);
  if (!(await verifyMessage(pinnedKsPub, await encodeDeliveryMessage(ctx, env), sig))) return null;
  const payload = await openEnvelopeWith('next', memberPrivate, memberPub, ids, env, undefined);
  return payload !== null && payload.ksPub === undefined ? payload : null;
}
