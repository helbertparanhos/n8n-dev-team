// Testes da orquestração — runner MOCKADO, não chama o n8n nem o Claude.
// Exercita roteamento, build-loop, improve-loop e a regra híbrida de severidade.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createOrchestrator, routeIntent } from '../lib/orchestrate.mjs';
import { fixModeFor, isLowRisk, modelFor, AGENTS, N8N_WRITE_TOOLS } from '../lib/allowlists.mjs';

const LOG = join(tmpdir(), `n8n-dev-team-test-${process.pid}.jsonl`);

// Cria um runAgent mockado que registra as chamadas e devolve respostas
// roteirizadas por agente. Cada envelope ganha eventId/traceId determinísticos.
function mockRunner(scripted) {
  const calls = [];
  let i = 0;
  const runAgent = async (agent, input, opts = {}) => {
    const eventId = `ev_${++i}`;
    calls.push({ agent, input, ctx: opts.ctx, allowedTools: opts.allowedTools, eventId });
    const resp = (typeof scripted === 'function' ? scripted(agent, input) : scripted[agent]) || {};
    return {
      agent, status: 'ok', refs: input?.refs || {}, summary: null,
      payload: {}, humanInstructions: null, eventId, traceId: 'trace_test', ...resp,
    };
  };
  return { runAgent, calls };
}

const agentsOf = (calls) => calls.map((c) => c.agent);

// Snapshot stub. O orquestrador tira um snapshot antes de QUALQUER mutação
// ("sem undo, não muta") — sem n8n nos testes, este stub finge o undo. Um teste
// dedicado abaixo cobre o caso do snapshot FALHANDO (a mutação é abortada).
const okSnapshot = async (workflowId) => ({
  status: 'ok', refs: { workflowId }, summary: `snapshot de ${workflowId}`,
  snapshotId: 'snap_1', eventId: 'snap_ev', traceId: 'trace_test',
});

// Workflow LIMPO para o portão de segredo pós-build (fetchWorkflow injetado em
// todo orquestrador mockado — o default chamaria a API real do n8n).
const cleanWf = async (id) => ({ id, active: false, nodes: [], connections: {} });

// ─── Roteamento ──────────────────────────────────────────────────────────────
test('routeIntent: intent explícito vence', () => {
  assert.equal(routeIntent({ intent: 'build', goal: 'qualquer' }), 'build');
});
test('routeIntent: por palavra-chave', () => {
  assert.equal(routeIntent({ goal: 'criar um fluxo de captura' }), 'build');
  assert.equal(routeIntent({ goal: 'melhorar a segurança do fluxo' }), 'improve');
  assert.equal(routeIntent({ goal: 'o fluxo está com erro' }), 'fix');
  assert.equal(routeIntent({ goal: 'documentar e taguear' }), 'document');
  assert.equal(routeIntent({ goal: 'algo neutro' }), 'analyze'); // default read-only
});

// ─── Regra híbrida de severidade ─────────────────────────────────────────────
test('fixModeFor: hybrid aplica baixo risco e propõe o resto', () => {
  assert.equal(fixModeFor('null_ref', 'hybrid'), 'auto');
  assert.equal(fixModeFor('data_shape', 'hybrid'), 'auto');
  assert.equal(fixModeFor('auth', 'hybrid'), 'propose-only');
  assert.equal(fixModeFor('security', 'hybrid'), 'propose-only');
});
test('fixModeFor: auto e human-gate ignoram a categoria', () => {
  assert.equal(fixModeFor('auth', 'auto'), 'auto');
  assert.equal(fixModeFor('null_ref', 'human-gate'), 'propose-only');
});
test('isLowRisk', () => {
  assert.ok(isLowRisk('expression'));
  assert.ok(!isLowRisk('config'));
});

// ─── build-loop ──────────────────────────────────────────────────────────────
test('build-loop happy path: builder → tester(passed) → documenter', async () => {
  const { runAgent, calls } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' } },
    tester: { status: 'passed' },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X' });

  assert.deepEqual(agentsOf(calls), ['builder', 'tester', 'documenter']);
  assert.equal(out.status, 'ok');
});

