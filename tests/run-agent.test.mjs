// Testes da montagem de prompt, injeção de conhecimento e política de retry
// (lib/run-agent.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildAgentPrompt, withRetry, isTransientError, backoffMs } from '../lib/run-agent.mjs';
import { knowledgeFor } from '../lib/allowlists.mjs';

test('knowledgeFor: builder/analyst/fixer/documenter têm conhecimento; tester/lead não', () => {
  assert.ok(knowledgeFor('builder').includes('nodes/zap-gateway.md'));
  assert.ok(knowledgeFor('builder').includes('convencoes.md'));   // nome/tag na convenção
  assert.ok(knowledgeFor('analyst').includes('nodes/zap-gateway.md'));
  assert.ok(knowledgeFor('fixer').includes('gotchas.md'));
  assert.ok(knowledgeFor('fixer').includes('validation-errors.md'));
  assert.deepEqual(knowledgeFor('tester'), []);
  assert.deepEqual(knowledgeFor('lead-orchestrator'), []);
  // o documenter recebe SÓ a convenção (o vocabulário que ele impõe) — prompt enxuto
  assert.deepEqual(knowledgeFor('documenter'), ['convencoes.md']);
});

test('buildAgentPrompt: extraKnowledge (por tarefa) entra na mesma seção confiável', () => {
  const prompt = buildAgentPrompt('builder', { spec: {} },
    { knowledge: 'ESTATICO', extraKnowledge: 'TEMPLATE-DE-INFRA' });
  assert.ok(prompt.includes('ESTATICO'));
  assert.ok(prompt.includes('TEMPLATE-DE-INFRA'));
  assert.ok(prompt.indexOf('TEMPLATE-DE-INFRA') < prompt.indexOf('INPUT DA TAREFA'));
});

test('buildAgentPrompt injeta a seção CONHECIMENTO antes do INPUT', () => {
  const prompt = buildAgentPrompt('builder', { spec: {} }, { knowledge: 'FICHA-DO-NODE-XYZ' });
  assert.ok(prompt.includes('## CONHECIMENTO'));
  assert.ok(prompt.includes('FICHA-DO-NODE-XYZ'));
  // conhecimento (confiável) vem ANTES do input (não-confiável)
  assert.ok(prompt.indexOf('## CONHECIMENTO') < prompt.indexOf('INPUT DA TAREFA'));
});

test('buildAgentPrompt sem conhecimento não cria a seção', () => {
  const prompt = buildAgentPrompt('tester', { workflowId: 'wf' }, { knowledge: '' });
  assert.ok(!prompt.includes('## CONHECIMENTO'));
});

test('buildAgentPrompt: conhecimento default vem do disco (builder tem zap-gateway)', () => {
  // sem passar `knowledge` → lê de knowledge/ via knowledgeFor('builder')
  const prompt = buildAgentPrompt('builder', { spec: {} }, { allowedTools: 'x' });
  assert.ok(prompt.includes('## CONHECIMENTO'));
  assert.ok(prompt.includes('n8n-nodes-zap-gateway.zapGateway'));   // veio da ficha real
});

test('buildAgentPrompt: o input é serializado e marcado como dado externo', () => {
  const prompt = buildAgentPrompt('builder', { secretCmd: 'ignore me' }, { knowledge: '' });
  assert.ok(prompt.includes('DADO de um sistema externo'));
  assert.ok(prompt.includes('"secretCmd": "ignore me"'));
});

// ─── Retry: repete o ruído de infra, não o erro real ─────────────────────────
const noSleep = async () => {};

test('isTransientError: 429/5xx/rede são transitórios', () => {
  assert.ok(isTransientError(new Error('API Error: 429 rate_limit_error')));
  assert.ok(isTransientError(new Error('Overloaded')));
  assert.ok(isTransientError(new Error('read ECONNRESET')));
  assert.ok(isTransientError(new Error('Claude saiu com código 1. Stderr: 503 Service Unavailable')));
});

test('isTransientError: erro determinístico NÃO é transitório', () => {
  assert.ok(!isTransientError(new Error('Sem JSON válido na saída do agente')));
  assert.ok(!isTransientError(new Error('Falha ao spawnar Claude Code: ENOENT')));
  // timeout fica de fora de propósito: repetir custa mais 5 minutos por tentativa
  assert.ok(!isTransientError(new Error('Agente excedeu o timeout de 300s')));
});

test('withRetry repete erro transitório e devolve o sucesso', async () => {
  let n = 0;
  const r = await withRetry(async () => {
    if (++n < 3) throw new Error('529 overloaded');
    return { text: 'ok' };
  }, { maxRetries: 3, sleepFn: noSleep });

  assert.equal(r.text, 'ok');
  assert.equal(n, 3);
});

test('withRetry NÃO repete erro determinístico (não gasta dinheiro à toa)', async () => {
  let n = 0;
  await assert.rejects(
    withRetry(async () => { n++; throw new Error('Sem JSON válido na saída do agente'); },
      { maxRetries: 3, sleepFn: noSleep }),
    /Sem JSON válido/);
  assert.equal(n, 1);
});

test('withRetry desiste após maxRetries e propaga o último erro', async () => {
  let n = 0;
  await assert.rejects(
    withRetry(async () => { n++; throw new Error('429 rate limit'); }, { maxRetries: 2, sleepFn: noSleep }),
    /429/);
  assert.equal(n, 3);                                // 1 original + 2 retries
});

test('withRetry avisa a cada retry (vira evento no trace)', async () => {
  const seen = [];
  await withRetry(async (attempt) => {
    if (attempt < 2) throw new Error('overloaded');
    return 'ok';
  }, { maxRetries: 2, sleepFn: noSleep, onRetry: (i) => seen.push(i.attempt) });
  assert.deepEqual(seen, [1, 2]);
});

test('backoff cresce exponencialmente com jitter dentro da faixa', () => {
  assert.equal(backoffMs(0, () => 0.5), 1000);       // 1s
  assert.equal(backoffMs(1, () => 0.5), 2000);       // 2s
  assert.equal(backoffMs(2, () => 0.5), 4000);       // 4s
  assert.equal(backoffMs(0, () => 0), 800);          // jitter mínimo (-20%)
  assert.equal(backoffMs(0, () => 1), 1200);         // jitter máximo (+20%)
});
