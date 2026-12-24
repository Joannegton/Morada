import type { Carrier, EventAction, PackageStatus } from '../../shared/domain/types.ts';
import type { Role } from '../../shared/domain/permissions.ts';
import { ApiError, request, requestBlob, type ApiResult } from './client';

/** Encomenda como o servidor devolve (a assinatura vem à parte, só para quem pode ver: `signatureVisible`). */
export interface PackageView {
  id: string;
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipientName: string;
  status: PackageStatus;
  receivedAt: string;
  receivedBy: string | null;
  deliveredAt: string | null;
  closedBy: string | null;
  pickedUpBy: string | null;
  closedReason: string | null;
  hasSignature: boolean;
  signatureVisible: boolean;
  returnSuggested: boolean;
}

export interface EventView {
  at: string;
  by: string;
  role: Role;
  action: EventAction;
  detail: string | null;
}

export interface SummaryView {
  since: string;
  received: number;
  delivered: number;
  returned: number;
  cancelled: number;
  waitingNow: number;
  staleNow: number;
  avgPickupMs: number | null;
}

export interface HistoryQuery {
  q: string;
  status: PackageStatus | '';
  block: string;
  /** Início do período (receivedAt >=), ISO; vazio = tudo. */
  from: string;
  cursor: string | null;
}

/** `clientOpId` é gerado por operação e reenviado igual no retry: o servidor não duplica. */
export interface ReceiveInput {
  clientOpId: string;
  code: string;
  carrier: Carrier;
  block: string;
  unit: string;
  recipientName: string;
}

export interface DeliverInput {
  clientOpId: string;
  ids: string[];
  pickedUpBy: string;
  png: Uint8Array;
}

const enc = encodeURIComponent;

/** Corpo de uma resposta 2xx com conteúdo; sem corpo é falha do servidor, nunca um `undefined` na tela. */
function payloadOf<T>(r: ApiResult<T>): T {
  if (r.data === null) throw new ApiError(r.status, 'erro_servidor', 'Algo deu errado. Tente novamente.');
  return r.data;
}

/** PNG em base64 padrão (com `=`), em blocos para não estourar a pilha. */
export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Pendentes. Com `etag` igual ao atual, o servidor responde 304 e `items` volta `null` (nada mudou). */
export async function pending(etag: string | null): Promise<{ items: PackageView[] | null; etag: string | null }> {
  const r = await request<{ items: PackageView[] }>('GET', '/packages/pending', { etag });
  return { items: r.data ? r.data.items : null, etag: r.status === 304 ? etag : r.etag };
}

export async function receive(input: ReceiveInput): Promise<PackageView> {
  const r = await request<{ package: PackageView }>('POST', '/packages', { body: input });
  return payloadOf(r).package;
}

export async function deliver(input: DeliverInput): Promise<PackageView[]> {
  const body = { clientOpId: input.clientOpId, ids: input.ids, pickedUpBy: input.pickedUpBy, signaturePng: toBase64(input.png) };
  const r = await request<{ packages: PackageView[] }>('POST', '/deliveries', { body });
  return payloadOf(r).packages;
}

async function one(path: string, body?: unknown): Promise<PackageView> {
  const r = await request<{ package: PackageView }>('POST', path, body === undefined ? {} : { body });
  return payloadOf(r).package;
}

export const undo = (id: string): Promise<PackageView> => one(`/packages/${enc(id)}/undo`);
export const changeUnit = (id: string, block: string, unit: string): Promise<PackageView> => one(`/packages/${enc(id)}/unit`, { block, unit });
export const returnPackage = (id: string, reason: string): Promise<PackageView> => one(`/packages/${enc(id)}/return`, { reason });
export const cancelPackage = (id: string, reason: string): Promise<PackageView> => one(`/packages/${enc(id)}/cancel`, { reason });

/** Devolução em lote (administração): tudo ou nada. */
export async function returnMany(ids: string[], reason: string): Promise<PackageView[]> {
  const r = await request<{ items: PackageView[] }>('POST', '/packages/close-many', { body: { ids, reason } });
  return payloadOf(r).items;
}

export async function history(f: HistoryQuery): Promise<{ items: PackageView[]; nextCursor: string | null }> {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.status) p.set('status', f.status);
  if (f.block) p.set('block', f.block);
  if (f.from) p.set('from', f.from);
  if (f.cursor) p.set('cursor', f.cursor);
  const qs = p.toString();
  const r = await request<{ items: PackageView[]; nextCursor: string | null }>('GET', `/packages/history${qs ? `?${qs}` : ''}`);
  return payloadOf(r);
}

export async function detail(id: string): Promise<{ package: PackageView; events: EventView[] }> {
  const r = await request<{ package: PackageView; events: EventView[] }>('GET', `/packages/${enc(id)}`);
  return payloadOf(r);
}

/** PNG da assinatura (S12: o servidor recusa com 403 a quem não pode ver). */
export const signature = (id: string): Promise<Blob> => requestBlob(`/packages/${enc(id)}/signature`);

export async function summary(since: string): Promise<SummaryView> {
  const r = await request<SummaryView>('GET', `/summary?since=${enc(since)}`);
  return payloadOf(r);
}