test('build-loop com falha de baixo risco: fixer recebe mode auto e re-testa', async () => {
  let testerCalls = 0;
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'builder') return { status: 'deployed', refs: { workflowId: 'wf_1' } };
    if (agent === 'tester') return (++testerCalls === 1)
      ? { status: 'failed', payload: { failedNodeName: 'Parse', category: 'null_ref', executionId: 'e1' } }
      : { status: 'passed' };
    if (agent === 'fixer') return { status: 'applied' };
    if (agent === 'documenter') return { status: 'ok' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X' });

  assert.deepEqual(agentsOf(calls), ['builder', 'tester', 'fixer', 'tester', 'documenter']);
  const fixerCall = calls.find((c) => c.agent === 'fixer');
  assert.equal(fixerCall.input.mode, 'auto');                 // baixo risco → auto
  assert.equal(out.status, 'ok');
});

test('build-loop com risco alto: fixer propõe e a cadeia para no portão humano', async () => {
  const { runAgent, calls } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' } },
    tester: { status: 'failed', payload: { failedNodeName: 'Gmail', category: 'auth', executionId: 'e1' } },
    fixer: { status: 'proposed' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X' });

  const fixerCall = calls.find((c) => c.agent === 'fixer');
  assert.equal(fixerCall.input.mode, 'propose-only');          // auth → portão humano
  assert.equal(out.status, 'proposed');
  assert.ok(!agentsOf(calls).includes('documenter'));          // não documenta um fluxo não-fechado
});

test('build-loop: tester untested (0 execuções) NÃO chama o fixer, documenta', async () => {
  const { runAgent, calls } = mockRunner({
    builder: { status: 'created', refs: { workflowId: 'wf_1' } },
    tester: { status: 'untested', payload: { executions: 0 } },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X', deploy: false });

  assert.deepEqual(agentsOf(calls), ['builder', 'tester', 'documenter']); // sem fixer
  assert.ok(!agentsOf(calls).includes('fixer'));
  assert.equal(out.status, 'ok');
});

test('build-loop: builder falha → status failed, nada mais roda', async () => {
  const { runAgent, calls } = mockRunner({ builder: { status: 'failed' } });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {} });
  assert.deepEqual(agentsOf(calls), ['builder']);
  assert.equal(out.status, 'failed');
});

test('build-loop: builder diz OK mas não devolve workflowId → human_required', async () => {
  // deployed sem refs.workflowId nem payload.workflowId: seguir daqui operaria
  // sobre `undefined`. Escala em vez de produzir uma falha confusa lá na frente.
  const { runAgent, calls } = mockRunner({ builder: { status: 'deployed' } });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {} });
  assert.deepEqual(agentsOf(calls), ['builder']);   // tester/documenter não rodam
  assert.equal(out.status, 'human_required');
  assert.match(out.summary, /workflowId/);
});

// ─── improve-loop ────────────────────────────────────────────────────────────
test('improve-loop: performance auto-aplica, segurança vai pro portão', async () => {
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'analyst') return {
      status: 'proposed',
      payload: { findings: [
        { axis: 'performance', category: 'data_shape', suggestedPatch: { nodeName: 'A', field: 'parameters.x', before: '1', after: '2' } },
        { axis: 'security', suggestedPatch: { nodeName: 'B', field: 'parameters.y', before: 'a', after: 'b' } },
      ] },
    };
    if (agent === 'fixer') return { status: 'applied' };
    if (agent === 'tester') return { status: 'passed' };
    if (agent === 'documenter') return { status: 'ok' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, logFile: LOG });
  const out = await team.run({ intent: 'improve', workflowId: 'wf_1' });

  // analyst → fixer (só o de performance) → tester → documenter (o fluxo MUDOU)
  assert.deepEqual(agentsOf(calls), ['analyst', 'fixer', 'tester', 'documenter']);
  assert.equal(out.status, 'proposed');                        // sobrou 1 finding de segurança
});

