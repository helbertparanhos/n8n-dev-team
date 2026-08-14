// annotate.mjs — escrita DETERMINÍSTICA e GUARDADA de sticky notes no canvas.
//
// Princípio (igual ao claude-fixer.applyProposedPatch): o agente "documenter"
// decide O QUE a nota diz; a ESCRITA é determinística aqui, restrita a nós
// `stickyNote` — NUNCA toca nós de lógica. Por isso o documenter continua SEM
// `update_workflow` na allowlist: a capacidade de anotar vive no orquestrador,
// com guards, não numa tool crua que o LLM poderia usar para mexer na lógica.
//
// Guards:
//  - ao EDITAR (nodeId): o alvo precisa ser type === stickyNote, senão recusa;
//  - settings sanitizado para o schema da API pública (dropa availableInMCP etc.);
//  - após o PUT: nenhum nó pré-existente pode sumir e a contagem precisa bater
//    (só +1 ao adicionar, igual ao editar) — senão devolve human_required.

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { sanitizeSettings, SECRET_RE, redactSecrets, n8nRequest } from './guards.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';
const STICKY = 'n8n-nodes-base.stickyNote';

// applyStickyNote — adiciona (ou edita, via nodeId) UMA sticky note.
// spec: { workflowId, content, title?, nodeId?, position?, color?, height?, width? }
// opts: { request?, logFile?, logger?, ctx? } — request injetável p/ testes.
export async function applyStickyNote(spec = {}, { request = n8nRequest, logFile, logger, ctx = {} } = {}) {
  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'documenter' } });

  const {
    workflowId, content, title = 'Nota — n8n-dev-team', nodeId,
    position = [-1200, -400], color = 3, height = 360, width = 460,
  } = spec;

  const emit = (status, rootCause, payload = null) => {
    const safe = redactSecrets(rootCause); // nunca logar/retornar segredo cru
    const ev = slog.event({
      kind: 'ops', action: 'annotation.applied',
      severity: status === 'ok' ? 'info' : status === 'failed' ? 'error' : 'warn',
      status, refs: { workflowId }, durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { mode: nodeId ? 'edit' : 'add', title, rootCause: safe } },
    });
    return { status, refs: { workflowId }, summary: safe, payload,
      humanInstructions: status === 'human_required' ? 'Verifique o workflow / restaure se necessário.' : null,
      eventId: ev.eventId, traceId: ev.traceId };
  };

  if (!workflowId || !content) return emit('failed', 'invalid_input — workflowId e content são obrigatórios');
  // Contrapartida técnica da regra do playbook ("nunca coloque segredos na nota"):
  // recusa gravar conteúdo/título que contenha um segredo de alta confiança.
  if (SECRET_RE.test(content) || (title && SECRET_RE.test(title))) {
    return emit('failed', 'secret_in_content — a nota parece conter um segredo (JWT/API key); gravação recusada');
  }

  let wf;
  try { wf = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`); }
  catch (e) { return emit('failed', e.message); }

  const before = wf.nodes.length;
  const wasActive = wf.active;          // o PUT não envia `active`; o guard confirma que não mudou
  const preIds = new Set(wf.nodes.map((n) => n.id));
  const stickyParams = { content, height, width, color };

  if (nodeId) {
    const target = wf.nodes.find((n) => n.id === nodeId);
    if (!target) return emit('human_required', `not_found — nó "${nodeId}" não existe no workflow`);
    // GUARD CENTRAL: só edita stickyNote — jamais um nó de lógica.
    if (target.type !== STICKY) {
      return emit('failed', `forbidden — nó "${nodeId}" é "${target.type}", não stickyNote; edição negada`);
    }
    target.parameters = { ...target.parameters, ...stickyParams };
  } else {
    wf.nodes.push({ parameters: stickyParams, type: STICKY, typeVersion: 1, position, id: randomUUID(), name: title });
  }

  try {
    await request('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
      name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: sanitizeSettings(wf.settings),
    });
    const after = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`);
    // GUARD de integridade: nenhum nó pré-existente pode ter sumido.
    for (const id of preIds) {
      if (!after.nodes.some((n) => n.id === id)) return emit('human_required', `integrity — nó "${id}" sumiu após o PUT`);
    }
    const expected = nodeId ? before : before + 1;
    if (after.nodes.length !== expected) {
      return emit('human_required', `integrity — esperado ${expected} nós, obtido ${after.nodes.length}`);
    }
    // Guard de ativação: o PUT da API pública preserva `active` (confirmado em
    // produção), mas não confiamos implicitamente — se mudou, escala em vez de
    // deixar um fluxo de cliente desligado silenciosamente.
    if (after.active !== wasActive) {
      return emit('human_required', `integrity — estado active mudou de ${wasActive} para ${after.active}; reative o workflow ${workflowId}`);
    }
    return emit('ok', `Sticky note ${nodeId ? 'editada' : 'adicionada'} em ${workflowId}`, { nodes: after.nodes.length });
  } catch (e) {
    return emit('failed', e.message);
  }
}
