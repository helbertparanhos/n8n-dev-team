#!/usr/bin/env node
// run.mjs — entrypoint do time. Carrega o .env (via run-agent), roda uma tarefa
// pelo orquestrador OU um agente isolado, e imprime o resultado + o trace.
//
// O .env do projeto é carregado automaticamente ao importar o run-agent — não
// precisa de loader manual aqui.
//
// Modos:
//   # tarefa completa pelo orquestrador (pode mutar o n8n conforme o intent):
//   node scripts/run.mjs --task '{"intent":"analyze","workflowId":"WF"}'
//   node scripts/run.mjs '{"intent":"build","spec":{...},"name":"..."}'
//
//   # um agente isolado (read-only se o agente for read-only):
//   node scripts/run.mjs --agent analyst  --workflow WF
//
//   # operações estruturais (SEMPRE por comando humano explícito):
//   node scripts/run.mjs --migrate  '<migrationSpec>'
//   node scripts/run.mjs --rollback WF [--snapshot <id>]
//   node scripts/run.mjs --snapshots WF          # lista os snapshots salvos
//
// Flags:
//   --autonomy hybrid|auto|human-gate   (default do .env ou 'hybrid')
//   --max-cost 1.50                     teto de custo da tarefa (US$)
//   --smoke '<json>'                    dispara o fluxo após o build para o tester
//                                       ter execução real. O json é o payload do webhook.
//   --smoke-force                       autoriza o smoke mesmo com nós de envio
//                                       (WhatsApp/e-mail/HTTP POST) — irreversível.

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';

import { createOrchestrator } from '../lib/orchestrate.mjs';
import { runAgent } from '../lib/run-agent.mjs';
import { allowedToolsArg, AGENT_NAMES } from '../lib/allowlists.mjs';
import { listSnapshots } from '../lib/snapshot.mjs';

const PROJECT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');
const logFile = join(PROJECT_DIR, 'strat-events.jsonl');

// ─── parse de argv ───────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1 || i + 1 >= argv.length) return undefined;
  const val = argv[i + 1];
  // Não consuma a PRÓXIMA flag como valor: `--smoke --task '{…}'` deve tratar
  // --smoke como sem-valor, não pegar "--task" como payload. Valores reais aqui
  // (JSON, ids, nomes de agente) nunca começam com "--".
  return val.startsWith('--') ? undefined : val;
}
const has = (name) => argv.includes(`--${name}`);
const positionalJson = argv.find((a) => a.trim().startsWith('{'));

const agent = flag('agent');
const workflow = flag('workflow');
const migrateArg = flag('migrate');       // JSON do migration spec (aprovação humana)
const rollbackArg = flag('rollback');     // workflowId a restaurar (aprovação humana)
const snapshotsArg = flag('snapshots');   // workflowId cujos snapshots listar
const taskArg = flag('task') || positionalJson;
const autonomy = flag('autonomy') || process.env.N8N_TEAM_AUTONOMY || 'hybrid';
const maxCostUsd = flag('max-cost');
const smokeArg = flag('smoke');           // payload do webhook (JSON) — opcional
const smokeForce = has('smoke-force');
const organizeFlag = has('organize') && !flag('organize'); // --organize é sem-valor
const organizeApplyArg = flag('organize-apply');  // arquivo com o plano (humano)
const promoteArg = flag('promote');       // workflowId a promover 🟡→🟢 (humano)
const reportFlag = has('report');         // relatório de uso/custo do time
const daysArg = flag('days');             // janela do --report (default 7)

const noMode = !agent && !taskArg && !migrateArg && !rollbackArg && !snapshotsArg
  && !organizeFlag && !organizeApplyArg && !promoteArg && !reportFlag;
if (has('help') || noMode) {
  console.log(`Uso:
  node scripts/run.mjs --task '<json>'                 # tarefa pelo orquestrador
  node scripts/run.mjs '<json>'                        # idem (posicional)
  node scripts/run.mjs --agent <nome> --workflow <id>  # um agente isolado
  node scripts/run.mjs --migrate '<migrationSpec>'     # troca de nó (humano)
  node scripts/run.mjs --rollback <id> [--snapshot <snapshotId>]   # desfaz (humano)
  node scripts/run.mjs --snapshots <id>                # lista snapshots do workflow
  node scripts/run.mjs --organize                      # inventário + plano de nomes/tags
  node scripts/run.mjs --organize-apply <plano.json>   # aplica o plano (humano)
  node scripts/run.mjs --promote <id> [--smoke '<payload>']  # 🟡→🟢 + ativa (humano)
  node scripts/run.mjs --report [--days 7]             # uso/custo do time (strat-events)

Flags:
  --autonomy hybrid|auto|human-gate    portão de aprovação (default: hybrid)
  --max-cost <usd>                     teto de custo da tarefa (ex.: 1.50)
  --smoke '<payload json>'             dispara o fluxo após o build (o tester precisa
                                       de uma execução real para analisar)
  --smoke-force                        autoriza o smoke mesmo com nós que enviam de
                                       verdade (WhatsApp/e-mail/HTTP POST) — IRREVERSÍVEL

Agentes: ${AGENT_NAMES.join(' ')}
Intents (task.intent): build improve fix test document analyze setup-infra organize
                       promote migrate rollback
migrationSpec: { workflowId, targetNodeId|targetNodeName, newNode:{type,parameters,credentials?} }`);
  process.exit(has('help') ? 0 : 1);
}

