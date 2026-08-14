// Testes da substituição guardada de nó (lib/migrate-node.mjs). request mockado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyNodeMigration } from '../lib/migrate-node.mjs';

let seq = 0;
const LOG = () => join(tmpdir(), `n8n-migrate-${process.pid}-${++seq}.jsonl`);

const HTTP = 'n8n-nodes-base.httpRequest';
const ZAP = 'n8n-nodes-zap-gateway.zapGateway';

function mockN8n(nodes, { connections = {}, settings = { availableInMCP: true, executionOrder: 'v1' }, active = true } = {}) {
  let wf = { name: 'WF', nodes: nodes.map((n) => ({ ...n })), connections, settings, active };
  let lastPut = null;
  const request = async (method, _path, body) => {
    if (method === 'GET') return JSON.parse(JSON.stringify(wf));
    if (method === 'PUT') { lastPut = body; wf = { ...wf, ...body }; return wf; }
  };
  return { request, lastPut: () => lastPut, state: () => wf };
}

const newZap = (over = {}) => ({
  type: ZAP, typeVersion: 1,
  parameters: { instanceId: 'i1', resource: 'message', operation: 'sendText', phone: '={{ $json.phone }}', message: '={{ $json.t }}' },
  credentials: { zapGatewayApi: { id: 'c1' } }, ...over,
});

test('migra HTTP Request → zapGateway, preservando id/name e contagem', async () => {
  const m = mockN8n([
    { id: 'trig', type: 'n8n-nodes-base.manualTrigger', name: 'Trigger' },
    { id: 'h1', type: HTTP, name: 'Enviar WhatsApp', position: [10, 20], parameters: { url: 'https://api.z-api.io/x' } },
  ]);
  const r = await applyNodeMigration(
    { workflowId: 'wf1', targetNodeId: 'h1', newNode: newZap() },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'ok');
  const migrated = m.state().nodes.find((n) => n.id === 'h1');
  assert.equal(migrated.type, ZAP);
  assert.equal(migrated.name, 'Enviar WhatsApp'); // name preservado
  assert.deepEqual(migrated.position, [10, 20]);   // posição preservada
  assert.equal(m.state().nodes.length, 2);         // contagem inalterada
});

test('preserva as conexões (name preservado → links intactos)', async () => {
  const connections = { 'Trigger': { main: [[{ node: 'Enviar WhatsApp', type: 'main', index: 0 }]] } };
  const m = mockN8n([
    { id: 'trig', type: 'n8n-nodes-base.manualTrigger', name: 'Trigger' },
    { id: 'h1', type: HTTP, name: 'Enviar WhatsApp', parameters: {} },
  ], { connections });
  const r = await applyNodeMigration({ workflowId: 'wf1', targetNodeName: 'Enviar WhatsApp', newNode: newZap() },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.deepEqual(m.state().connections, connections); // conexões idênticas
});

test('GUARD origem: recusa migrar um nó que NÃO é httpRequest', async () => {
  const m = mockN8n([{ id: 'c1', type: 'n8n-nodes-base.code', name: 'Code', parameters: { jsCode: 'x' } }]);
  const r = await applyNodeMigration({ workflowId: 'wf1', targetNodeId: 'c1', newNode: newZap() },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /forbidden/);
  assert.equal(m.lastPut(), null);                 // nada gravado
  assert.equal(m.state().nodes[0].type, 'n8n-nodes-base.code');
});

test('GUARD destino: recusa newNode.type fora da allowlist de migração', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'X', parameters: {} }]);
  const r = await applyNodeMigration(
    { workflowId: 'wf1', targetNodeId: 'h1', newNode: { type: 'n8n-nodes-base.code', parameters: { jsCode: 'hack()' } } },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /forbidden/);
  assert.equal(m.lastPut(), null);
});

test('GUARD segredo: recusa newNode com JWT cru', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'X', parameters: {} }]);
  const jwt = 'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(10);
  const r = await applyNodeMigration(
    { workflowId: 'wf1', targetNodeId: 'h1', newNode: newZap({ parameters: { token: jwt } }) },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /secret_in_node/);
  assert.equal(m.lastPut(), null);
});

test('GUARD credencial inline: recusa credencial com valores (não só id/name)', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'X', parameters: {} }]);
  const r = await applyNodeMigration(
    { workflowId: 'wf1', targetNodeId: 'h1',
      newNode: newZap({ credentials: { zapGatewayApi: { name: 'inline', token: 'valor-cru-sem-prefixo' } } }) },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /credential_inline/);
  assert.equal(m.lastPut(), null);
});

test('nó alvo inexistente → human_required', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'X', parameters: {} }]);
  const r = await applyNodeMigration({ workflowId: 'wf1', targetNodeId: 'nao-existe', newNode: newZap() },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /not_found/);
});

test('validação estrutural falha (conexão órfã pré-existente) → human_required, sem PUT', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'Send', parameters: {} }],
    { connections: { 'Send': { main: [[{ node: 'Fantasma', type: 'main', index: 0 }]] } } });
  const r = await applyNodeMigration({ workflowId: 'wf1', targetNodeId: 'h1', newNode: newZap() },
    { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /validation_failed/);
  assert.equal(m.lastPut(), null);
});

test('settings sanitizado no PUT (dropa availableInMCP)', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'X', parameters: {} }]);
  await applyNodeMigration({ workflowId: 'wf1', targetNodeId: 'h1', newNode: newZap() },
    { request: m.request, logFile: LOG() });
  assert.ok(!('availableInMCP' in m.lastPut().settings));
  assert.equal(m.lastPut().settings.executionOrder, 'v1');
});

test('GUARD active: se o PUT desativa o fluxo → human_required', async () => {
  const wf = { name: 'WF', nodes: [{ id: 'h1', type: HTTP, name: 'X', parameters: {} }], connections: {}, settings: {}, active: true };
  let gets = 0;
  const request = async (method, _p, body) => {
    if (method === 'PUT') return wf;
    gets++;
    if (gets === 1) return JSON.parse(JSON.stringify(wf));
    return { ...JSON.parse(JSON.stringify(wf)), nodes: [{ id: 'h1', type: ZAP, name: 'X' }], active: false };
  };
  const r = await applyNodeMigration({ workflowId: 'wf1', targetNodeId: 'h1', newNode: newZap() }, { request, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /active mudou/);
});

test('input inválido (sem newNode) → failed', async () => {
  const m = mockN8n([{ id: 'h1', type: HTTP, name: 'X' }]);
  const r = await applyNodeMigration({ workflowId: 'wf1', targetNodeId: 'h1' }, { request: m.request, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /invalid_input/);
});
