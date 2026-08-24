// Testes do organize (lib/organize.mjs): inventário, aplicação guardada do
// plano e promoção 🟡→🟢 — tudo com request/snapshot injetados (sem n8n real).

import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inventoryWorkflows, ensureTags, applyOrganizePlan, promoteWorkflow } from '../lib/organize.mjs';

const LOG = join(tmpdir(), `organize-test-${process.pid}.jsonl`);

// Instância fake em memória: workflows + tags, com o subset da API que o
// organize usa (GET/PUT workflows, GET/POST tags, PUT tags do wf, activate).
function fakeInstance({ workflows = [], tags = [] } = {}) {
  const state = {
    wfs: new Map(workflows.map((w) => [w.id, { settings: {}, connections: {}, nodes: [], tags: [], ...w }])),
    tags: [...tags],
    nextTagId: 100,
    calls: [],
  };
  const request = async (method, path, body) => {
    state.calls.push(`${method} ${path}`);
    let m;
    if (method === 'GET' && path.startsWith('/workflows?')) {
      return { data: [...state.wfs.values()], nextCursor: null };
    }
    if (method === 'GET' && (m = path.match(/^\/workflows\/([^/?]+)$/))) {
      const wf = state.wfs.get(decodeURIComponent(m[1]));
      if (!wf) throw new Error('n8n API GET → 404');
      return structuredClone(wf);
    }
    if (method === 'PUT' && (m = path.match(/^\/workflows\/([^/?]+)$/))) {
      const wf = state.wfs.get(decodeURIComponent(m[1]));
      Object.assign(wf, { name: body.name, nodes: body.nodes, connections: body.connections });
      return structuredClone(wf);
    }
    if (method === 'GET' && path.startsWith('/tags')) return { data: [...state.tags], nextCursor: null };
    if (method === 'POST' && path === '/tags') {
      const t = { id: `t${state.nextTagId++}`, name: body.name };
      state.tags.push(t);
      return t;
    }
    if (method === 'PUT' && (m = path.match(/^\/workflows\/([^/?]+)\/tags$/))) {
      const wf = state.wfs.get(decodeURIComponent(m[1]));
      wf.tags = body.map(({ id }) => state.tags.find((t) => t.id === id)).filter(Boolean);
      return wf.tags;
    }
    if (method === 'POST' && (m = path.match(/^\/workflows\/([^/?]+)\/activate$/))) {
      state.wfs.get(decodeURIComponent(m[1])).active = true;
      return { ok: true };
    }
    throw new Error(`fakeInstance: rota não esperada ${method} ${path}`);
  };
  return { state, request };
}

const okSnapshot = async () => ({ status: 'ok', snapshotId: 'snap-1' });
const badSnapshot = async () => ({ status: 'failed', summary: 'n8n fora do ar' });

test('inventário classifica conformes e fora do padrão', async () => {
  const { request } = fakeInstance({
    workflows: [
      { id: 'a', name: '🟢 [CS] Acme — X', active: true, tags: [{ id: 't1', name: 'prod' }, { id: 't2', name: 'cs' }, { id: 't3', name: 'cliente/acme' }] },
      { id: 'b', name: 'Meu fluxo legado', active: true, tags: [] },
    ],
  });
  const inv = await inventoryWorkflows({ request });
  assert.equal(inv.total, 2);
  assert.equal(inv.conforming, 1);
  assert.equal(inv.nonConforming[0].workflowId, 'b');
});

test('ensureTags cria só as que faltam', async () => {
  const { state, request } = fakeInstance({ tags: [{ id: 't1', name: 'prod' }] });
  const map = await ensureTags(['prod', 'cs'], { request });
  assert.equal(map.get('prod'), 't1');
  assert.ok(map.get('cs'));
  assert.equal(state.tags.length, 2);
});

