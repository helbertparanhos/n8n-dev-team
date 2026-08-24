// Testes do adaptador de memória (lib/memory.mjs) e da integração com o
// orquestrador. Cada teste usa um logFile temporário próprio — sem rede, sem n8n.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, existsSync, rmSync } from 'node:fs';

import { createMemory } from '../lib/memory.mjs';
import { createOrchestrator } from '../lib/orchestrate.mjs';

let seq = 0;
function freshLog() {
  const f = join(tmpdir(), `n8n-mem-${process.pid}-${++seq}.jsonl`);
  if (existsSync(f)) rmSync(f);
  return f;
}

// ─── saveClient / getClient ──────────────────────────────────────────────────
test('saveClient grava um evento client.recorded e getClient recupera', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  const ev = mem.saveClient({
    clientId: 'acme', clientName: 'ACME Ltda',
    prompt: 'Atenda leads com tom formal', services: ['lead-capture'], workflows: ['wf_1'],
  });
  assert.equal(ev.action, 'client.recorded');
  assert.equal(ev.refs.clientId, 'acme');

  const got = mem.getClient('acme');
  assert.equal(got.clientName, 'ACME Ltda');
  assert.deepEqual(got.services, ['lead-capture']);
  assert.equal(got._eventId, ev.eventId);
});

test('getClient devolve o registro MAIS RECENTE', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  mem.saveClient({ clientId: 'acme', notes: 'v1', services: ['a'] });
  mem.saveClient({ clientId: 'acme', notes: 'v2', services: ['a', 'b'] });
  const got = mem.getClient('acme');
  assert.equal(got.notes, 'v2');
  assert.deepEqual(got.services, ['a', 'b']);
});

test('getClient acha registro mesmo com >100 client.recorded mais recentes (regressão limit)', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  // O registro do 'antigo' vem primeiro, depois 150 registros de outros clientes.
  mem.saveClient({ clientId: 'antigo', clientName: 'Antigo Ltda', services: ['x'] });
  for (let i = 0; i < 150; i++) mem.saveClient({ clientId: `c${i}`, services: ['y'] });
  // Antes do fix, readEvents truncava nos últimos 100 ANTES do filtro de refs → null.
  const got = mem.getClient('antigo');
  assert.ok(got, 'deveria achar o registro antigo fora da janela dos últimos 100');
  assert.equal(got.clientName, 'Antigo Ltda');
});

test('queryEvents respeita o limit DEPOIS de filtrar por refs', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  for (let i = 0; i < 5; i++) mem.logEvent({ kind: 'ops', action: 'x', refs: { workflowId: 'wf' } });
  assert.equal(mem.queryEvents({ refs: { workflowId: 'wf' }, limit: 2 }).length, 2);
});

test('getClient de cliente inexistente → null', () => {
  const mem = createMemory({ logFile: freshLog() });
  assert.equal(mem.getClient('nao-existe'), null);
  assert.equal(mem.getClient(undefined), null);
});

test('saveClient exige clientId', () => {
  const mem = createMemory({ logFile: freshLog() });
  assert.throws(() => mem.saveClient({ clientName: 'sem id' }), /clientId/);
});

test('saveClient derruba segredos do registro', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  mem.saveClient({ clientId: 'acme', apiKey: 'sk-123', notes: 'ok', token: 'abc' });
  const raw = readFileSync(logFile, 'utf8');
  assert.ok(!raw.includes('sk-123'), 'apiKey não pode vazar');
  assert.ok(!raw.includes('"token"'), 'token não pode vazar');
  const got = mem.getClient('acme');
  assert.equal(got.notes, 'ok');
  assert.equal(got.apiKey, undefined);
});

// ─── queryEvents / searchIncidents / getStats ────────────────────────────────
test('queryEvents filtra por refs e status', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  mem.logEvent({ kind: 'ops', action: 'x.y', status: 'ok', refs: { workflowId: 'wf_1' } });
  mem.logEvent({ kind: 'ops', action: 'x.y', status: 'failed', refs: { workflowId: 'wf_2' } });

  assert.equal(mem.queryEvents({ refs: { workflowId: 'wf_1' } }).length, 1);
  assert.equal(mem.queryEvents({ status: 'failed' }).length, 1);
  assert.equal(mem.queryEvents({ action: 'x.y' }).length, 2);
});