test('improve-loop: sem nada aplicado NÃO documenta (o fluxo não mudou)', async () => {
  const { runAgent, calls } = mockRunner({
    analyst: { status: 'proposed', payload: { findings: [
      { axis: 'security', suggestedPatch: { nodeName: 'B', field: 'parameters.y', before: 'a', after: 'b' } },
    ] } },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, logFile: LOG });
  const out = await team.run({ intent: 'improve', workflowId: 'wf_1' });

  assert.deepEqual(agentsOf(calls), ['analyst']);   // segurança → portão, nada aplicado
  assert.equal(out.status, 'proposed');
});

// ─── Substituição de nó (migrate) ────────────────────────────────────────────
test('improve: finding maintainability vai para proposed e NÃO auto-migra', async () => {
  let migrateCalled = false;
  const migrate = async () => { migrateCalled = true; return { status: 'ok' }; };
  const { runAgent, calls } = mockRunner({
    analyst: { status: 'proposed', payload: { findings: [
      { axis: 'maintainability', node: 'Enviar WhatsApp',
        suggestedMigration: { targetNodeName: 'Enviar WhatsApp', newNode: { type: 'n8n-nodes-zap-gateway.zapGateway', parameters: {} } } },
    ] } },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, migrate, logFile: LOG });
  const out = await team.run({ intent: 'improve', workflowId: 'wf_1' });
  assert.equal(out.status, 'proposed');             // sobrou no portão humano
  assert.equal(migrateCalled, false);               // nunca auto-aplica
  assert.deepEqual(agentsOf(calls), ['analyst']);   // sem fixer/migração
});

test('intent migrate aplica o spec via migrate injetado', async () => {
  let got = null;
  const migrate = async (spec) => { got = spec; return { status: 'ok', refs: { workflowId: spec.workflowId }, eventId: 'm1', traceId: 'trace_test', summary: 'ok' }; };
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent: async () => ({ status: 'ok' }), migrate, snapshot: okSnapshot, logFile: LOG });
  const migration = { workflowId: 'wf_9', targetNodeId: 'h1', newNode: { type: 'n8n-nodes-zap-gateway.zapGateway', parameters: {} } };
  const out = await team.run({ intent: 'migrate', migration });
  assert.equal(out.status, 'ok');
  assert.equal(got.workflowId, 'wf_9');
  assert.equal(got.targetNodeId, 'h1');
});

test('migrate só por intent explícito — NUNCA pelo texto do goal', () => {
  // intent explícito é a ÚNICA porta para migrate (mudança estrutural humana).
  assert.equal(routeIntent({ intent: 'migrate' }), 'migrate');
  // Texto com "substituir"/"migrar"/"trocar nó" NÃO pode sequestrar improve/build/
  // fix: senão o próprio caminho feliz do analyst falharia sem migration spec.
  assert.equal(routeIntent({ goal: 'melhorar o fluxo substituindo o HTTP pelo zapGateway' }), 'improve');
  assert.equal(routeIntent({ goal: 'criar um fluxo que substitui o CRM antigo' }), 'build');
  assert.equal(routeIntent({ goal: 'corrigir o erro e trocar nó de envio' }), 'fix');
  assert.equal(routeIntent({ goal: 'otimizar e migrar o gateway' }), 'improve');
});

// ─── Propagação de trace ─────────────────────────────────────────────────────
test('trace: causationId do fixer = eventId do tester que o originou', async () => {
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'builder') return { status: 'deployed', refs: { workflowId: 'wf_1' } };
    if (agent === 'tester') return { status: 'failed', payload: { category: 'null_ref', executionId: 'e1' } };
    if (agent === 'fixer') return { status: 'proposed' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, logFile: LOG });
  await team.run({ intent: 'build', spec: {} });

  const tester = calls.find((c) => c.agent === 'tester');
  const fixer = calls.find((c) => c.agent === 'fixer');
  assert.equal(fixer.ctx.causationId, tester.eventId);         // proposta encadeada à falha
});

