// memory.mjs — adaptador FINO de memória do time, plugável no MCP futuro.
//
// NÃO é o MCP de memória definitivo (isso depende de decisões futuras — ver
// HERMES-LOG-SPEC.md §4.3 do claude-fixer). É uma camada de consulta/
// semântica sobre o MESMO store do strat-log (strat-events.jsonl), expondo a
// MESMA superfície de funções que o futuro `strat-memory` MCP vai expor como
// tools. Quando esse MCP nascer, troca-se cada chamada local por
// `mcp__strat-memory__<tool>` — sem mudar o formato do registro.
//
//   função local        →  tool do MCP futuro (§4.3)
//   ─────────────────────────────────────────────────
//   logEvent            →  log_event
//   queryEvents         →  query_events
//   getTrace            →  get_trace
//   searchIncidents     →  search_incidents
//   getStats            →  get_stats
//   saveClient          →  save_client  (açúcar sobre log_event)
//   getClient           →  query_events({action:'client.recorded', refs:{clientId}})
//
// Princípio (HERMES-LOG-SPEC §4.3): a memória NÃO cria storage próprio — o
// registro de cliente é um evento strat-log v1 (`action:'client.recorded'`) no
// mesmo arquivo de eventos. Assim o futuro MCP encontra tudo pela query padrão.

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

export const SOURCE = 'n8n-dev-team';
export const CLIENT_ACTION = 'client.recorded';

// Chaves que NUNCA devem ir para um registro de cliente (a lib strat-log já
// redige por blocklist em `data`, mas não dependemos só disso — §4.4.5).
const SECRET_KEYS = /(token|api[-_]?key|secret|password|authorization|cookie|credential|^key$)/i;
function stripSecrets(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEYS.test(k)) continue; // dropa a chave inteira
    out[k] = (v && typeof v === 'object') ? stripSecrets(v) : v;
  }
  return out;
}

export function createMemory({ source = SOURCE, logFile, logger } = {}) {
  const log = logger || stratLog.createLogger({ source, logFile });

  // log_event — emissão crua de um envelope strat-log v1.
  function logEvent(fields = {}) {
    return log.event(fields);
  }

  // query_events — readEvents (source/kind/category/traceId/action/sinceMs/limit)
  // + pós-filtro por refs/status (que o readEvents da lib ainda não cobre).
  // IMPORTANTE: o `limit` do readEvents trunca ANTES do nosso pós-filtro, então
  // lemos amplo (cap interno) e só aplicamos o limite do chamador DEPOIS de
  // filtrar por refs/status — senão um match fora da janela some silenciosamente.
  const WIDE = 100000;
  function queryEvents(filter = {}) {
    const { refs, status, limit = 100, ...base } = filter;
    let events = stratLog.readEvents({ logFile, ...base, limit: WIDE });
    if (status) events = events.filter((e) => e.status === status);
    if (refs && typeof refs === 'object') {
      events = events.filter((e) =>
        Object.entries(refs).every(([k, v]) => e.refs && String(e.refs[k]) === String(v)));
    }
    return events.slice(-limit);
  }

  // get_trace — reconstrói o fluxo (inclui o salto de causationId).
  function getTrace(traceId) {
    return stratLog.getTrace(traceId, { logFile });
  }

  // search_incidents — runbook: incidentes filtrados por categoria/workflow +
  // busca textual em error.message e em data.
  function searchIncidents({ text, category, workflowId, limit = 500 } = {}) {
    // Mesmo cuidado do queryEvents: lê amplo e aplica o cap só após filtrar por
    // workflowId/text, senão incidentes mais antigos do workflow somem do runbook.
    let events = stratLog.readEvents({ logFile, kind: 'incident', category, limit: WIDE });
    if (workflowId) events = events.filter((e) => e.refs && String(e.refs.workflowId) === String(workflowId));
    if (text) {
      const needle = String(text).toLowerCase();
      events = events.filter((e) =>
        JSON.stringify(e.error || '').toLowerCase().includes(needle) ||
        JSON.stringify(e.data || '').toLowerCase().includes(needle));
    }
    return events.slice(-limit);
  }

  // get_stats — contagens + soma de custo, agrupadas por category|source|status.
  function getStats({ since, groupBy = 'category' } = {}) {
    const events = stratLog.readEvents({ logFile, sinceMs: since, limit: 5000 });
    const out = {};
    for (const e of events) {
      const key = e[groupBy] ?? 'unknown';
      out[key] = out[key] || { count: 0, costUsd: 0 };
      out[key].count += 1;
      out[key].costUsd += e.cost?.usd || 0;
    }
    return out;
  }

  // save_client — grava o registro do cliente (prompt + serviços) como evento
  // strat-log v1. ctx propaga o trace { traceId, parentEventId, causationId }.
  function saveClient(record = {}, ctx = {}) {
    if (!record.clientId) throw new Error('saveClient: clientId é obrigatório');
    const clean = stripSecrets({
      clientId: record.clientId,
      clientName: record.clientName ?? null,
      prompt: record.prompt ?? null,
      services: Array.isArray(record.services) ? record.services : [],
      workflows: Array.isArray(record.workflows) ? record.workflows : [],
      notes: record.notes ?? null,
    });
    return log.event({
      kind: 'ops',
      action: CLIENT_ACTION,
      severity: 'info',
      actor: { type: 'agent', id: 'documenter' },
      traceId: ctx.traceId,
      parentEventId: ctx.parentEventId,
      causationId: ctx.causationId,
      refs: {
        clientId: clean.clientId,
        ...(clean.workflows[0] ? { workflowId: clean.workflows[0] } : {}),
      },
      data: { [source]: clean },
    });
  }

  // Recall: o registro de cliente mais recente (merge dos campos do data.<source>).
  function getClient(clientId) {
    if (!clientId) return null;
    const events = queryEvents({ action: CLIENT_ACTION, refs: { clientId } });
    if (!events.length) return null;
    const latest = events[events.length - 1]; // readEvents já vem em ordem cronológica
    return {
      ...(latest.data?.[source] || {}),
      _eventId: latest.eventId,
      _traceId: latest.traceId,
      _ts: latest.ts,
    };
  }

  return { logEvent, queryEvents, getTrace, searchIncidents, getStats, saveClient, getClient, source };
}