test('searchIncidents acha por categoria, workflow e texto', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  mem.logEvent({ kind: 'incident', action: 'fix.completed', category: 'null_ref',
    refs: { workflowId: 'wf_1' }, error: { message: 'Cannot read email of undefined' } });
  mem.logEvent({ kind: 'incident', action: 'fix.completed', category: 'auth',
    refs: { workflowId: 'wf_2' }, error: { message: '401 unauthorized' } });

  assert.equal(mem.searchIncidents({ category: 'null_ref' }).length, 1);
  assert.equal(mem.searchIncidents({ workflowId: 'wf_2' }).length, 1);
  assert.equal(mem.searchIncidents({ text: 'unauthorized' }).length, 1);
  assert.equal(mem.searchIncidents({ text: 'email' })[0].refs.workflowId, 'wf_1');
});

test('getStats agrupa e soma custo', () => {
  const logFile = freshLog();
  const mem = createMemory({ logFile });
  mem.logEvent({ kind: 'ops', action: 'a', category: 'null_ref', cost: { usd: 0.10 } });
  mem.logEvent({ kind: 'ops', action: 'b', category: 'null_ref', cost: { usd: 0.20 } });
  mem.logEvent({ kind: 'ops', action: 'c', category: 'auth' });
  const stats = mem.getStats({ groupBy: 'category' });
  assert.equal(stats.null_ref.count, 2);
  assert.ok(Math.abs(stats.null_ref.costUsd - 0.30) < 1e-9);
  assert.equal(stats.auth.count, 1);
});

// ─── Integração com o orquestrador ───────────────────────────────────────────
function mockRunner(scripted) {
  const calls = [];
  let i = 0;
  const runAgent = async (agent, input) => {
    const eventId = `ev_${++i}`;
    calls.push({ agent, input, eventId });
    const resp = (typeof scripted === 'function' ? scripted(agent, input) : scripted[agent]) || {};
    return { agent, status: 'ok', refs: input?.refs || {}, summary: null, payload: {},
      humanInstructions: null, eventId, traceId: 'trace_test', ...resp };
  };
  return { runAgent, calls };
}

const cleanWf = async (id) => ({ id, active: false, nodes: [], connections: {} });

test('build-loop persiste o registro do cliente após documentar', async () => {
  const logFile = freshLog();
  const { runAgent } = mockRunner({
    builder: { status: 'deployed', refs: { workflowId: 'wf_9' } },
    tester: { status: 'passed' },
    documenter: { status: 'ok' },
  });
  const team = createOrchestrator({ runAgent, logFile, fetchWorkflow: cleanWf });
  await team.run({
    intent: 'build', spec: {}, name: 'X',
    clientRecord: { clientId: 'acme', clientName: 'ACME', services: ['lead-capture'] },
  });

  const got = team.memory.getClient('acme');
  assert.equal(got.clientName, 'ACME');
  assert.deepEqual(got.workflows, ['wf_9']);   // workflowId injetado no registro
});

test('run faz recall do cliente antes de planejar e injeta em task.recalledClient', async () => {
  const logFile = freshLog();
  // Pré-grava um cliente.
  createMemory({ logFile }).saveClient({ clientId: 'acme', clientName: 'ACME', services: ['x'] });

  let builderInput = null;
  const { runAgent } = mockRunner((agent, input) => {
    if (agent === 'builder') { builderInput = input; return { status: 'deployed', refs: { workflowId: 'wf_1' } }; }
    if (agent === 'tester') return { status: 'passed' };
    if (agent === 'documenter') return { status: 'ok' };
  });
  const team = createOrchestrator({ runAgent, logFile, fetchWorkflow: cleanWf });
  const out = await team.run({ intent: 'build', clientId: 'acme', spec: {}, name: 'X' });

  assert.equal(out.status, 'ok');
  // o recall aconteceu (o cliente existia antes do run)
  const recalled = team.memory.getClient('acme');
  assert.equal(recalled.clientName, 'ACME');
  // e o contexto recuperado FOI entregue ao builder (não descartado)
  assert.ok(builderInput.recalledClient, 'builder deveria receber recalledClient');
  assert.equal(builderInput.recalledClient.clientName, 'ACME');
});
