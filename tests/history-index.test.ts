import { describe, expect, it } from 'vitest';
import { buildHistoryIndex, countSince, filterIndexed, visibleCount, type HistoryFilter } from '../src/domain/history-filter';
import type { PackageRecord, PackageStatus } from '../src/domain/types';
import { filterHistoryOracle } from './helpers/history-oracle';

/** Gerador pseudoaleatório determinístico (mulberry32), para o teste não oscilar. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = ['José Antônio', 'Maria Souza', 'Ângela Çelik', 'joao pereira', 'Ana  Lima', 'Zé', ''];
const BLOCKS = ['', 'A', 'B', 'C1', '10'];
const STATUSES: PackageStatus[] = ['aguardando', 'entregue', 'devolvido', 'cancelado'];
const NOW = new Date('2026-06-15T12:00:00.000Z');

function synthetic(n: number, seed: number): PackageRecord[] {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const out: PackageRecord[] = [];
  for (let i = 0; i < n; i++) {
    // Muitos empates de data (hora cheia) e algumas datas inválidas.
    const day = Math.floor(r() * 730);
    const receivedAt = r() < 0.01 ? 'invalida' : new Date(NOW.getTime() - day * 86_400_000 - Math.floor(r() * 3) * 3_600_000).toISOString();
    const status = pick(STATUSES);
    const picked = status === 'entregue' ? pick(NAMES) : undefined;
    out.push({
      id: `id-${i.toString(36).padStart(6, '0')}`,
      code: `BR${Math.floor(r() * 1e6)}XY`,
      carrier: 'outra',
      block: pick(BLOCKS),
      unit: String(100 + Math.floor(r() * 400)),
      recipientName: pick(NAMES),
      status,
      receivedAt,
      receivedBy: 'P',
      ...(picked !== undefined ? { pickedUpBy: picked } : {}),
      events: [],
    });
  }
  return out;
}

describe('filterIndexed', () => {
  it('equivale ao oráculo com dados aleatórios', () => {
    const r = rng(7);
    const data = synthetic(1500, 42);
    const index = buildHistoryIndex(data);
    const queries = ['', 'jose', 'JOSÉ ANTONIO', 'souza', 'angela', 'br12', '123', '250', 'a 250', 'B-300', 'c1 101', '-', 'xy', 'ana lima', '  maria  '];
    const periods = [undefined, 'tudo', 'hoje', '7d', '30d'] as const;
    for (let i = 0; i < 300; i++) {
      const filter: HistoryFilter = {
        query: queries[Math.floor(r() * queries.length)] as string,
        status: r() < 0.5 ? '' : (STATUSES[Math.floor(r() * STATUSES.length)] as PackageStatus),
        block: r() < 0.6 ? '' : (BLOCKS[Math.floor(r() * BLOCKS.length)] as string),
        ...(r() < 0.9 ? { period: periods[Math.floor(r() * periods.length)] as 'tudo' } : {}),
      };
      const now = new Date(NOW.getTime() + Math.floor(r() * 400) * 86_400_000);
      const expected = filterHistoryOracle(data, filter, now).map((p) => p.id);
      expect(filterIndexed(index, filter, now).map((p) => p.id)).toEqual(expected);
    }
  });

  it('o índice sai ordenado: mais recente primeiro, empate por id, data inválida por último', () => {
    const base: Omit<PackageRecord, 'id' | 'receivedAt'> = { code: 'C', carrier: 'outra', block: '', unit: '1', recipientName: '', status: 'aguardando', receivedBy: 'P', events: [] };
    const index = buildHistoryIndex([
      { ...base, id: 'b', receivedAt: '2026-01-01T10:00:00.000Z' },
      { ...base, id: 'x', receivedAt: 'lixo' },
      { ...base, id: 'a', receivedAt: '2026-01-01T10:00:00.000Z' },
      { ...base, id: 'c', receivedAt: '2026-02-01T10:00:00.000Z' },
    ]);
    expect(filterIndexed(index, { query: '', status: '', block: '' }).map((p) => p.id)).toEqual(['c', 'a', 'b', 'x']);
    expect(filterIndexed(index, { query: '', status: '', block: '', period: '30d' }, new Date('2026-02-05T00:00:00.000Z')).map((p) => p.id)).toEqual(['c']);
  });

  it('limite do período é inclusivo (time === since) e a busca binária conta o prefixo certo', () => {
    const base: Omit<PackageRecord, 'id' | 'receivedAt'> = { code: 'C', carrier: 'outra', block: '', unit: '1', recipientName: '', status: 'aguardando', receivedBy: 'P', events: [] };
    const at = (ms: number) => new Date(ms).toISOString();
    const since = Date.parse('2026-03-01T00:00:00.000Z');
    const index = buildHistoryIndex([
      { ...base, id: 'novo', receivedAt: at(since + 1) },
      { ...base, id: 'borda', receivedAt: at(since) },
      { ...base, id: 'antes', receivedAt: at(since - 1) },
      { ...base, id: 'ruim', receivedAt: 'lixo' },
    ]);
    expect(countSince(index, since)).toBe(2);
    expect(countSince(index, since + 2)).toBe(0);
    expect(countSince(index, -Infinity)).toBe(4);
    expect(countSince([], since)).toBe(0);
  });

  it('teto de itens renderizados', () => {
    expect(visibleCount(100, 50)).toBe(50);
    expect(visibleCount(100, 1000)).toBe(100);
    expect(visibleCount(600, 1000)).toBe(500);
    expect(visibleCount(500, 500)).toBe(500);
    expect(visibleCount(100, 0)).toBe(0);
    expect(visibleCount(1000, 20_000, 300)).toBe(300);
  });

  it('desempenho com 20 mil registros (mediana de 7 execuções, após aquecimento)', { timeout: 60_000 }, () => {
    const data = synthetic(20_000, 99);
    const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Infinity;
    const time = (fn: () => void): number => {
      const t = performance.now();
      fn();
      return performance.now() - t;
    };
    const searches: HistoryFilter[] = [
      { query: 'souza', status: '', block: '', period: '30d' },
      { query: 'b 250', status: '', block: '' },
    ];
    let index = buildHistoryIndex(data);
    const run = () => searches.forEach((s) => filterIndexed(index, s, NOW));
    // Aquecimento (JIT) antes de medir.
    buildHistoryIndex(data);
    run();
    const builds: number[] = [];
    const filters: number[] = [];
    for (let i = 0; i < 7; i++) {
      builds.push(time(() => (index = buildHistoryIndex(data))));
      filters.push(time(run) / searches.length);
    }
    const build = median(builds);
    const filter = median(filters);
    console.info(`[ID-052] 20k registros, mediana de 7: índice ${build.toFixed(1)} ms; filtro ${filter.toFixed(2)} ms`);
    expect(build).toBeLessThan(1000);
    expect(filter).toBeLessThan(150);
  });
});