function dumpTrace(traceId) {
  if (!traceId) return;
  console.log('\n=== TRACE (strat-events.jsonl) ===');
  for (const e of stratLog.getTrace(traceId, { logFile })) {
    console.log(`${e.ts}  ${String(e.action).padEnd(18)} ${String(e.status || '').padEnd(11)} actor=${e.actor?.id}`);
  }
}

// Resumo de uma tarefa do orquestrador (mesma forma nos 3 caminhos que a usam).
function reportTask(out, t0) {
  const cost = `$${out.costUsd.toFixed(4)}${out.budget?.cap != null ? ` / $${out.budget.cap.toFixed(2)}` : ''}`;
  console.error(`[run] ${((Date.now() - t0) / 1000).toFixed(1)}s · status=${out.status} · custo=${cost}\n`);
  console.log(JSON.stringify({
    status: out.status, summary: out.summary, traceId: out.traceId,
    steps: out.results.map((r) => `${r.agent}:${r.status}`),
    ...(out.results.some((r) => r.agent === 'snapshot' && r.snapshotId)
      ? { snapshot: out.results.find((r) => r.agent === 'snapshot')?.snapshotId } : {}),
  }, null, 2));
  dumpTrace(out.traceId);
}

const t0 = Date.now();

if (snapshotsArg) {
  // ── lista os snapshots de um workflow (para escolher um no rollback) ──
  const list = listSnapshots(snapshotsArg);
  if (!list.length) {
    console.error(`[run] nenhum snapshot salvo para o workflow ${snapshotsArg}.`);
    process.exit(1);
  }
  console.log(JSON.stringify(list.map(({ snapshotId, takenAt, reason, nodes, active }) =>
    ({ snapshotId, takenAt, reason, nodes, active })), null, 2));
} else if (rollbackArg) {
  // ── rollback (acionado por humano) ──
  const snapshotId = flag('snapshot');
  console.error(`[run] rollback do workflow ${rollbackArg} → snapshot ${snapshotId || '(mais recente)'} …`);
  const team = createOrchestrator({ logFile });
  const out = await team.run({ intent: 'rollback', workflowId: rollbackArg, snapshotId });
  reportTask(out, t0);
  if (out.status !== 'ok') process.exit(1);
} else if (migrateArg) {
  // ── substituição de nó (acionada por humano) ──
  let migration;
  try { migration = JSON.parse(migrateArg); }
  catch (e) { console.error(`[run] --migrate não é JSON válido: ${e.message}`); process.exit(1); }
  console.error(`[run] migração: ${migration.targetNodeId || migration.targetNodeName} → ${migration.newNode?.type} …`);
  const team = createOrchestrator({ logFile, maxCostUsd });
  const out = await team.run({ intent: 'migrate', migration });
  reportTask(out, t0);
} else if (organizeFlag) {
  // ── organize: inventário + plano de nomes/tags (a aplicação é outro comando) ──
  console.error('[run] organize: inventariando a instância e propondo o plano …');
  const team = createOrchestrator({ logFile, maxCostUsd });
  const out = await team.run({ intent: 'organize' });
  reportTask(out, t0);
  const plan = out.results.find((r) => r.agent === 'documenter')?.payload?.plan;
  if (plan?.length) {
    const planFile = join(PROJECT_DIR, 'organize-plan.json');
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    console.error(`\n[run] plano salvo em ${planFile} — revise e aplique com:`);
    console.error('  npm run team -- --organize-apply organize-plan.json');
  }
} else if (organizeApplyArg) {
  // ── aplicação do plano de organização (acionada por humano) ──
  let plan;
  try { plan = JSON.parse(readFileSync(join(PROJECT_DIR, organizeApplyArg), 'utf8')); }
  catch { try { plan = JSON.parse(readFileSync(organizeApplyArg, 'utf8')); }
  catch (e) { console.error(`[run] não li o plano "${organizeApplyArg}": ${e.message}`); process.exit(1); } }
  console.error(`[run] aplicando plano de organização (${plan.length} entrada(s)) …`);
  const team = createOrchestrator({ logFile });
  const out = await team.run({ intent: 'organize', apply: true, plan });
  reportTask(out, t0);
  if (out.status !== 'ok') process.exit(1);
} else if (promoteArg) {
  // ── promoção 🟡→🟢 (acionada por humano) ──
  let smokeTask = {};
  if (smokeArg) {
    try { smokeTask = { smoke: { payload: JSON.parse(smokeArg), allowSideEffects: smokeForce } }; }
    catch (e) { console.error(`[run] --smoke não é JSON válido: ${e.message}`); process.exit(1); }
  }
  console.error(`[run] promovendo ${promoteArg} para produção${smokeArg ? ' (com smoke de validação)' : ''} …`);
  const team = createOrchestrator({ logFile, maxCostUsd });
  const out = await team.run({ intent: 'promote', workflowId: promoteArg, ...smokeTask });
  reportTask(out, t0);
  if (out.status !== 'ok') process.exit(1);
} else if (reportFlag) {
  // ── relatório de uso/custo do time (lê o strat-events.jsonl, sem orquestrador) ──
  const { createMemory } = await import('../lib/memory.mjs');
  const days = parseInt(daysArg) || 7;
  const sinceMs = Date.now() - days * 86400000;
  const mem = createMemory({ logFile });
  const tasks = mem.queryEvents({ action: 'task.completed', sinceMs, limit: 1000 });
  const agents = mem.queryEvents({ action: 'agent.completed', sinceMs, limit: 5000 });
  const byAgent = {};
  for (const e of agents) {
    const id = e.actor?.id || 'desconhecido';
    const a = byAgent[id] ||= { runs: 0, errors: 0, costUsd: 0, ms: 0 };
    a.runs += 1;
    if (e.status === 'error' || e.status === 'failed') a.errors += 1;
    a.costUsd += e.cost?.usd || 0;
    a.ms += e.durationMs || 0;
  }
  const taskCost = tasks.reduce((s, e) => s + (e.cost?.usd || 0), 0);
  const byStatus = tasks.reduce((m, e) => ((m[e.status] = (m[e.status] || 0) + 1), m), {});
  console.log(`Relatório do time — últimos ${days} dia(s)\n`);
  console.log(`Tarefas: ${tasks.length} (${Object.entries(byStatus).map(([s, n]) => `${s}:${n}`).join(' · ') || 'nenhuma'})`);
  console.log(`Custo somado das tarefas: $${taskCost.toFixed(4)}\n`);
  console.log('Por agente:');
  for (const [id, a] of Object.entries(byAgent).sort((x, y) => y[1].costUsd - x[1].costUsd)) {
    console.log(`  ${id.padEnd(18)} runs=${String(a.runs).padStart(3)}  falhas=${String(a.errors).padStart(2)}`
      + `  custo=$${a.costUsd.toFixed(4)}  média=${a.runs ? Math.round(a.ms / a.runs / 1000) : 0}s`);
  }
  if (!agents.length) console.log('  (sem execuções de agente na janela)');
} else if (agent) {
  // ── um agente isolado ──
  if (!AGENT_NAMES.includes(agent)) {
    console.error(`[run] agente desconhecido "${agent}". Use um de: ${AGENT_NAMES.join(', ')}`);
    process.exit(1);
  }
  console.error(`[run] agente "${agent}" workflow=${workflow || '(nenhum)'} …`);
  const env = await runAgent(
    agent,
    { workflowId: workflow, refs: workflow ? { workflowId: workflow } : undefined },
    { allowedTools: allowedToolsArg(agent), logFile },
  );
  console.error(`[run] ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
  console.log(JSON.stringify(env, null, 2));
  dumpTrace(env.traceId);
} else {
  // ── tarefa completa pelo orquestrador ──
  let task;
  try { task = JSON.parse(taskArg); }
  catch (e) { console.error(`[run] --task não é JSON válido: ${e.message}`); process.exit(1); }

  // --smoke liga o disparo guardado do fluxo após o build. Sem ele, o tester
  // observa um fluxo sem execução e devolve 'untested'.
  if (smokeArg !== undefined || smokeForce) {
    let payload = {};
    if (smokeArg) {
      try { payload = JSON.parse(smokeArg); }
      catch (e) { console.error(`[run] --smoke não é JSON válido: ${e.message}`); process.exit(1); }
    }
    task = { ...task, smoke: { payload, allowSideEffects: smokeForce } };
    if (smokeForce) {
      console.error('[run] ⚠ --smoke-force: o fluxo será disparado MESMO com nós que enviam de verdade (irreversível).');
    }
  }

  console.error(`[run] orquestrador intent="${task.intent || '(auto)'}" autonomy="${autonomy}"`
    + `${maxCostUsd ? ` max-cost=$${maxCostUsd}` : ''}${task.smoke ? ' smoke=on' : ''} …`);
  const team = createOrchestrator({ autonomy, logFile, maxCostUsd });
  const out = await team.run(task);
  reportTask(out, t0);
}
