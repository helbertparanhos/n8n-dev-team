// allowlists.mjs — a FRONTEIRA DE SEGURANÇA do time.
//
// Cada agente só pode chamar as tools listadas aqui. A lista é imposta EM
// CÓDIGO (run-agent.mjs passa `--allowedTools <lista> --strict-mcp-config` ao
// `claude -p`), nunca por prompt: mesmo que a tarefa peça algo fora do escopo,
// a tool simplesmente não existe para aquele agente. É o mesmo princípio do
// claude-fixer (allowedToolsFor), generalizado por papel.
//
// Convenção de nome: `mcp__<server>__<tool>`. Os servers vêm do .mcp.json
// (n8n-pro + claude-fixer). O lead NÃO tem nenhuma tool de escrita n8n —
// ele só roteia; toda mutação acontece dentro de builder/fixer.

const N = (t) => `mcp__n8n-pro__${t}`;       // n8n-pro MCP (51 tools)
const F = (t) => `mcp__claude-fixer__${t}`;   // claude-fixer MCP (motor de edição)

// ─── Roster ──────────────────────────────────────────────────────────────────
// Cada agente: responsabilidade única, allowlist escopada e statuses de saída.
// `write: false` marca os agentes read-only (o validador garante que eles não
// recebam nenhuma tool mutante).

export const AGENTS = {
  'lead-orchestrator': {
    role: 'Decompõe a tarefa, escolhe o especialista, encadeia e é dono do trace. Não toca o n8n.',
    write: false,
    model: 'haiku',                                        // roteamento é leve
    // O lead só lê memória (recall) — sem tools n8n. O dispatch dos demais
    // agentes é feito pelo orquestrador (orchestrate.mjs), não por uma tool.
    tools: [
      // Fase 2 (strat-memory): F-equivalente de query_events/search_incidents.
      // Mantido vazio de tools n8n de propósito — ver validate-allowlists.mjs.
    ],
    statuses: ['ok', 'human_required', 'error'],
  },

  builder: {
    role: 'Cria um workflow a partir de um spec E faz deploy (create + activate).',
    write: true,
    model: 'sonnet',                                       // constrói JSON de workflow
    knowledge: ['convencoes.md', 'nodes/zap-gateway.md', 'gotchas.md',
      'node-config.md', 'expressions.md', 'workflow-patterns.md'],
    tools: [
      N('get_workflow'), N('list_workflows'), N('search_workflows'),
      N('validate_workflow_json'), N('list_tags'),          // leitura/contexto
      N('get_credential_schema'),                           // campos exatos p/ "Credenciais a preencher"
      N('create_workflow'), N('update_workflow'),
      N('activate_workflow'), N('clone_workflow'),          // escrita/deploy
    ],
    statuses: ['created', 'deployed', 'failed'],
  },

  tester: {
    role: 'Busca uma execução e analisa se passou ou por quê falhou. Read-only — nunca dispara nem muta.',
    write: false,
    model: 'haiku',                                        // ler + classificar execução
    tools: [
      N('get_execution'), N('list_executions'), N('list_running_executions'),
      N('summarize_execution_error'), N('get_execution_stats'), N('get_workflow'),
      // run_webhook FICA DE FORA por design (decisão: Tester só observa).
    ],
    // 'untested' = fluxo nunca rodou (0 execuções) — NÃO é falha a corrigir.
    statuses: ['passed', 'failed', 'untested'],
  },

  fixer: {
    role: 'Corrige/pausa/ativa um workflow delegando a EDIÇÃO ao claude-fixer; só orquestra propose→apply→pausa/play.',
    write: true,
    model: 'sonnet',                                       // decisões de correção
    knowledge: ['nodes/zap-gateway.md', 'gotchas.md',
      'expressions.md', 'validation-errors.md', 'code-javascript.md', 'code-python.md'],
    tools: [
      F('fix_n8n_workflow'), F('apply_proposed_patch'),     // motor de edição (claude-fixer)
      N('deactivate_workflow'), N('activate_workflow'),     // pausa / play
      N('get_workflow'),                                    // contexto
      // NÃO recebe update_workflow direto: toda edição de nó passa pelo
      // claude-fixer (herda validação, circuit-breaker, dryRun, auditoria).
    ],
    statuses: ['applied', 'proposed', 'human_required', 'failed'],
  },

  analyst: {
    role: 'Lê um workflow e recomenda melhorias de SEGURANÇA e PERFORMANCE. Nunca altera nada.',
    write: false,
    model: 'sonnet',                                       // análise de segurança/perf
    knowledge: ['nodes/zap-gateway.md',                    // p/ detectar HTTP/z-api e propor a troca
      'workflow-patterns.md', 'convencoes.md'],            // padrões + conformidade de nome/tag
    tools: [
      N('get_workflow'), N('list_workflows'),
      N('get_execution_stats'), N('list_executions'), N('summarize_execution_error'),
      N('get_workflow_tags'),
      N('generate_audit'),                                  // âncora do eixo segurança
      N('check_health'),
    ],
    statuses: ['proposed', 'ok'],
  },

  documenter: {
    role: 'Produz documentação/notas internas, gerencia tags e grava registros de cliente na memória. Nunca edita lógica de fluxo.',
    write: true, // escreve TAGS e memória, mas nunca nós/conexões de workflow
    model: 'haiku',                                        // docs/tags são leves
    knowledge: ['convencoes.md'],                          // vocabulário de nome/tag que ele IMPÕE
    tools: [
      N('list_tags'), N('create_tag'), N('update_tag'), N('delete_tag'),
      N('get_workflow_tags'), N('set_workflow_tags'),
      N('get_workflow'), N('list_workflows'),               // contexto para documentar
      // Fase 2: F('save_client') do strat-memory entra aqui.
      // Nota no canvas: o documenter NÃO recebe update_workflow. Ele só PRODUZ
      // o conteúdo (payload.stickyNote); a escrita é determinística e guardada
      // no orquestrador (lib/annotate.mjs), restrita a nós stickyNote.
    ],
    statuses: ['ok', 'failed'],
  },
};

