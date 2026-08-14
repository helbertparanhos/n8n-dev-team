// Testes do disparo guardado (lib/smoke-run.mjs). `request` (API n8n), `fetch`
// (webhook) e `sleep` (poll) são mockados — sem rede, sem espera real.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { smokeRun, detectSideEffects, webhookUrl, webhookBase, SIDE_EFFECT_TYPES } from '../lib/smoke-run.mjs';

let seq = 0;
const LOG = () => join(tmpdir(), `n8n-smoke-${process.pid}-${++seq}.jsonl`);

const WEBHOOK = { id: 'w', name: 'Webhook', type: 'n8n-nodes-base.webhook',
  parameters: { path: 'lead-capture', httpMethod: 'POST' } };
const SET = { id: 's', name: 'Set', type: 'n8n-nodes-base.set', parameters: {} };
const ZAP = { id: 'z', name: 'Enviar WhatsApp', type: 'n8n-nodes-zap-gateway.zapGateway', parameters: {} };

// Mock do n8n: um workflow + uma lista de execuções que cresce quando o webhook
// é chamado (é isso que o n8n faz de verdade).
function mockN8n(nodes, { active = true, preExecutions = [] } = {}) {
  const wf = { name: 'WF', nodes, connections: {}, settings: {}, active };
  let executions = [...preExecutions];
  const request = async (method, path) => {
    if (method === 'GET' && path.startsWith('/workflows/')) return JSON.parse(JSON.stringify(wf));
    if (method === 'GET' && path.startsWith('/executions')) {
      return { data: [...executions].reverse().map((id) => ({ id })) };
    }
  };
  return { request, fire: (id) => executions.push(id), executions: () => executions };
}

const noSleep = async () => {};
const okFetch = (m, newExecId, status = 200) => async () => { m.fire(newExecId); return { status }; };

process.env.N8N_API_URL = process.env.N8N_API_URL || 'https://n8n.exemplo.test';

// ─── detectSideEffects ───────────────────────────────────────────────────────
test('detectSideEffects acha nós que agem no mundo real', () => {
  const found = detectSideEffects([SET, ZAP]);
  assert.equal(found.length, 1);
  assert.equal(found[0].node, 'Enviar WhatsApp');
});

test('detectSideEffects: HTTP GET é aceitável; POST/PUT/DELETE não', () => {
  const get = { name: 'Buscar', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET' } };
  const post = { name: 'Criar lead', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST' } };
  assert.equal(detectSideEffects([get]).length, 0);
  assert.equal(detectSideEffects([post]).length, 1);
  assert.match(detectSideEffects([post])[0].why, /HTTP POST/);
});

test('detectSideEffects: httpRequest sem method explícito é GET (default do n8n)', () => {
  assert.equal(detectSideEffects([{ name: 'H', type: 'n8n-nodes-base.httpRequest', parameters: {} }]).length, 0);
});

test('detectSideEffects ignora nó desligado (não roda)', () => {
  assert.equal(detectSideEffects([{ ...ZAP, disabled: true }]).length, 0);
});

test('SIDE_EFFECT_TYPES cobre os canais de envio usados pelo time', () => {
  for (const t of ['n8n-nodes-zap-gateway.zapGateway', 'n8n-nodes-base.emailSend', 'n8n-nodes-base.slack']) {
    assert.ok(SIDE_EFFECT_TYPES.has(t), `${t} deveria ser efeito colateral`);
  }
});

test('webhookUrl normaliza barras', () => {
  assert.equal(webhookUrl('https://n8n.x/', '/abc'), 'https://n8n.x/webhook/abc');
});

test('webhookBase: N8N_WEBHOOK_URL vence a API (instância em modo fila, hosts separados)', () => {
  const prev = { w: process.env.N8N_WEBHOOK_URL, a: process.env.N8N_API_URL };
  try {
    process.env.N8N_API_URL = 'https://n8neditor.x/';
    process.env.N8N_WEBHOOK_URL = 'https://n8nwebhook.x/';
    assert.equal(webhookBase(), 'https://n8nwebhook.x');   // sem barra final, host do webhook
  } finally {
    if (prev.w === undefined) delete process.env.N8N_WEBHOOK_URL; else process.env.N8N_WEBHOOK_URL = prev.w;
    if (prev.a === undefined) delete process.env.N8N_API_URL; else process.env.N8N_API_URL = prev.a;
  }
});

test('webhookBase: sem N8N_WEBHOOK_URL, cai para a API (instância single-host)', () => {
  const prev = { w: process.env.N8N_WEBHOOK_URL, a: process.env.N8N_API_URL };
  try {
    delete process.env.N8N_WEBHOOK_URL;
    process.env.N8N_API_URL = 'https://n8n.x/';
    assert.equal(webhookBase(), 'https://n8n.x');
  } finally {
    if (prev.w === undefined) delete process.env.N8N_WEBHOOK_URL; else process.env.N8N_WEBHOOK_URL = prev.w;
    if (prev.a === undefined) delete process.env.N8N_API_URL; else process.env.N8N_API_URL = prev.a;
  }
});

// ─── GUARD do efeito colateral (o coração do módulo) ─────────────────────────
test('GUARD: recusa disparar fluxo que manda WhatsApp de verdade', async () => {
  const m = mockN8n([WEBHOOK, ZAP]);
  let fired = false;
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: async () => { fired = true; return { status: 200 }; },
      sleepFn: noSleep, logFile: LOG() });

  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /side_effects/);
  assert.equal(fired, false, 'não pode ter disparado o webhook');
  assert.equal(r.payload.sideEffects[0].node, 'Enviar WhatsApp');
  assert.match(r.humanInstructions, /--smoke-force/);
});