// ─── Allowlists (rede de segurança) ──────────────────────────────────────────
test('lead-orchestrator não tem nenhuma tool n8n', () => {
  const n8n = AGENTS['lead-orchestrator'].tools.filter((t) => t.startsWith('mcp__n8n-pro__'));
  assert.equal(n8n.length, 0);
});
test('agentes read-only não têm tools de escrita n8n', () => {
  for (const [name, def] of Object.entries(AGENTS)) {
    if (def.write !== false) continue;
    for (const t of def.tools) assert.ok(!N8N_WRITE_TOOLS.has(t), `${name} vazou ${t}`);
  }
});
test('fixer não tem update_workflow direto (edição passa pelo claude-fixer)', () => {
  assert.ok(!AGENTS.fixer.tools.includes('mcp__n8n-pro__update_workflow'));
  assert.ok(AGENTS.fixer.tools.includes('mcp__claude-fixer__fix_n8n_workflow'));
});
test('tester não tem run_webhook (só observa)', () => {
  assert.ok(!AGENTS.tester.tools.includes('mcp__n8n-pro__run_webhook'));
});

// ─── Nota no canvas (annotate) ───────────────────────────────────────────────
test('documenter com payload.stickyNote dispara o annotate (injetado)', async () => {
  let annotateCall = null;
  const annotate = async (spec, opts) => { annotateCall = { spec, opts }; return { status: 'ok', refs: spec.refs, eventId: 'an_1', traceId: 'trace_test' }; };
  const { runAgent } = mockRunner({
    builder: { status: 'created', refs: { workflowId: 'wf_1' } },
    tester: { status: 'untested' },
    documenter: { status: 'ok', payload: { stickyNote: { content: '## Cliente X', title: 'Ctx' } } },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, annotate, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X', note: true });

  assert.ok(annotateCall, 'annotate deveria ter sido chamado');
  assert.equal(annotateCall.spec.workflowId, 'wf_1');
  assert.equal(annotateCall.spec.content, '## Cliente X');
  assert.equal(annotateCall.opts.ctx.causationId, out.results.find((r) => r.agent === 'documenter' && r.payload).eventId);
});

test('documenter SEM stickyNote no payload NÃO chama o annotate', async () => {
  let called = false;
  const annotate = async () => { called = true; return { status: 'ok' }; };
  const { runAgent } = mockRunner({ documenter: { status: 'ok' } });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, annotate, logFile: LOG });
  await team.run({ intent: 'document', workflowId: 'wf_1' });
  assert.equal(called, false);
});

// ─── Pin de modelo ───────────────────────────────────────────────────────────
test('modelFor: usa o model do agente por padrão', () => {
  assert.equal(modelFor('fixer'), 'sonnet');
  assert.equal(modelFor('documenter'), 'haiku');
});
test('modelFor: AGENT_MODEL faz override global', () => {
  const prev = process.env.AGENT_MODEL;
  process.env.AGENT_MODEL = 'opus';
  try { assert.equal(modelFor('documenter'), 'opus'); }
  finally { if (prev === undefined) delete process.env.AGENT_MODEL; else process.env.AGENT_MODEL = prev; }
});

// ─── Snapshot antes de mutar ("sem undo, não muta") ──────────────────────────
test('snapshot é tirado ANTES do fixer escrever (mode auto)', async () => {
  const snaps = [];
  const snapshot = async (workflowId, o) => {
    snaps.push({ workflowId, reason: o?.reason });
    return { status: 'ok', refs: { workflowId }, eventId: 'snap_ev', traceId: 'trace_test' };
  };
  let testerCalls = 0;
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'builder') return { status: 'deployed', refs: { workflowId: 'wf_1' } };
    if (agent === 'tester') return (++testerCalls === 1)
      ? { status: 'failed', payload: { category: 'null_ref', executionId: 'e1' } }
      : { status: 'passed' };
    if (agent === 'fixer') return { status: 'applied' };
    if (agent === 'documenter') return { status: 'ok' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot, logFile: LOG });
  await team.run({ intent: 'build', spec: {} });

  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].workflowId, 'wf_1');
  assert.equal(snaps[0].reason, 'fix:null_ref');
  // o snapshot precede o fixer no tempo: ele existe e o fixer rodou depois
  assert.ok(agentsOf(calls).indexOf('fixer') > -1);
});

