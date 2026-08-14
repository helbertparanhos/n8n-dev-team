// Testes do snapshot/rollback (lib/snapshot.mjs). `request` (API n8n) mockado e
// diretório de snapshots em tmp — sem rede, sem tocar o projeto.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';

import { takeSnapshot, listSnapshots, restoreSnapshot } from '../lib/snapshot.mjs';

let seq = 0;
const LOG = () => join(tmpdir(), `n8n-snapshot-${process.pid}-${++seq}.jsonl`);
const DIR = () => mkdtempSync(join(tmpdir(), `n8n-snaps-${process.pid}-`));

// Mock do n8n: workflow em memória, registra o último PUT.
function mockN8n(nodes, { active = true, connections = {}, settings = { availableInMCP: true, executionOrder: 'v1' } } = {}) {
  let wf = { name: 'WF', nodes: nodes.map((n) => ({ ...n })), connections, settings, active };
  let lastPut = null;
  const request = async (method, _path, body) => {
    if (method === 'GET') return JSON.parse(JSON.stringify(wf));
    if (method === 'PUT') { lastPut = body; wf = { ...wf, ...body }; return wf; }
  };
  return { request, lastPut: () => lastPut, state: () => wf,
    // simula alguém (o fixer) mutando o fluxo entre o snapshot e o rollback
    mutate: (fn) => { wf = fn(JSON.parse(JSON.stringify(wf))); } };
}

const NODES = [
  { id: 'a', name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'x' } },
  { id: 'b', name: 'Set', type: 'n8n-nodes-base.set', parameters: { value: 1 } },
];

test('takeSnapshot grava o workflow em disco', async () => {
  const m = mockN8n(NODES);
  const dir = DIR();
  const r = await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG(), reason: 'fix:null_ref' });

  assert.equal(r.status, 'ok');
  assert.equal(r.nodes, 2);
  assert.ok(r.snapshotId);
  const list = listSnapshots('wf1', { dir });
  assert.equal(list.length, 1);
  assert.equal(list[0].reason, 'fix:null_ref');
  assert.equal(list[0].nodes, 2);
});

test('takeSnapshot: n8n fora do ar → failed (e o orquestrador aborta a mutação)', async () => {
  const request = async () => { throw new Error('n8n API GET → 503'); };
  const r = await takeSnapshot('wf1', { request, dir: DIR(), logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /503/);
});

test('takeSnapshot sem workflowId → failed', async () => {
  const r = await takeSnapshot(undefined, { request: async () => ({}), dir: DIR(), logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /invalid_input/);
});

test('rollback restaura o estado anterior (undo de uma mutação)', async () => {
  const m = mockN8n(NODES);
  const dir = DIR();
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });

  // o "fixer" muta: apaga um nó e muda um parâmetro
  m.mutate((wf) => ({ ...wf, nodes: [{ ...wf.nodes[0] }] }));
  assert.equal(m.state().nodes.length, 1);

  const r = await restoreSnapshot({ workflowId: 'wf1' }, { request: m.request, dir, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(m.state().nodes.length, 2);                    // voltou
  assert.deepEqual(m.state().nodes.map((n) => n.id), ['a', 'b']);
});

test('rollback usa o snapshot MAIS RECENTE por padrão', async () => {
  const m = mockN8n(NODES);
  const dir = DIR();
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG(), reason: 'primeiro' });
  m.mutate((wf) => ({ ...wf, nodes: [...wf.nodes, { id: 'c', name: 'Novo', type: 'n8n-nodes-base.set' }] }));
  await new Promise((r) => setTimeout(r, 5)); // ids de snapshot são ordenados por tempo (ISO)
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG(), reason: 'segundo' });

  const list = listSnapshots('wf1', { dir });
  assert.equal(list.length, 2);
  assert.equal(list[0].reason, 'segundo');                    // mais recente primeiro
  assert.equal(list[0].nodes, 3);

  m.mutate((wf) => ({ ...wf, nodes: [] }));                   // desastre
  const r = await restoreSnapshot({ workflowId: 'wf1' }, { request: m.request, dir, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(m.state().nodes.length, 3);                    // voltou ao 'segundo'
});

test('rollback aceita um snapshotId específico', async () => {
  const m = mockN8n(NODES);
  const dir = DIR();
  const first = await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });
  m.mutate((wf) => ({ ...wf, nodes: [...wf.nodes, { id: 'c', name: 'Novo', type: 'n8n-nodes-base.set' }] }));
  await new Promise((r) => setTimeout(r, 5));
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });

  const r = await restoreSnapshot({ workflowId: 'wf1', snapshotId: first.snapshotId },
    { request: m.request, dir, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(m.state().nodes.length, 2);                    // voltou ao PRIMEIRO (2 nós)
});

test('rollback sanitiza settings no PUT (dropa availableInMCP)', async () => {
  const m = mockN8n(NODES);
  const dir = DIR();
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });
  await restoreSnapshot({ workflowId: 'wf1' }, { request: m.request, dir, logFile: LOG() });
  assert.equal(m.lastPut().settings.availableInMCP, undefined);
  assert.equal(m.lastPut().settings.executionOrder, 'v1');
});

test('rollback sem snapshot salvo → failed', async () => {
  const m = mockN8n(NODES);
  const r = await restoreSnapshot({ workflowId: 'wf_desconhecido' },
    { request: m.request, dir: DIR(), logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /not_found/);
});

test('GUARD: snapshot corrompido (sem nodes) NÃO é restaurado', async () => {
  const dir = DIR();
  const m = mockN8n(NODES);
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });
  // corrompe o arquivo no disco (truncado/editado à mão)
  const target = join(dir, 'wf1');
  const file = join(target, readdirSync(target)[0]);
  writeFileSync(file, JSON.stringify({ snapshotId: 'x', workflow: { name: 'WF' } }), 'utf8');

  const r = await restoreSnapshot({ workflowId: 'wf1' }, { request: m.request, dir, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /corrupt_snapshot/);
  assert.equal(m.lastPut(), null, 'nada pode ter sido gravado no n8n');
  assert.equal(m.state().nodes.length, 2);                    // fluxo intacto
});

test('GUARD de active: se o fluxo não voltar ao estado do snapshot → human_required', async () => {
  const m = mockN8n(NODES, { active: true });
  const dir = DIR();
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });
  m.mutate((wf) => ({ ...wf, active: false }));               // alguém desativou

  const r = await restoreSnapshot({ workflowId: 'wf1' }, { request: m.request, dir, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /active/);
  assert.match(r.humanInstructions, /wf1/);
});

test('GUARD de integridade: nó do snapshot não volta após o PUT → human_required', async () => {
  const m = mockN8n(NODES);
  const dir = DIR();
  await takeSnapshot('wf1', { request: m.request, dir, logFile: LOG() });
  // n8n "engole" um nó no PUT (cenário patológico)
  const request = async (method, path, body) => {
    if (method === 'PUT') return m.request('PUT', path, { ...body, nodes: body.nodes.slice(0, 1) });
    return m.request(method, path, body);
  };
  const r = await restoreSnapshot({ workflowId: 'wf1' }, { request, dir, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /integrity/);
});
