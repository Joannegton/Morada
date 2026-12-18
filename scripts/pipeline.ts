/**
 * Pipeline autônomo: produto → arquiteto → dev → testes (unit + e2e) → revisão → Pull Request.
 *
 * Uso:
 *   npm run pipeline                      próxima feature do backlog.md
 *   npm run pipeline -- "descrição"       uma tarefa específica
 *   npm run pipeline -- --manutencao      dependências, npm audit, cobertura de testes
 *   npm run pipeline -- --vezes 3         repete com as próximas features (cada uma vira um PR)
 *   npm run pipeline -- --local           sem push/PR: commit na branch e relatório em relatorios/
 *                                         (automático quando GITHUB_TOKEN não está definido)
 *
 * Requer: ANTHROPIC_API_KEY e GITHUB_TOKEN (permissão "Pull requests: write" e "Contents: write")
 * no ambiente, e o remoto "origin" apontando para o GitHub.
 *
 * O script nunca faz merge e nunca faz push na main: cada feature vai para uma branch e vira um PR.
 */
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { execSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const MAIN = process.env.PIPELINE_MAIN_BRANCH ?? 'main';
const MAX_TENTATIVAS = Number(process.env.PIPELINE_MAX_TENTATIVAS ?? 3);
const ORCAMENTO_ETAPA_USD = Number(process.env.PIPELINE_ORCAMENTO_ETAPA_USD ?? 3);
const ORCAMENTO_TOTAL_USD = Number(process.env.PIPELINE_ORCAMENTO_TOTAL_USD ?? 25);

const LOCAL = process.argv.includes('--local') || !process.env.GITHUB_TOKEN;

let custoTotal = 0;

// ---------- utilidades ----------

function log(msg: string) {
  console.log(`\n\x1b[36m[pipeline]\x1b[0m ${msg}`);
}

function sh(cmd: string): string {
  return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Roda um comando de verificação e devolve sucesso + saída (cortada) sem lançar erro. */
function verificar(cmd: string): { ok: boolean; saida: string } {
  const r = spawnSync(cmd, { cwd: ROOT, shell: true, encoding: 'utf8', env: { ...process.env, CI: '1' } });
  const saida = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
  return { ok: r.status === 0, saida: saida.slice(-6000) };
}

/** Lê .claude/agents/<nome>.md e devolve o prompt (corpo) e o modelo do frontmatter. */
function carregarAgente(nome: string): { prompt: string; model?: string } {
  const raw = readFileSync(join(ROOT, '.claude', 'agents', `${nome}.md`), 'utf8');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m?.[1] || m[2] === undefined) return { prompt: raw };
  const model = m[1].match(/^model:\s*(\S+)/m)?.[1];
  return { prompt: m[2].trim(), model };
}

const LEITURA = ['Read', 'Grep', 'Glob'];
const ESCRITA = [...LEITURA, 'Edit', 'Write'];
const VERIFICACAO = [
  'Bash(npm run typecheck)',
  'Bash(npm test:*)',
  'Bash(npm run test:*)',
  'Bash(npm run build)',
  'Bash(npm run e2e:*)',
  'Bash(npx vitest:*)',
  'Bash(npx playwright test:*)',
  'Bash(npm audit:*)',
  'Bash(npm outdated:*)',
  'Bash(git diff:*)',
  'Bash(git status:*)',
  'Bash(git log:*)',
];

type Etapa = {
  agente: string;
  tarefa: string;
  ferramentas: string[];
  schema?: Record<string, unknown>;
};

/** Executa um agente como sessão própria do Claude Code e devolve o texto final (ou o JSON estruturado). */
async function rodar<T = string>({ agente, tarefa, ferramentas, schema }: Etapa): Promise<T> {
  if (custoTotal >= ORCAMENTO_TOTAL_USD) {
    throw new Error(`Orçamento total de US$ ${ORCAMENTO_TOTAL_USD} atingido. Parei antes de "${agente}".`);
  }
  const { prompt, model } = carregarAgente(agente);
  log(`▶ ${agente}`);

  const options: Options = {
    cwd: ROOT,
    model: model === 'opus' || model === 'sonnet' || model === 'haiku' ? model : undefined,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: prompt },
    settingSources: ['project'], // carrega CLAUDE.md
    allowedTools: ferramentas,
    permissionMode: 'dontAsk', // o que não está em allowedTools é negado, sem perguntar
    maxBudgetUsd: Math.min(ORCAMENTO_ETAPA_USD, ORCAMENTO_TOTAL_USD - custoTotal),
    maxTurns: 80,
    ...(schema ? { outputFormat: { type: 'json_schema' as const, schema } } : {}),
  };

  let final: { texto: string; estruturado?: unknown } | null = null;
  for await (const msg of query({ prompt: tarefa, options })) {
    if (msg.type === 'assistant') {
      for (const bloco of msg.message.content) {
        if (bloco.type === 'tool_use') process.stdout.write(`  · ${bloco.name}\n`);
      }
    }
    if (msg.type === 'result') {
      custoTotal += msg.total_cost_usd ?? 0;
      if (msg.subtype !== 'success' || msg.is_error) {
        throw new Error(`Agente "${agente}" terminou com erro (${msg.subtype}).`);
      }
      final = { texto: msg.result, estruturado: msg.structured_output };
    }
  }
  if (!final) throw new Error(`Agente "${agente}" não devolveu resultado.`);
  log(`✔ ${agente} (custo acumulado US$ ${custoTotal.toFixed(2)})`);
  return (schema ? final.estruturado : final.texto) as T;
}