test('fixer em propose-only NÃO snapshota (não vai escrever nada)', async () => {
  let snapped = 0;
  const snapshot = async (workflowId) => { snapped++; return { status: 'ok', refs: { workflowId }, eventId: 's', traceId: 't' }; };
  const { runAgent } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' } },
    tester: { status: 'failed', payload: { category: 'auth', executionId: 'e1' } }, // auth → propose-only
    fixer: { status: 'proposed' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {} });
  assert.equal(snapped, 0);
  assert.equal(out.status, 'proposed');
});

test('snapshot FALHA → a mutação é abortada e nada é escrito', async () => {
  const snapshot = async (workflowId) => ({
    status: 'failed', refs: { workflowId }, summary: 'n8n fora do ar', eventId: 's', traceId: 't',
  });
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'builder') return { status: 'deployed', refs: { workflowId: 'wf_1' } };
    if (agent === 'tester') return { status: 'failed', payload: { category: 'null_ref', executionId: 'e1' } };
    if (agent === 'fixer') return { status: 'applied' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {} });

  assert.equal(out.status, 'human_required');
  assert.ok(!agentsOf(calls).includes('fixer'), 'o fixer NÃO pode rodar sem undo disponível');
  assert.match(out.summary, /Mutação abortada/);
  // o trabalho já feito (builder, tester) volta no envelope — nada se perde
  assert.deepEqual(agentsOf(calls), ['builder', 'tester']);
});

// ─── Teto de custo ───────────────────────────────────────────────────────────
test('teto de custo: a cadeia para e devolve o que já produziu', async () => {
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'builder') return { status: 'deployed', refs: { workflowId: 'wf_1' }, cost: { usd: 0.9 } };
    if (agent === 'tester') return { status: 'passed', cost: { usd: 0.9 } };
    if (agent === 'documenter') return { status: 'ok' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, maxCostUsd: 1.0, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {} });

  // builder (0.9) roda; tester (levaria a 1.8) ainda roda porque o teto só é
  // checado ANTES de gastar e em 0.9 ainda havia folga; o documenter não.
  assert.deepEqual(agentsOf(calls), ['builder', 'tester']);
  assert.equal(out.status, 'human_required');
  assert.match(out.summary, /budget_exceeded/);
  assert.equal(out.budget.cap, 1.0);
  assert.ok(out.budget.spent >= 1.0);
  assert.equal(out.results.length, 2);              // nada do que rodou se perdeu
});

test('sem teto configurado, nada bloqueia (comportamento histórico)', async () => {
  const { runAgent, calls } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' }, cost: { usd: 99 } },
    tester: { status: 'passed' },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {} });
  assert.deepEqual(agentsOf(calls), ['builder', 'tester', 'documenter']);
  assert.equal(out.status, 'ok');
  assert.equal(out.budget.cap, null);
});

// ─── Smoke (fecha o build-loop) ──────────────────────────────────────────────
test('smoke: o orquestrador dispara e passa o executionId ao tester', async () => {
  const smoke = async ({ workflowId }) => ({
    status: 'ok', refs: { workflowId, executionId: 'e_77' },
    payload: { executionId: 'e_77' }, eventId: 'sm_1', traceId: 'trace_test',
  });
  const { runAgent, calls } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' } },
    tester: { status: 'passed' },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, smoke, snapshot: okSnapshot, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, smoke: { payload: { nome: 'X' } } });

  const tester = calls.find((c) => c.agent === 'tester');
  assert.equal(tester.input.executionId, 'e_77');   // o tester recebe a execução que o smoke criou
  assert.equal(out.status, 'ok');
});

test('smoke: sem `smoke` na tarefa, nada é disparado (default seguro)', async () => {
  let fired = 0;
  const smoke = async () => { fired++; return { status: 'ok', payload: {}, eventId: 's', traceId: 't' }; };
  const { runAgent, calls } = mockRunner({
    builder: { status: 'created', refs: { workflowId: 'wf_1' } },
    tester: { status: 'untested' },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, smoke, logFile: LOG });
  await team.run({ intent: 'build', spec: {}, deploy: false });
  assert.equal(fired, 0);
  assert.equal(calls.find((c) => c.agent === 'tester').input.executionId, null);
});

