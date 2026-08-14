// Testes da escrita guardada de sticky notes (lib/annotate.mjs).
// O `request` (API n8n) é mockado — sem rede.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyStickyNote } from '../lib/annotate.mjs';

let seq = 0;
const LOG = () => join(tmpdir(), `n8n-annotate-${process.pid}-${++seq}.jsonl`);

// Mock do n8n: mantém um workflow em memória; registra o body do último PUT.
function mockN8n(nodes, settings = { availableInMCP: true, executionOrder: 'v1', errorWorkflow: 'e1' }) {
  let wf = { name: 'WF', nodes: nodes.map((n) => ({ ...n })), connections: {}, settings, active: true };
  let lastPut = null;
  const request = async (method, _path, body) => {
    if (method === 'GET') return JSON.parse(JSON.stringify(wf));
    if (method === 'PUT') { lastPut = body; wf = { ...wf, ...body }; return wf; }
  };
  return { request, lastPut: () => lastPut, state: () => wf };
}

const STICKY = 'n8n-nodes-base.stickyNote';

test('adiciona uma sticky note (+1 nó, guard de integridade ok)', async () => {
  const m = mockN8n([{ id: 'a', type: 'n8n-nodes-base.set', name: 'Set' }]);
  const r = await applyStickyNote(
    { workflowId: 'wf1', content: '## Nota', title: 'T' },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(r.payload.nodes, 2);
  const added = m.state().nodes.find((n) => n.type === STICKY);
  assert.equal(added.parameters.content, '## Nota');
  assert.equal(added.name, 'T');
});

test('sanitiza settings — dropa availableInMCP no PUT', async () => {
  const m = mockN8n([{ id: 'a', type: 'n8n-nodes-base.set', name: 'Set' }]);
  await applyStickyNote({ workflowId: 'wf1', content: 'x' }, { request: m.request, logFile: LOG() });
  const put = m.lastPut();
  assert.ok(!('availableInMCP' in put.settings), 'availableInMCP não pode ir no PUT');
  assert.equal(put.settings.executionOrder, 'v1');   // campos válidos preservados
  assert.equal(put.settings.errorWorkflow, 'e1');
});

test('GUARD: recusa editar um nó que NÃO é stickyNote (não toca lógica)', async () => {
  const m = mockN8n([{ id: 'logic1', type: 'n8n-nodes-base.code', name: 'Code', parameters: { jsCode: 'x' } }]);
  const r = await applyStickyNote(
    { workflowId: 'wf1', content: 'hack', nodeId: 'logic1' },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /forbidden/);
  // o nó de lógica permaneceu intacto
  assert.equal(m.state().nodes[0].parameters.jsCode, 'x');
});

test('edita uma sticky note existente por nodeId', async () => {
  const m = mockN8n([
    { id: 'a', type: 'n8n-nodes-base.set', name: 'Set' },
    { id: 's1', type: STICKY, name: 'Nota', parameters: { content: 'velho' } },
  ]);
  const r = await applyStickyNote(
    { workflowId: 'wf1', content: 'novo', nodeId: 's1' },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(r.payload.nodes, 2);                  // editou, não adicionou
  assert.equal(m.state().nodes.find((n) => n.id === 's1').parameters.content, 'novo');
});

test('GUARD de integridade: se um nó pré-existente some após o PUT → human_required', async () => {
  // request que "perde" um nó no GET pós-PUT
  let calls = 0;
  const wf = { name: 'WF', nodes: [{ id: 'a', type: 'n8n-nodes-base.set' }], connections: {}, settings: {}, active: true };
  const request = async (method) => {
    if (method === 'PUT') return wf;
    calls++;
    // 1º GET: estado real; 2º GET (verificação): devolve vazio (nó sumiu)
    return calls === 1 ? JSON.parse(JSON.stringify(wf)) : { ...wf, nodes: [] };
  };
  const r = await applyStickyNote({ workflowId: 'wf1', content: 'x' }, { request, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /integrity/);
});

test('content vazio → failed', async () => {
  const m = mockN8n([]);
  const r = await applyStickyNote({ workflowId: 'wf1' }, { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /invalid_input/);
});

test('GUARD de active: se o PUT desativar o fluxo → human_required', async () => {
  // GET inicial active:true; GET de verificação active:false (simula API que dropou active)
  const wf = { name: 'WF', nodes: [{ id: 'a', type: 'n8n-nodes-base.set' }], connections: {}, settings: {}, active: true };
  let gets = 0;
  const request = async (method) => {
    if (method === 'PUT') return wf;
    gets++;
    return gets === 1
      ? { ...JSON.parse(JSON.stringify(wf)), active: true }
      : { ...JSON.parse(JSON.stringify(wf)), nodes: [...wf.nodes, { id: 's', type: STICKY }], active: false };
  };
  const r = await applyStickyNote({ workflowId: 'wf1', content: 'x' }, { request, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /active mudou/);
});

test('GUARD de segredo: recusa gravar nota com JWT no content', async () => {
  const m = mockN8n([{ id: 'a', type: 'n8n-nodes-base.set' }]);
  const jwt = 'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(10);
  const r = await applyStickyNote({ workflowId: 'wf1', content: `chave: ${jwt}` }, { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /secret_in_content/);
  assert.equal(m.state().nodes.length, 1); // nada foi gravado
});

test('redação: segredo numa mensagem de erro não vaza no summary', async () => {
  const sk = 'sk-' + 'a'.repeat(24);
  const request = async () => { throw new Error(`n8n API GET → 500: leaked ${sk}`); };
  const r = await applyStickyNote({ workflowId: 'wf1', content: 'ok' }, { request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.ok(!r.summary.includes(sk), 'o segredo não pode aparecer no summary');
  assert.match(r.summary, /\[redacted\]/);
});
