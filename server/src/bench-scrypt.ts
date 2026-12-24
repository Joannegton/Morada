import { randomBytes } from 'node:crypto';
import { DEFAULT_SCRYPT_PARAMS, scryptDerive, type ScryptParams } from './password.ts';

/**
 * Mede o custo do scrypt (S10) na máquina em que roda: imprime ms por hash, sozinho e com 2 em paralelo (a concorrência da API).
 * Alvo na VPS: 100 a 300 ms. Uso: `npm run bench:scrypt` ou, no contêiner, `docker compose run --rm --entrypoint node support src/bench-scrypt.ts`.
 * Opcional: `--logN 15 --r 8 --p 3 --n 10` para testar outros parâmetros (sem gravar nada).
 */
function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  if (!Number.isInteger(v) || v < 1) throw new Error(`--${name} inválido`);
  return v;
}

const params: ScryptParams = { logN: arg('logN', DEFAULT_SCRYPT_PARAMS.logN), r: arg('r', DEFAULT_SCRYPT_PARAMS.r), p: arg('p', DEFAULT_SCRYPT_PARAMS.p) };
const rounds = arg('n', 10);
const salt = randomBytes(16);

async function once(): Promise<number> {
  const t = performance.now();
  await scryptDerive('Senha-de-medicao-1!', salt, params);
  return performance.now() - t;
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

await once(); // aquecimento
const solo: number[] = [];
for (let i = 0; i < rounds; i++) solo.push(await once());
const par: number[] = [];
for (let i = 0; i < rounds; i++) par.push(...(await Promise.all([once(), once()])));

console.log(`scrypt N=2^${params.logN} r=${params.r} p=${params.p} (${rounds} rodadas)`);
console.log(`  um por vez:   mediana ${median(solo).toFixed(0)} ms/hash`);
console.log(`  dois juntos:  mediana ${median(par).toFixed(0)} ms/hash (concorrência da API)`);
const m = median(solo);
console.log(m < 100 ? 'abaixo do alvo (100-300 ms): considere subir o custo (logN)' : m > 300 ? 'acima do alvo (100-300 ms): reduza p ou logN' : 'dentro do alvo (100-300 ms)');