// Tools de ESCRITA/destrutivas do n8n-pro que NUNCA podem aparecer no allowlist
// de um agente marcado `write:false`. (Usado pelo validador como rede de
// segurança contra um typo que vaze escopo.)
export const N8N_WRITE_TOOLS = new Set([
  'create_workflow', 'update_workflow', 'delete_workflow', 'clone_workflow',
  'activate_workflow', 'deactivate_workflow', 'transfer_workflow',
  'set_workflows_active_by_tag',
  'create_tag', 'update_tag', 'delete_tag', 'set_workflow_tags',
  'create_credential', 'delete_credential', 'transfer_credential',
  'create_variable', 'update_variable', 'delete_variable',
  'create_project', 'update_project', 'delete_project',
  'add_user_to_project', 'remove_user_from_project', 'change_user_project_role',
  'create_user', 'delete_user', 'change_user_role',
  'retry_execution', 'delete_execution', 'prune_executions', 'run_webhook',
  'pull_source_control',
].map((t) => `mcp__n8n-pro__${t}`));

// ─── Regra híbrida de autonomia (decisão do usuário) ─────────────────────────
// Baixo risco → o fixer pode auto-aplicar. Demais → propõe e para no portão
// humano. As categorias seguem a taxonomia do strat-log/SCHEMA.md (a mesma que
// o claude-fixer.categorize() produz).
export const LOW_RISK_CATEGORIES = new Set(['null_ref', 'data_shape', 'expression']);

export function isLowRisk(category) {
  return LOW_RISK_CATEGORIES.has(String(category || '').toLowerCase());
}

// Decide o modo do fixer dado o autonomy do orquestrador e a categoria do erro.
//   autonomy: 'human-gate' | 'auto' | 'hybrid' (default)
// Retorna 'auto' (aplica) ou 'propose-only' (dryRun, espera aprovação).
export function fixModeFor(category, autonomy = 'hybrid') {
  if (autonomy === 'auto') return 'auto';
  if (autonomy === 'human-gate') return 'propose-only';
  return isLowRisk(category) ? 'auto' : 'propose-only'; // hybrid
}

// Modelo do `claude -p` por agente. Precedência:
//   1. env AGENT_MODEL (override global) → previsibilidade em CI/operação
//   2. campo `model` do agente (default sensato por papel)
//   3. undefined → run-agent não passa --model (default do CLI)
// Aceita aliases ('sonnet'|'haiku'|'opus') ou IDs completos — o CLI resolve.
export function modelFor(agent) {
  if (process.env.AGENT_MODEL) return process.env.AGENT_MODEL;
  return AGENTS[agent]?.model;
}

export function allowlistFor(agent) {
  const a = AGENTS[agent];
  if (!a) throw new Error(`allowlistFor: agente desconhecido "${agent}"`);
  return a.tools;
}

// Arquivos de conhecimento (relativos a knowledge/) injetados no prompt do agente.
// Vazio para quem não precisa (tester/documenter/lead) — mantém o prompt enxuto.
export function knowledgeFor(agent) {
  return AGENTS[agent]?.knowledge ?? [];
}

// String pronta para `--allowedTools` (vazia → sem tools, p.ex. o lead).
export function allowedToolsArg(agent) {
  return allowlistFor(agent).join(',');
}

export const AGENT_NAMES = Object.keys(AGENTS);