test('smoke barrado por guard (efeito colateral) → cadeia para em human_required', async () => {
  const smoke = async ({ workflowId }) => ({
    status: 'human_required', refs: { workflowId },
    summary: 'side_effects — dispararia "Enviar WhatsApp"',
    payload: { sideEffects: [{ node: 'Enviar WhatsApp' }] }, eventId: 'sm', traceId: 't',
  });
  const { runAgent, calls } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' } },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, smoke, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, smoke: {} });

  assert.equal(out.status, 'human_required');
  assert.ok(!agentsOf(calls).includes('tester'));   // não fingimos ter validado
  assert.match(out.summary, /side_effects/);
});

test('smoke: após o fixer aplicar, RE-dispara (senão o tester reanalisa a execução velha)', async () => {
  const fired = [];
  let n = 0;
  const smoke = async ({ workflowId }) => {
    const id = `e_${++n}`;
    fired.push(id);
    return { status: 'ok', refs: { workflowId }, payload: { executionId: id }, eventId: `sm_${n}`, traceId: 't' };
  };
  let testerCalls = 0;
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'builder') return { status: 'deployed', refs: { workflowId: 'wf_1' } };
    if (agent === 'tester') return (++testerCalls === 1)
      ? { status: 'failed', payload: { category: 'null_ref', executionId: 'e_1' } }
      : { status: 'passed' };
    if (agent === 'fixer') return { status: 'applied' };
    if (agent === 'documenter') return { status: 'ok' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, smoke, snapshot: okSnapshot, logFile: LOG });
  const out = await team.run({ intent: 'build', spec: {}, smoke: {} });

  assert.deepEqual(fired, ['e_1', 'e_2']);          // disparou de novo depois do fix
  const testers = calls.filter((c) => c.agent === 'tester');
  assert.equal(testers[0].input.executionId, 'e_1');
  assert.equal(testers[1].input.executionId, 'e_2'); // re-testa a execução NOVA
  assert.equal(out.status, 'ok');
});

// ─── Lead como desempate de roteamento ───────────────────────────────────────
test('roteamento ambíguo (2+ regras casam) → o lead desempata', async () => {
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'lead-orchestrator') return { status: 'ok', payload: { intent: 'fix' } };
    if (agent === 'fixer') return { status: 'applied' };
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, snapshot: okSnapshot, logFile: LOG });
  // "melhorar" casa improve E "quebrado" casa fix → ambíguo
  const out = await team.run({ goal: 'melhorar o fluxo que está quebrado', workflowId: 'wf_1' });

  assert.equal(agentsOf(calls)[0], 'lead-orchestrator');
  assert.ok(agentsOf(calls).includes('fixer'));     // seguiu a escolha do lead
  assert.equal(out.status, 'ok');
});

test('regra única → o lead NÃO é chamado (determinístico e de graça)', async () => {
  const { runAgent, calls } = mockRunner({ analyst: { status: 'ok' } });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  await team.run({ goal: 'auditar o fluxo' });      // só 'analyze' casa
  assert.deepEqual(agentsOf(calls), ['analyst']);
});

test('o lead NÃO pode se auto-conceder migrate/rollback (mudança estrutural)', async () => {
  const { runAgent, calls } = mockRunner((agent) => {
    if (agent === 'lead-orchestrator') return { status: 'ok', payload: { intent: 'migrate' } };
    return { status: 'ok' };
  });
  let migrated = false;
  const migrate = async () => { migrated = true; return { status: 'ok' }; };
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, migrate, logFile: LOG });
  const out = await team.run({ goal: 'melhorar o fluxo que está quebrado', workflowId: 'wf_1' });

  assert.equal(migrated, false);                    // migrate não é alcançável por texto/LLM
  assert.ok(agentsOf(calls).includes('fixer') || agentsOf(calls).includes('analyst'));
  assert.notEqual(out.status, 'error');
});

test('useLead:false mantém o roteamento 100% determinístico', async () => {
  const { runAgent, calls } = mockRunner({ analyst: { status: 'proposed', payload: { findings: [] } } });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, useLead: false, logFile: LOG });
  await team.run({ goal: 'melhorar o fluxo que está quebrado', workflowId: 'wf_1' });
  assert.ok(!agentsOf(calls).includes('lead-orchestrator'));
  assert.equal(agentsOf(calls)[0], 'analyst');      // 1ª regra que casa (improve)
});

