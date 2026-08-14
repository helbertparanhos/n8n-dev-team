// smoke-run.mjs — disparo DETERMINÍSTICO e GUARDADO de um fluxo, para o tester
// ter uma execução real para observar.
//
// O PROBLEMA que isto resolve: o tester é read-only por design (sem
// `run_webhook`) — ele observa execuções, não as provoca. Num fluxo recém-criado
// pelo builder não existe execução nenhuma, então o tester devolve `untested` e
// o build-loop (builder → tester → fixer) nunca chega a verificar coisa alguma.
// O "criar e validar" só fechava se um humano disparasse o fluxo por fora.
//
// A SOLUÇÃO segue o padrão de annotate.mjs / migrate-node.mjs: a capacidade
// perigosa NÃO vira uma tool na mão de um LLM. Quem dispara é o CÓDIGO, uma vez,
// com guards. O tester continua read-only e ganha o `executionId` para analisar.
//
// Esta função NÃO julga passou/falhou — isso é trabalho do tester. Ela só produz
// a execução e devolve o `executionId`.
//
// Guards (nesta ordem):
//  1. ATIVO: o webhook de produção só existe se o fluxo estiver ativo;
//  2. TRIGGER: exatamente UM webhook trigger — 0 ou 2+ é ambíguo → humano;
//  3. EFEITO COLATERAL: se o fluxo tem nó que age no mundo real (WhatsApp,
//     e-mail, Slack, HTTP não-GET, shell...), RECUSA por padrão. Disparar é
//     irreversível: um smoke test não pode mandar mensagem para o cliente do
//     cliente. Só roda com `allowSideEffects: true` — decisão humana explícita.

import { createRequire } from 'node:module';
import { redactSecrets, n8nRequest } from './guards.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';
const WEBHOOK = 'n8n-nodes-base.webhook';

// Nós que AGEM NO MUNDO REAL — disparar um fluxo com qualquer um deles é
// irreversível. Não é uma lista de "nós perigosos": é a lista do que um smoke
// test não pode acionar sem um humano dizer "pode".
export const SIDE_EFFECT_TYPES = new Set([
  'n8n-nodes-zap-gateway.zapGateway',        // WhatsApp (Z-API/UAZAPI)
  'n8n-nodes-base.whatsApp',
  'n8n-nodes-base.emailSend',
  'n8n-nodes-base.gmail',
  'n8n-nodes-base.slack',
  'n8n-nodes-base.telegram',
  'n8n-nodes-base.discord',
  'n8n-nodes-base.twilio',
  'n8n-nodes-base.executeCommand',
  'n8n-nodes-base.ssh',
]);

// Métodos HTTP que MUTAM o outro lado. Um GET num smoke test é aceitável; um
// POST pode criar um lead, cobrar um cartão, disparar um webhook de terceiro.
const MUTATING_HTTP = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// detectSideEffects — o que neste fluxo age no mundo real, e por quê.
export function detectSideEffects(nodes = []) {
  const found = [];
  for (const n of nodes) {
    if (n?.disabled) continue;                                  // nó desligado não roda
    if (SIDE_EFFECT_TYPES.has(n.type)) {
      found.push({ node: n.name, type: n.type, why: 'age fora do n8n (envio/execução externa)' });
      continue;
    }
    if (n.type === 'n8n-nodes-base.httpRequest') {
      const method = String(n.parameters?.method || 'GET').toUpperCase();
      if (MUTATING_HTTP.has(method)) {
        found.push({ node: n.name, type: n.type, why: `HTTP ${method} — muta um sistema externo` });
      }
    }
  }
  return found;
}

