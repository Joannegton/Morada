import type { ProjectedItem } from '../../shared/domain/unit-projection.ts';
import { request } from './client';

export interface MyPackages {
  label: string;
  asOf: number;
  items: ProjectedItem[];
  overflow: boolean;
}

/** Encomendas do apto do morador (o servidor usa o apto da sessão). Nada fica guardado no aparelho. */
export async function myPackages(): Promise<MyPackages> {
  return (await request<MyPackages>('GET', '/me/packages')).data as MyPackages;
}
