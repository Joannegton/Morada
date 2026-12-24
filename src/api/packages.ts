import { request } from './client';

/** Encomenda como o servidor devolve (sem assinatura nem trilha). */
export interface PackageView {
  id: string;
  code: string;
  carrier: 'mercado_livre' | 'correios' | 'outra';
  block: string;
  unit: string;
  recipientName: string;
  status: 'aguardando' | 'entregue' | 'devolvido' | 'cancelado';
  receivedAt: string;
  receivedBy: string | null;
  returnSuggested: boolean;
}

/** Pendentes. Com `etag` igual ao atual, o servidor responde 304 e `items` volta `null` (nada mudou). */
export async function pending(etag: string | null): Promise<{ items: PackageView[] | null; etag: string | null }> {
  const r = await request<{ items: PackageView[] }>('GET', '/packages/pending', { etag });
  return { items: r.data ? r.data.items : null, etag: r.status === 304 ? etag : r.etag };
}