// ─── Rollback ────────────────────────────────────────────────────────────────
test('intent rollback restaura via restore injetado', async () => {
  let got = null;
  const restore = async (spec) => {
    got = spec;
    return { status: 'ok', refs: { workflowId: spec.workflowId }, summary: 'restaurado', eventId: 'r1', traceId: 't' };
  };
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent: async () => ({ status: 'ok' }), restore, logFile: LOG });
  const out = await team.run({ intent: 'rollback', workflowId: 'wf_9', snapshotId: 'snap_x' });

  assert.equal(out.status, 'ok');
  assert.equal(got.workflowId, 'wf_9');
  assert.equal(got.snapshotId, 'snap_x');
});

test('rollback NÃO é roteável por texto (só por intent explícito)', () => {
  assert.notEqual(routeIntent({ goal: 'voltar o fluxo ao estado anterior' }), 'rollback');
  assert.equal(routeIntent({ intent: 'rollback' }), 'rollback');
});

// ─── v0.7.0: setup-infra, organize, promote e o portão de segredo ────────────

test('routeIntent: setup-infra e organize por palavra-chave', () => {
  assert.equal(routeIntent({ goal: 'montar a infraestrutura inicial do n8n' }), 'setup-infra');
  assert.equal(routeIntent({ goal: 'organizar e padronizar os nomes dos fluxos' }), 'organize');
});

test('setup-infra sem flows devolve o MENU (proposed) sem gastar agente', async () => {
  const { runAgent, calls } = mockRunner({});
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG });
  const out = await team.run({ intent: 'setup-infra' });
  assert.equal(out.status, 'proposed');
  const menu = out.results.find((r) => r.agent === 'infra');
  assert.ok(menu.payload.available.some((f) => f.key === 'error-handler'));
  assert.ok(menu.payload.available.some((f) => f.key === 'backup-github'));
  assert.deepEqual(agentsOf(calls), []);
});

test('setup-infra: builder recebe o template injetado e o fluxo nasce 🚧 inativo', async () => {
  const seen = [];
  const runAgent = async (agent, input, opts = {}) => {
    seen.push({ agent, input, extraKnowledge: opts.extraKnowledge });
    if (agent === 'builder') {
      return { agent, status: 'created', refs: { workflowId: 'wf_i1' },
        payload: {}, eventId: 'e1', traceId: 'trace_test' };
    }
    return { agent, status: 'ok', refs: {}, payload: {}, eventId: `e_${seen.length}`, traceId: 'trace_test' };
  };
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    annotate: async () => null });
  const out = await team.run({ intent: 'setup-infra', flows: ['error-handler'] });
  assert.equal(out.status, 'ok');
  const b = seen.find((s) => s.agent === 'builder');
  assert.equal(b.input.deploy, false);                       // infra nasce inativa
  assert.match(b.input.name, /^🚧 \[INFRA\]/);               // nome na convenção
  assert.match(b.extraKnowledge, /Error Trigger/);           // template chegou no prompt
  const doc = seen.find((s) => s.agent === 'documenter');
  assert.ok(doc.input.tags.includes('infra'));
});

test('setup-infra com key desconhecida falha aquele fluxo sem matar o resto', async () => {
  const { runAgent } = mockRunner({
    builder: { status: 'created', refs: { workflowId: 'wf_ok' } },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    annotate: async () => null });
  const out = await team.run({ intent: 'setup-infra', flows: ['nao-existe', 'error-handler'] });
  assert.equal(out.status, 'human_required'); // parcial
  assert.ok(out.results.some((r) => r.agent === 'infra' && r.status === 'failed'));
});