test('allowSideEffects: true → dispara (decisão humana explícita) e marca forced', async () => {
  const m = mockN8n([WEBHOOK, ZAP]);
  const r = await smokeRun({ workflowId: 'wf1', allowSideEffects: true },
    { request: m.request, fetchFn: okFetch(m, '900'), sleepFn: noSleep, logFile: LOG() });

  assert.equal(r.status, 'ok');
  assert.equal(r.payload.executionId, '900');
  assert.equal(r.payload.forced, true);
});

// ─── Caminho feliz ───────────────────────────────────────────────────────────
test('dispara e devolve o executionId da execução NOVA', async () => {
  const m = mockN8n([WEBHOOK, SET], { preExecutions: ['100', '101'] });
  const r = await smokeRun({ workflowId: 'wf1', payload: { email: 'a@b.c' } },
    { request: m.request, fetchFn: okFetch(m, '102'), sleepFn: noSleep, logFile: LOG() });

  assert.equal(r.status, 'ok');
  assert.equal(r.payload.executionId, '102');       // ignora as 2 pré-existentes
  assert.equal(r.refs.executionId, '102');
  assert.equal(r.payload.method, 'POST');
});

test('o payload da tarefa vai no corpo do POST', async () => {
  const m = mockN8n([WEBHOOK, SET]);
  let body = null;
  const fetchFn = async (_url, init) => { body = init.body; m.fire('1'); return { status: 200 }; };
  await smokeRun({ workflowId: 'wf1', payload: { nome: 'ACME' } },
    { request: m.request, fetchFn, sleepFn: noSleep, logFile: LOG() });
  assert.deepEqual(JSON.parse(body), { nome: 'ACME' });
});

test('webhook GET não manda body', async () => {
  const m = mockN8n([{ ...WEBHOOK, parameters: { path: 'p', httpMethod: 'GET' } }, SET]);
  let init = null;
  const fetchFn = async (_u, i) => { init = i; m.fire('1'); return { status: 200 }; };
  await smokeRun({ workflowId: 'wf1', payload: { a: 1 } },
    { request: m.request, fetchFn, sleepFn: noSleep, logFile: LOG() });
  assert.equal(init.body, undefined);
});

test('webhook responde 500 (o fluxo quebrou) → ainda é ok: existe execução para o tester julgar', async () => {
  const m = mockN8n([WEBHOOK, SET]);
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: okFetch(m, '55', 500), sleepFn: noSleep, logFile: LOG() });

  // o smoke NÃO julga passou/falhou — só produz a execução. Quem julga é o tester.
  assert.equal(r.status, 'ok');
  assert.equal(r.payload.executionId, '55');
  assert.equal(r.payload.hookStatus, 500);
});

// ─── Guards de pré-condição ──────────────────────────────────────────────────
test('GUARD: fluxo inativo → human_required (webhook de produção não responde)', async () => {
  const m = mockN8n([WEBHOOK, SET], { active: false });
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: okFetch(m, '1'), sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /inactive/);
});

test('GUARD: sem webhook trigger → human_required (não há como disparar por HTTP)', async () => {
  const m = mockN8n([{ id: 'c', name: 'Cron', type: 'n8n-nodes-base.scheduleTrigger' }, SET]);
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: okFetch(m, '1'), sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /no_webhook/);
});

test('GUARD: 2+ webhooks → human_required (qual disparar não é decisão do código)', async () => {
  const m = mockN8n([WEBHOOK, { ...WEBHOOK, id: 'w2', name: 'Webhook 2' }, SET]);
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: okFetch(m, '1'), sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /ambiguous_webhook/);
});

test('webhook 404 → failed (não registrado / path errado)', async () => {
  const m = mockN8n([WEBHOOK, SET]);
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: async () => ({ status: 404 }), sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /webhook_404/);
});

test('nenhuma execução aparece no prazo → human_required (não fingimos ter validado)', async () => {
  const m = mockN8n([WEBHOOK, SET]);
  const r = await smokeRun({ workflowId: 'wf1', waitMs: 10, pollMs: 1 },
    { request: m.request, fetchFn: async () => ({ status: 200 }), sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'human_required');
  assert.match(r.summary, /no_execution/);
});

test('webhook inalcançável (erro de rede real) → failed', async () => {
  const m = mockN8n([WEBHOOK, SET]);
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn: async () => { throw new Error('ECONNREFUSED'); },
      sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'failed');
  assert.match(r.summary, /webhook_unreachable/);
});

test('timeout no disparo (AbortError) NÃO falha: a execução existe → segue para o poll', async () => {
  const m = mockN8n([WEBHOOK, SET]);
  // n8n começou a processar (criou a execução) mas o webhook não respondeu no
  // prazo — o fetch aborta. A execução existe e deve ser encontrada.
  const fetchFn = async () => { m.fire('77'); const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
  const r = await smokeRun({ workflowId: 'wf1', waitMs: 50, pollMs: 1 },
    { request: m.request, fetchFn, sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(r.payload.executionId, '77');
  assert.equal(r.payload.hookStatus, 'timeout');
});

test('múltiplas execuções novas na janela → escolhe a mais recente (id maior)', async () => {
  const m = mockN8n([WEBHOOK, SET], { preExecutions: ['10'] });
  const fetchFn = async () => { m.fire('11'); m.fire('12'); return { status: 200 }; };
  const r = await smokeRun({ workflowId: 'wf1' },
    { request: m.request, fetchFn, sleepFn: noSleep, logFile: LOG() });
  assert.equal(r.status, 'ok');
  assert.equal(r.payload.executionId, '12');   // a mais recente (id maior)
});