// ---------- GitHub ----------

function repoGithub(): { owner: string; repo: string } {
  const url = sh('git remote get-url origin');
  const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(\.git)?$/);
  if (!m?.[1] || !m[2]) throw new Error(`O remoto "origin" não é do GitHub: ${url}`);
  return { owner: m[1], repo: m[2] };
}

async function abrirPR(branch: string, titulo: string, corpo: string, rascunho: boolean): Promise<string> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN não definido; a branch foi enviada, mas o PR não foi aberto.');
  const { owner, repo } = repoGithub();
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'portaria-encomendas-pipeline',
    },
    body: JSON.stringify({ title: titulo, head: branch, base: MAIN, body: corpo, draft: rascunho }),
  });
  if (!res.ok) throw new Error(`GitHub recusou o PR (${res.status}): ${await res.text()}`);
  return ((await res.json()) as { html_url: string }).html_url;
}

// ---------- fluxo ----------

type Feature = { id: string; titulo: string; slug: string; descricao: string; criterios: string[] };
type Revisao = { aprovado: boolean; bloqueantes: string[]; sugestoes: string[] };

const SCHEMA_FEATURE = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'ID do item no backlog, ex.: ID-004' },
    titulo: { type: 'string' },
    slug: { type: 'string', description: 'kebab-case, só [a-z0-9-], até 40 caracteres' },
    descricao: { type: 'string' },
    criterios: { type: 'array', items: { type: 'string' } },
  },
  required: ['id', 'titulo', 'slug', 'descricao', 'criterios'],
};

const SCHEMA_REVISAO = {
  type: 'object',
  properties: {
    aprovado: { type: 'boolean', description: 'false se houver qualquer achado bloqueante' },
    bloqueantes: { type: 'array', items: { type: 'string' }, description: 'bugs, falhas de segurança, regras do CLAUDE.md violadas' },
    sugestoes: { type: 'array', items: { type: 'string' }, description: 'melhorias não bloqueantes' },
  },
  required: ['aprovado', 'bloqueantes', 'sugestoes'],
};

function garantirRepositorioLimpo() {
  if (sh('git status --porcelain')) {
    throw new Error('Há alterações não commitadas. Faça commit ou descarte antes de rodar o pipeline.');
  }
  sh(`git checkout ${MAIN}`);
  if (LOCAL) return;
  try {
    sh(`git pull --ff-only origin ${MAIN}`);
  } catch {
    log('Aviso: não consegui atualizar a main a partir do origin; seguindo com a versão local.');
  }
}

async function escolherFeature(args: string[]): Promise<Feature> {
  if (args.includes('--manutencao')) {
    return {
      id: 'MANUT',
      titulo: 'Manutenção: dependências, segurança e cobertura de testes',
      slug: `manutencao-${new Date().toISOString().slice(0, 10)}`,
      descricao:
        'Rode npm audit e npm outdated. Atualize dependências com correções de segurança ou versões patch/minor seguras ' +
        '(o dev pode rodar npm install para isso). Aumente a cobertura de testes nas áreas mais críticas (crypto, db, backup). ' +
        'Corrija avisos do typecheck. Não mude comportamento do app.',
      criterios: ['npm audit sem vulnerabilidades altas/críticas', 'typecheck, testes e e2e passando'],
    };
  }
  const livre = args.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a)).join(' ').trim();
  if (livre) {
    return rodar<Feature>({
      agente: 'produto',
      tarefa: `O usuário pediu esta tarefa: "${livre}". Adicione-a ao topo de "A fazer" no backlog.md com critérios de aceite e devolva-a.`,
      ferramentas: ESCRITA,
      schema: SCHEMA_FEATURE,
    });
  }
  return rodar<Feature>({
    agente: 'produto',
    tarefa:
      'Revise o backlog.md (complete-o se tiver menos de 5 itens em "A fazer", analisando o app) e devolva a próxima feature a ser feita.',
    ferramentas: ESCRITA,
    schema: SCHEMA_FEATURE,
  });
}

