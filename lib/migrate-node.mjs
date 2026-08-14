// migrate-node.mjs — SUBSTITUIÇÃO determinística e guardada de um nó.
//
// O claude-fixer.applyProposedPatch é restrito a `parameters.*` e NÃO troca o
// `type` de um nó. Substituir um nó (mudar type) é mudança ESTRUTURAL — vive
// aqui, fora do LLM, com guards apertados. Espelha lib/annotate.mjs.
//
// O agente (analyst) PROPÕE o nó de substituição completo (o reasoning do
// mapeamento, ex.: HTTP Request → zapGateway); este apply só TROCA, de forma
// determinística, validando antes e depois. SEMPRE acionado por aprovação
// humana (o orquestrador nunca chama isto em modo auto — ver orchestrate.mjs).
//
// Guards:
//  - DESTINO allowlistado: newNode.type ∈ MIGRATABLE_TARGETS (não deixa o LLM
//    injetar um Code/qualquer nó);
//  - ORIGEM allowlistada: o nó alvo precisa ser de um tipo migrável (httpRequest);
//  - SEGREDO: recusa se o newNode serializado contém um segredo cru;
//  - PRESERVA identidade/topologia: herda id/name/position do alvo (conexões do
//    n8n são por NAME → preservar name mantém os links);
//  - VALIDA estrutura antes do PUT (nomes únicos, conexões sem órfãos);
//  - settings sanitizado; integridade pós-PUT (nenhum nó sumiu, contagem igual,
//    alvo agora é o novo type); guard de `active`.

import { createRequire } from 'node:module';
import { sanitizeSettings, hasSecret, redactSecrets, n8nRequest } from './guards.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';

// Allowlist de migração: SÓ estas transições são permitidas. Começa travado no
// zapGateway; generalizar é uma decisão explícita (novo type aqui).
export const MIGRATABLE_TARGETS = new Set(['n8n-nodes-zap-gateway.zapGateway']);
export const MIGRATABLE_SOURCES = new Set(['n8n-nodes-base.httpRequest']);

// Validação estrutural offline: nomes únicos e toda conexão referencia um nó
// existente. Retorna null se ok, ou uma mensagem de erro.
function validateStructure(wf) {
  const names = wf.nodes.map((n) => n.name);
  if (new Set(names).size !== names.length) return 'nomes de nó duplicados';
  const known = new Set(names);
  for (const [from, conns] of Object.entries(wf.connections || {})) {
    if (!known.has(from)) return `conexão a partir de nó inexistente "${from}"`;
    for (const outs of Object.values(conns || {})) {
      for (const branch of outs || []) {
        for (const c of branch || []) {
          if (c && c.node && !known.has(c.node)) return `conexão para nó inexistente "${c.node}"`;
        }
      }
    }
  }
  return null;
}