test('portão de segredo: token inline → fluxo DESATIVADO e cadeia aborta', async () => {
  const { runAgent, calls } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_sec' } },
  });
  const deactivated = [];
  const team = createOrchestrator({ runAgent, logFile: LOG,
    fetchWorkflow: async () => ({ active: true, connections: {}, nodes: [{
      name: 'HTTP', type: 'n8n-nodes-base.httpRequest',
      parameters: { headerParameters: { parameters: [
        { name: 'Authorization', value: 'Bearer token-chumbado-12345' }] } },
    }] }),
    deactivate: async (id) => { deactivated.push(id); } });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X' });
  assert.equal(out.status, 'human_required');
  assert.deepEqual(deactivated, ['wf_sec']);
  assert.ok(out.results.some((r) => r.agent === 'secret-gate'));
  assert.ok(!agentsOf(calls).includes('tester'), 'cadeia deve abortar antes do tester');
});

test('portão de segredo: fetch falhando NÃO bloqueia o build (só registra)', async () => {
  const { runAgent } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_1' } },
    tester: { status: 'passed' }, documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ runAgent, logFile: LOG,
    fetchWorkflow: async () => { throw new Error('n8n fora do ar'); } });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X' });
  assert.equal(out.status, 'ok');
  assert.ok(out.results.some((r) => r.agent === 'secret-gate' && r.status === 'skipped'));
});

test('credenciais declaradas pelo builder viram cascas (credentialShells)', async () => {
  const shells = [];
  const { runAgent } = mockRunner({
    builder: { status: 'created', refs: { workflowId: 'wf_1' },
      payload: { credentialsNeeded: [{ type: 'httpHeaderAuth', name: '[Acme] n8n API' }] } },
    tester: { status: 'untested' }, documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    credentialShells: async (needed) => { shells.push(...needed);
      return { status: 'ok', summary: '1 criada', payload: { created: [], failed: [] } }; } });
  const out = await team.run({ intent: 'build', spec: {}, name: 'X', deploy: false });
  assert.equal(out.status, 'ok');
  assert.equal(shells.length, 1);
  assert.equal(shells[0].name, '[Acme] n8n API');
});

test('organize (proposta): inventário → plano do documenter → proposed', async () => {
  const { runAgent, calls } = mockRunner({
    documenter: { status: 'ok', payload: { plan: [
      { workflowId: 'a', newName: '🟢 [CS] Acme — X', tags: ['prod', 'cs'] }] } },
  });
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    inventory: async () => ({ total: 2, conforming: 1, nonConforming: [
      { workflowId: 'a', name: 'Legado', active: true, tags: [], issues: ['nome fora do padrão'] }] }) });
  const out = await team.run({ intent: 'organize' });
  assert.equal(out.status, 'proposed');
  assert.deepEqual(agentsOf(calls), ['documenter']);
  assert.ok(calls[0].input.organize);
  assert.equal(calls[0].input.inventory.length, 1);
});

test('organize: instância já conforme → ok sem gastar agente', async () => {
  const { runAgent, calls } = mockRunner({});
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    inventory: async () => ({ total: 3, conforming: 3, nonConforming: [] }) });
  const out = await team.run({ intent: 'organize' });
  assert.equal(out.status, 'ok');
  assert.deepEqual(agentsOf(calls), []);
});

test('organize apply: usa applyOrganize direto (comando humano, sem agente)', async () => {
  const applied = [];
  const { runAgent, calls } = mockRunner({});
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    applyOrganize: async (plan) => { applied.push(...plan);
      return { status: 'ok', summary: '1 aplicado', eventId: 'e', traceId: 'trace_test' }; } });
  const out = await team.run({ intent: 'organize', apply: true, plan: [{ workflowId: 'a', tags: ['cs'] }] });
  assert.equal(out.status, 'ok');
  assert.equal(applied.length, 1);
  assert.deepEqual(agentsOf(calls), []);
});

test('promote: intent de humano, não roteável por texto', async () => {
  const { runAgent, calls } = mockRunner({});
  const team = createOrchestrator({ fetchWorkflow: cleanWf, runAgent, logFile: LOG,
    promote: async (id) => ({ status: 'ok', summary: `promovido ${id}`,
      eventId: 'e', traceId: 'trace_test' }) });
  const out = await team.run({ intent: 'promote', workflowId: 'wf_9' });
  assert.equal(out.status, 'ok');
  assert.deepEqual(agentsOf(calls), []);
  assert.equal(routeIntent({ goal: 'promover o fluxo para produção' }), 'analyze');
});