async function executarFeature(args: string[]): Promise<void> {
  garantirRepositorioLimpo();
  const feature = await escolherFeature(args);
  const slug = feature.slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
  const branch = `${feature.id === 'MANUT' ? 'chore' : 'feature'}/${slug}`;
  sh(`git checkout -b ${branch}`);
  log(`Feature: ${feature.id} ${feature.titulo} → branch ${branch}`);

  const especificacao =
    `${feature.id} — ${feature.titulo}\n\n${feature.descricao}\n\nCritérios de aceite:\n` +
    feature.criterios.map((c, i) => `${i + 1}. ${c}`).join('\n');

  const plano = await rodar({
    agente: 'arquiteto',
    tarefa: `Planeje a implementação desta tarefa:\n\n${especificacao}`,
    ferramentas: [...LEITURA, ...VERIFICACAO],
  });

  const devFerramentas =
    feature.id === 'MANUT' ? [...ESCRITA, ...VERIFICACAO, 'Bash(npm install:*)', 'Bash(npm update:*)'] : [...ESCRITA, ...VERIFICACAO];

  await rodar({
    agente: 'dev',
    tarefa: `Implemente a tarefa abaixo seguindo o plano do arquiteto.\n\n# Tarefa\n${especificacao}\n\n# Plano\n${plano}`,
    ferramentas: devFerramentas,
  });

  await rodar({
    agente: 'testador',
    tarefa: `Escreva testes unitários (tests/) para a mudança recém-implementada:\n\n${especificacao}\n\nVeja o que mudou com git diff.`,
    ferramentas: [...ESCRITA, ...VERIFICACAO],
  });

  await rodar({
    agente: 'e2e',
    tarefa: `Se a mudança abaixo afeta algum fluxo visível, cubra-a com testes Playwright em e2e/. Se não afeta, só rode a suíte.\n\n${especificacao}`,
    ferramentas: [...ESCRITA, ...VERIFICACAO],
  });

  let revisoes: { revisor: Revisao; seguranca: Revisao } | null = null;
  type Checagem = { ok: boolean; saida: string };
  let checagens: { typecheck: Checagem; testes: Checagem; e2e: Checagem };
  let tentativa = 1;

  while (true) {
    checagens = { typecheck: verificar('npm run typecheck'), testes: verificar('npm test'), e2e: verificar('npm run e2e') };
    const falhas = Object.entries(checagens).filter(([, r]) => !r.ok);

    if (falhas.length === 0) {
      const [revisor, seguranca] = await Promise.all([
        rodar<Revisao>({
          agente: 'revisor',
          tarefa: `Revise as mudanças desta branch (git diff ${MAIN}...HEAD e git diff) para a tarefa:\n\n${especificacao}`,
          ferramentas: [...LEITURA, ...VERIFICACAO],
          schema: SCHEMA_REVISAO,
        }),
        rodar<Revisao>({
          agente: 'seguranca',
          tarefa: `Revise a segurança e LGPD das mudanças desta branch (git diff ${MAIN}...HEAD e git diff) para a tarefa:\n\n${especificacao}`,
          ferramentas: [...LEITURA, ...VERIFICACAO],
          schema: SCHEMA_REVISAO,
        }),
      ]);
      revisoes = { revisor, seguranca };
      if (revisor.aprovado && seguranca.aprovado) break;
    }

    if (tentativa >= MAX_TENTATIVAS) {
      log(`Não ficou aprovado após ${MAX_TENTATIVAS} tentativas. O PR será aberto como rascunho.`);
      break;
    }
    tentativa++;

    const problemas = [
      ...falhas.map(([nome, r]) => `## ${nome} falhou\n\`\`\`\n${r.saida}\n\`\`\``),
      ...(falhas.length === 0 && revisoes
        ? [
            `## Revisor: bloqueantes\n${revisoes.revisor.bloqueantes.map((b) => `- ${b}`).join('\n') || '- nenhum'}`,
            `## Segurança: bloqueantes\n${revisoes.seguranca.bloqueantes.map((b) => `- ${b}`).join('\n') || '- nenhum'}`,
          ]
        : []),
    ].join('\n\n');

    await rodar({
      agente: 'dev',
      tarefa: `Corrija os problemas abaixo na implementação da tarefa (tentativa ${tentativa} de ${MAX_TENTATIVAS}). Se um teste estiver errado, e não o código, ajuste o teste.\n\n# Tarefa\n${especificacao}\n\n# Problemas\n${problemas}`,
      ferramentas: [...ESCRITA, ...VERIFICACAO],
    });
  }

  const tudoOk =
    Object.values(checagens).every((r) => r.ok) && !!revisoes && revisoes.revisor.aprovado && revisoes.seguranca.aprovado;

  await rodar({
    agente: 'produto',
    tarefa: `Mova o item ${feature.id} para "Feito" no backlog.md, com a referência "branch ${branch}"${tudoOk ? '' : ' e a nota "(PR rascunho, precisa de atenção)"'}. Se o ID for MANUT, apenas registre a manutenção em "Feito".`,
    ferramentas: ESCRITA,
  });

  sh('git add -A');
  const msgCommit = `${feature.id === 'MANUT' ? 'chore' : 'feat'}: ${feature.titulo}\n\n${feature.id}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`;
  spawnSync('git', ['commit', '-m', msgCommit], { cwd: ROOT, stdio: 'inherit' });

  const status = (ok: boolean) => (ok ? '✅' : '❌');
  const lista = (itens: string[]) => (itens.length ? itens.map((i) => `- ${i}`).join('\n') : '- nenhum');
  const corpo = [
    `## ${feature.id} — ${feature.titulo}`,
    feature.descricao,
    `### Critérios de aceite\n${lista(feature.criterios)}`,
    `### Verificações\n| Etapa | Resultado |\n|---|---|\n| Typecheck | ${status(checagens.typecheck.ok)} |\n| Testes unitários | ${status(checagens.testes.ok)} |\n| E2E (Playwright) | ${status(checagens.e2e.ok)} |\n| Revisor | ${status(!!revisoes?.revisor.aprovado)} |\n| Segurança | ${status(!!revisoes?.seguranca.aprovado)} |`,
    revisoes
      ? `### Pendências bloqueantes\n${lista([...revisoes.revisor.bloqueantes, ...revisoes.seguranca.bloqueantes])}\n\n### Sugestões (não bloqueantes)\n${lista([...revisoes.revisor.sugestoes, ...revisoes.seguranca.sugestoes])}`
      : '',
    `<details><summary>Plano do arquiteto</summary>\n\n${plano}\n\n</details>`,
    `Tentativas de correção: ${tentativa} · Custo: US$ ${custoTotal.toFixed(2)}`,
    tudoOk ? '' : '> ⚠️ **Rascunho:** o pipeline não conseguiu deixar tudo aprovado. Veja as pendências acima.',
    '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
  ]
    .filter(Boolean)
    .join('\n\n');

  if (LOCAL) {
    const arquivo = join(ROOT, 'relatorios', `${branch.replace('/', '-')}.md`);
    mkdirSync(join(ROOT, 'relatorios'), { recursive: true });
    writeFileSync(arquivo, corpo, 'utf8');
    log(`Modo local: commit na branch ${branch}, sem push. Relatório em ${arquivo}`);
  } else {
    sh(`git push -u origin ${branch}`);
    const url = await abrirPR(branch, `${feature.id}: ${feature.titulo}`, corpo, !tudoOk);
    log(`PR aberto: ${url}`);
  }
  sh(`git checkout ${MAIN}`);
}

async function main() {
  const args = process.argv.slice(2);
  const iVezes = args.indexOf('--vezes');
  const vezes = iVezes >= 0 ? Math.max(1, Number(args[iVezes + 1]) || 1) : 1;

  for (let i = 1; i <= vezes; i++) {
    if (vezes > 1) log(`===== Rodada ${i} de ${vezes} =====`);
    await executarFeature(args);
  }
  log(`Fim. Custo total: US$ ${custoTotal.toFixed(2)}`);
}

main().catch((e) => {
  console.error(`\n\x1b[31m[pipeline] ${e instanceof Error ? e.message : e}\x1b[0m`);
  console.error('A branch atual foi mantida para você inspecionar (git status / git diff).');
  process.exit(1);
});