// applyNodeMigration — troca UM nó por outro (type allowlistado).
// spec: { workflowId, targetNodeId?, targetNodeName?, newNode:{type,typeVersion?,parameters,credentials?}, reason? }
export async function applyNodeMigration(spec = {}, { request = n8nRequest, logFile, logger, ctx = {} } = {}) {
  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'analyst' } });

  const { workflowId, targetNodeId, targetNodeName, newNode } = spec;

  const emit = (status, rootCause, payload = null) => {
    const safe = redactSecrets(rootCause);
    const ev = slog.event({
      kind: 'ops', action: 'migration.applied',
      severity: status === 'ok' ? 'info' : status === 'failed' ? 'error' : 'warn',
      status, refs: { workflowId }, durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { target: targetNodeId || targetNodeName, newType: newNode?.type, rootCause: safe } },
    });
    return { status, refs: { workflowId }, summary: safe, payload,
      humanInstructions: status === 'human_required'
        ? `Verifique o workflow ${workflowId}. Garanta que o node ${newNode?.type} está instalado na instância.` : null,
      eventId: ev.eventId, traceId: ev.traceId };
  };

  // 1. Validação de input.
  if (!workflowId || (!targetNodeId && !targetNodeName) || !newNode?.type || !newNode?.parameters) {
    return emit('failed', 'invalid_input — workflowId, targetNodeId|targetNodeName, newNode.type e newNode.parameters são obrigatórios');
  }
  // 2. Guard de DESTINO (allowlist de migração).
  if (!MIGRATABLE_TARGETS.has(newNode.type)) {
    return emit('failed', `forbidden — destino "${newNode.type}" não está na allowlist de migração (${[...MIGRATABLE_TARGETS].join(', ')})`);
  }
  // 3. Guard de SEGREDO no nó proposto (credencial deve vir por id, não valor).
  if (hasSecret(JSON.stringify(newNode))) {
    return emit('failed', 'secret_in_node — o nó proposto parece conter um segredo (JWT/API key); migração recusada');
  }
  // 3b. Credencial SÓ por referência (id/name) — nunca valores inline (que o
  // SECRET_RE poderia não pegar). Força a forma correta do n8n.
  if (newNode.credentials) {
    for (const cred of Object.values(newNode.credentials)) {
      if (Object.keys(cred || {}).some((k) => k !== 'id' && k !== 'name')) {
        return emit('failed', 'credential_inline — credencial deve referenciar um id (forma {id,name}), não carregar valores');
      }
    }
  }

  let wf;
  try { wf = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`); }
  catch (e) { return emit('failed', e.message); }

  const before = wf.nodes.length;
  const wasActive = wf.active;
  const preIds = new Set(wf.nodes.map((n) => n.id));

  // 4. Acha o alvo (por id, preferido; senão por name).
  const idx = wf.nodes.findIndex((n) => (targetNodeId ? n.id === targetNodeId : n.name === targetNodeName));
  if (idx === -1) return emit('human_required', `not_found — nó alvo "${targetNodeId || targetNodeName}" não existe`);
  const target = wf.nodes[idx];

  // 5. Guard de ORIGEM (só substitui o que está na allowlist).
  if (!MIGRATABLE_SOURCES.has(target.type)) {
    return emit('failed', `forbidden — nó alvo é "${target.type}", não migrável (esperado um de ${[...MIGRATABLE_SOURCES].join(', ')})`);
  }

  // 6. Troca preservando IDENTIDADE e TOPOLOGIA (id/name/position).
  wf.nodes[idx] = {
    ...target,
    type: newNode.type,
    typeVersion: newNode.typeVersion ?? 1,
    parameters: newNode.parameters,
    ...(newNode.credentials ? { credentials: newNode.credentials } : { credentials: undefined }),
  };
  if (wf.nodes[idx].credentials === undefined) delete wf.nodes[idx].credentials;

  // 7. Validação estrutural offline ANTES do PUT.
  const structErr = validateStructure(wf);
  if (structErr) return emit('human_required', `validation_failed — ${structErr}; nada foi gravado`);

  // 8. PUT sanitizado + verificação.
  try {
    await request('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
      name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: sanitizeSettings(wf.settings),
    });
    const after = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`);
    for (const id of preIds) {
      if (!after.nodes.some((n) => n.id === id)) return emit('human_required', `integrity — nó "${id}" sumiu após o PUT`);
    }
    if (after.nodes.length !== before) {
      return emit('human_required', `integrity — contagem de nós mudou (${before} → ${after.nodes.length})`);
    }
    const migrated = after.nodes.find((n) => (targetNodeId ? n.id === targetNodeId : n.name === targetNodeName));
    if (!migrated || migrated.type !== newNode.type) {
      return emit('human_required', `integrity — o nó alvo não ficou com o type ${newNode.type}`);
    }
    if (after.active !== wasActive) {
      return emit('human_required', `integrity — estado active mudou de ${wasActive} para ${after.active}; reative o workflow ${workflowId}`);
    }
    return emit('ok', `Nó "${target.name}" migrado para ${newNode.type}`, { nodeName: target.name, newType: newNode.type });
  } catch (e) {
    return emit('failed', e.message);
  }
}