// URL pública do webhook de PRODUÇÃO. (O /webhook-test/ só funciona com o editor
// aberto escutando — inútil num runner headless.)
export function webhookUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}/webhook/${String(path).replace(/^\/+/, '')}`;
}

// Base dos webhooks de PRODUÇÃO. Numa instância em modo fila (queue), o editor/API
// e o processador de webhooks vivem em HOSTS DIFERENTES: o n8n publica o segundo em
// WEBHOOK_URL, e o editor pode ter N8N_DISABLE_PRODUCTION_MAIN_PROCESS=true (não
// atende /webhook/ de jeito nenhum). Disparar na URL da API dá 404. Por isso a base
// do webhook é resolvida à parte: N8N_WEBHOOK_URL primeiro, e só então a API.
// (Descoberto testando contra o n8n real da Strat — n8neditor vs n8nwebhook.)
export function webhookBase() {
  return (process.env.N8N_WEBHOOK_URL || process.env.N8N_API_URL || process.env.N8N_URL || '')
    .replace(/\/+$/, '');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── smokeRun ───────────────────────────────────────────────────────────────
// spec: { workflowId, payload?, allowSideEffects?, waitMs?, pollMs? }
// opts: { request?, fetchFn?, sleepFn?, logFile?, logger?, ctx? } — tudo injetável.
//
// status: 'ok' (execução criada — o tester julga) | 'failed' (não deu para
// disparar) | 'human_required' (um guard barrou / a execução não apareceu).
export async function smokeRun(spec = {}, opts = {}) {
  const {
    request = n8nRequest, fetchFn = fetch, sleepFn = sleep,
    logFile, logger, ctx = {},
  } = opts;
  const {
    workflowId, payload = {}, allowSideEffects = false,
    waitMs = Number(process.env.SMOKE_WAIT_MS) || 20000,
    pollMs = 1500,
  } = spec;

  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'orchestrator' } });

  const emit = (status, rootCause, payloadOut = null) => {
    const safe = redactSecrets(rootCause);
    const ev = slog.event({
      kind: 'ops', action: 'smoke.executed',
      severity: status === 'ok' ? 'info' : status === 'failed' ? 'error' : 'warn',
      status, refs: { workflowId, ...(payloadOut?.executionId ? { executionId: payloadOut.executionId } : {}) },
      durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { rootCause: safe, sideEffects: payloadOut?.sideEffects?.length ?? 0 } },
    });
    return { status, refs: { workflowId, ...(payloadOut?.executionId ? { executionId: payloadOut.executionId } : {}) },
      summary: safe, payload: payloadOut,
      humanInstructions: status === 'human_required' ? payloadOut?.humanInstructions ?? null : null,
      eventId: ev.eventId, traceId: ev.traceId };
  };

  if (!workflowId) return emit('failed', 'invalid_input — workflowId é obrigatório');

  let wf;
  try { wf = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`); }
  catch (e) { return emit('failed', e.message); }

  // GUARD 1 — ativo. Webhook de produção não responde em fluxo inativo.
  if (!wf.active) {
    return emit('human_required', `inactive — o workflow ${workflowId} está inativo; o webhook de produção não responde`,
      { humanInstructions: `Ative o workflow ${workflowId} (deploy: true) e rode o smoke de novo.` });
  }

  // GUARD 2 — exatamente um webhook trigger.
  const hooks = (wf.nodes || []).filter((n) => n.type === WEBHOOK && !n.disabled);
  if (hooks.length === 0) {
    return emit('human_required', 'no_webhook — o fluxo não tem trigger de webhook; não há como disparar por HTTP',
      { humanInstructions: 'Dispare o fluxo manualmente (cron/manual) e rode o tester depois: --agent tester --workflow <id>.' });
  }
  if (hooks.length > 1) {
    return emit('human_required', `ambiguous_webhook — o fluxo tem ${hooks.length} webhooks ativos; qual disparar não é decisão do código`,
      { humanInstructions: 'Dispare o webhook desejado manualmente e rode o tester com o executionId.' });
  }
  const hook = hooks[0];
  const path = hook.parameters?.path;
  if (!path) return emit('failed', `invalid_webhook — o nó "${hook.name}" não tem parameters.path`);

  // GUARD 3 — efeito colateral. O CORAÇÃO deste módulo.
  const sideEffects = detectSideEffects(wf.nodes || []);
  if (sideEffects.length && !allowSideEffects) {
    const list = sideEffects.map((s) => `"${s.node}" (${s.type})`).join(', ');
    return emit('human_required',
      `side_effects — disparar este fluxo aciona ${sideEffects.length} nó(s) que agem no mundo real: ${list}. Smoke recusado.`,
      { sideEffects,
        humanInstructions: 'Se este é um ambiente de teste (ou os destinos são seus), confirme explicitamente: ' +
          'npm run team -- --smoke-force --task \'{"intent":"build",...}\' — ou desative os nós de envio e rode o smoke de novo.' });
  }

  const base = webhookBase();
  if (!base) return emit('failed', 'N8N_WEBHOOK_URL/N8N_API_URL é obrigatório para montar a URL do webhook');

  // Execuções que JÁ existiam — o alvo é a primeira que aparecer fora deste conjunto.
  // (Comparar por id é robusto contra relógio dessincronizado entre nós e API.)
  let preIds = new Set();
  try {
    const pre = await request('GET', `/executions?workflowId=${encodeURIComponent(workflowId)}&limit=20`);
    preIds = new Set((pre?.data || []).map((e) => String(e.id)));
  } catch { /* sem baseline: o poll ainda funciona, só é menos preciso */ }

  // ─── dispara ───
  const method = String(hook.parameters?.httpMethod || 'GET').toUpperCase();
  const url = webhookUrl(base, path);
  let hookStatus = null;
  // O fetch global NÃO tem timeout (diferente do n8nRequest). Se o webhook usa
  // responseMode:responseNode e o fluxo trava num nó lento, o disparo penduraria
  // a tarefa inteira — o smoke é chamado direto pelo orquestrador, sem timeout de
  // agente por cima. Abortamos no orçamento que já estamos dispostos a esperar
  // pela execução (waitMs): se estourar, a execução provavelmente já foi criada,
  // então seguimos para o poll em vez de falhar.
  const ctrl = new AbortController();
  const hookTimer = setTimeout(() => ctrl.abort(), waitMs);
  try {
    const res = await fetchFn(url, {
      method, signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(payload),
    });
    hookStatus = res.status;
    // 404 = o webhook não está registrado. Fluxo inativo, path errado, ou — a
    // causa mais traiçoeira — o nó webhook foi criado SEM `webhookId`: o fluxo
    // fica active:true mas o n8n nunca registra o webhook de produção (ver
    // knowledge/gotchas.md). Sem execução para observar — falha de disparo.
    if (res.status === 404) {
      return emit('failed', `webhook_404 — ${method} ${url} não está registrado. `
        + 'Confira: fluxo ativo, path correto, e se o nó webhook tem `webhookId` (sem ele o webhook de produção não registra).');
    }
    // Qualquer outro não-2xx NÃO é falha de disparo: o fluxo rodou e quebrou no
    // meio (ou respondeu erro de propósito). A execução existe — e julgá-la é
    // trabalho do tester. Segue para o poll.
  } catch (e) {
    // Timeout do disparo (AbortError): o webhook começou a processar mas não
    // respondeu no prazo — a execução provavelmente existe, seguimos para o poll.
    // Erro de rede real (ECONNREFUSED/DNS) → falha de disparo.
    if (e.name === 'AbortError') hookStatus = 'timeout';
    else return emit('failed', `webhook_unreachable — ${method} ${url}: ${e.message}`);
  } finally {
    clearTimeout(hookTimer);
  }

  // ─── espera a execução aparecer ───
  const deadline = Date.now() + waitMs;
  let execId = null;
  while (Date.now() < deadline) {
    await sleepFn(pollMs);
    let list;
    try { list = await request('GET', `/executions?workflowId=${encodeURIComponent(workflowId)}&limit=20`); }
    catch { continue; }                                    // erro transitório: tenta de novo até o deadline
    const fresh = (list?.data || []).map((e) => String(e.id)).filter((id) => !preIds.has(id));
    if (fresh.length) {
      // ATRIBUIÇÃO: num webhook de PRODUÇÃO ativo, tráfego real pode cair na
      // mesma janela de poll e gerar execuções novas que não são a nossa. Não dá
      // para distinguir com certeza pela lista (não temos o id da execução na
      // resposta do webhook), então pegamos a mais recente E sinalizamos a
      // ambiguidade no trace — em vez de fingir precisão que não temos.
      if (fresh.length > 1) {
        slog.event({
          kind: 'ops', action: 'smoke.ambiguous', severity: 'warn', status: 'warn',
          refs: { workflowId }, causationId: ctx.causationId,
          data: { [SOURCE]: { freshCount: fresh.length,
            note: 'múltiplas execuções novas na janela do smoke — possível tráfego concorrente; a mais recente foi escolhida' } },
        });
      }
      // A API devolve a mais recente primeiro; o maior id é a última execução.
      execId = fresh.sort((a, b) => Number(b) - Number(a))[0];
      break;
    }
  }

  if (!execId) {
    return emit('human_required',
      `no_execution — o webhook respondeu ${hookStatus}, mas nenhuma execução nova apareceu em ${waitMs / 1000}s`,
      { hookStatus, url,
        humanInstructions: 'O fluxo pode salvar execuções desligado (settings.saveExecutionProgress) ou ' +
          'estar em fila. Confira no editor do n8n.' });
  }

  return emit('ok', `Fluxo disparado (${method} ${path}, HTTP ${hookStatus}) → execução ${execId}`,
    { executionId: execId, hookStatus, method, path, sideEffects, forced: !!(sideEffects.length && allowSideEffects) });
}