test('applyOrganizePlan renomeia + retagueia com snapshot antes', async () => {
  const snapshots = [];
  const { state, request } = fakeInstance({
    workflows: [{ id: 'a', name: 'Legado', active: false, nodes: [{ id: 'n1' }] }],
  });
  const res = await applyOrganizePlan(
    [{ workflowId: 'a', newName: '🔴 [OPS] Legado', tags: ['ops'] }],
    { request, snapshot: async (id) => { snapshots.push(id); return okSnapshot(); }, logFile: LOG });
  assert.equal(res.status, 'ok');
  assert.deepEqual(snapshots, ['a']);
  assert.equal(state.wfs.get('a').name, '🔴 [OPS] Legado');
  assert.deepEqual(state.wfs.get('a').tags.map((t) => t.name), ['ops']);
});

test('GUARD: newName fora do padrão é recusado (nada muda)', async () => {
  const { state, request } = fakeInstance({
    workflows: [{ id: 'a', name: 'Legado', active: false }],
  });
  const res = await applyOrganizePlan(
    [{ workflowId: 'a', newName: 'ainda sem padrão' }],
    { request, snapshot: okSnapshot, logFile: LOG });
  assert.equal(res.status, 'failed');
  assert.match(res.payload.failed[0].error, /fora do padrão/);
  assert.equal(state.wfs.get('a').name, 'Legado');
});

test('GUARD: snapshot falhou → rename abortado', async () => {
  const { state, request } = fakeInstance({
    workflows: [{ id: 'a', name: 'Legado', active: false }],
  });
  const res = await applyOrganizePlan(
    [{ workflowId: 'a', newName: '🔴 [OPS] Legado' }],
    { request, snapshot: badSnapshot, logFile: LOG });
  assert.equal(res.status, 'failed');
  assert.match(res.payload.failed[0].error, /snapshot falhou/);
  assert.equal(state.wfs.get('a').name, 'Legado');
});

test('entrada só de tags não snapshota (tags não precisam de undo de nós)', async () => {
  const snapshots = [];
  const { state, request } = fakeInstance({
    workflows: [{ id: 'a', name: '🟢 [CS] Acme — X', active: true }],
  });
  const res = await applyOrganizePlan(
    [{ workflowId: 'a', tags: ['prod', 'cs'] }],
    { request, snapshot: async (id) => { snapshots.push(id); return okSnapshot(); }, logFile: LOG });
  assert.equal(res.status, 'ok');
  assert.deepEqual(snapshots, []);
  assert.deepEqual(state.wfs.get('a').tags.map((t) => t.name), ['prod', 'cs']);
});

test('promote: 🟡 vira 🟢, tag teste→prod, fluxo ativa', async () => {
  const { state, request } = fakeInstance({
    workflows: [{ id: 'a', name: '🟡 [CS] Acme — X', active: false,
      tags: [{ id: 't9', name: 'teste' }, { id: 't8', name: 'whatsapp' }] }],
    tags: [{ id: 't9', name: 'teste' }, { id: 't8', name: 'whatsapp' }],
  });
  const res = await promoteWorkflow('a', { request, snapshot: okSnapshot, logFile: LOG });
  assert.equal(res.status, 'ok');
  const wf = state.wfs.get('a');
  assert.equal(wf.name, '🟢 [CS] Acme — X');
  assert.equal(wf.active, true);
  const names = wf.tags.map((t) => t.name);
  assert.ok(names.includes('prod') && !names.includes('teste'));
  assert.ok(names.includes('whatsapp'));   // tag livre preservada
});

test('promote recusa fluxo que não está em 🟡', async () => {
  const { request } = fakeInstance({
    workflows: [{ id: 'a', name: '🟢 [CS] Acme — X', active: true }],
  });
  const res = await promoteWorkflow('a', { request, snapshot: okSnapshot, logFile: LOG });
  assert.equal(res.status, 'failed');
  assert.match(res.summary, /🟡/);
});

test('promote recusa nome fora do padrão', async () => {
  const { request } = fakeInstance({ workflows: [{ id: 'a', name: 'Legado', active: false }] });
  const res = await promoteWorkflow('a', { request, snapshot: okSnapshot, logFile: LOG });
  assert.equal(res.status, 'failed');
  assert.match(res.summary, /organize/);
});
