// organize.mjs — organização DETERMINÍSTICA e GUARDADA da instância: inventário
// de conformidade (nome/tag/status), aplicação de plano de renome+tags e a
// promoção 🟡→🟢.
//
// Mesmo princípio do annotate/migrate: o agente (documenter) DECIDE o plano; a
// ESCRITA é aqui, restrita a NOME e TAGS — jamais nós/conexões. Renomear é
// mudança estrutural (quebra referências humanas), então o plano só é aplicado
// por comando humano explícito (--organize-apply / task.apply), nunca em auto.
//
// Guards:
//  - newName precisa parsear no padrão (naming.parseName.conforms);
//  - snapshot antes de CADA rename (sem undo, não muta);
//  - PUT envia nodes/connections intocados; integridade verificada depois
//    (mesma contagem/ids de nós, active preservado, nome efetivado);
//  - tags passam pelo vocabulário: garante que existem (cria as que faltam) e
//    aplica por id — nunca deleta tag global.

import { createRequire } from 'node:module';
import { sanitizeSettings, n8nRequest } from './guards.mjs';
import { parseName, withStatus, expectedTags, checkConsistency, STATUS } from './naming.mjs';
import { takeSnapshot } from './snapshot.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';

function makeEmitter({ logger, logFile, ctx = {}, action }) {
  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'orchestrator' } });
  return (status, summary, { refs, payload = null, humanInstructions = null, data } = {}) => {
    const ev = slog.event({
      kind: 'ops', action,
      severity: status === 'ok' ? 'info' : status === 'failed' ? 'error' : 'warn',
      status, refs, durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { summary, ...data } },
    });
    return { status, refs: refs || {}, summary, payload, humanInstructions,
      eventId: ev.eventId, traceId: ev.traceId };
  };
}

async function listAll(request, path) {
  const out = [];
  let cursor;
  do {
    const q = `${path}${path.includes('?') ? '&' : '?'}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await request('GET', q);
    out.push(...(page?.data ?? []));
    cursor = page?.nextCursor || null;
  } while (cursor);
  return out;
}

// ─── Inventário ──────────────────────────────────────────────────────────────
// Lê todos os workflows e classifica cada um contra a convenção. Read-only.
export async function inventoryWorkflows({ request = n8nRequest } = {}) {
  const wfs = await listAll(request, '/workflows');
  const items = wfs.map((wf) => {
    const tags = (wf.tags ?? []).map((t) => t.name);
    const { parsed, issues } = checkConsistency({ name: wf.name, active: wf.active, tags });
    return { workflowId: wf.id, name: wf.name, active: wf.active, tags, parsed, issues };
  });
  return {
    total: items.length,
    conforming: items.filter((i) => !i.issues.length).length,
    items,
    nonConforming: items.filter((i) => i.issues.length),
  };
}

// Garante que as tags (por nome) existem; devolve o mapa nome → id.
export async function ensureTags(names, { request = n8nRequest } = {}) {
  const existing = await listAll(request, '/tags');
  const byName = new Map(existing.map((t) => [t.name, t.id]));
  for (const name of names) {
    if (!byName.has(name)) {
      const created = await request('POST', '/tags', { name });
      byName.set(name, created.id);
    }
  }
  return byName;
}

// ─── Aplicação do plano (humano) ─────────────────────────────────────────────
// plan: [{ workflowId, newName?, tags? }] — cada entrada renomeia e/ou retagueia.
export async function applyOrganizePlan(plan = [], {
  request = n8nRequest, snapshot = takeSnapshot, logFile, logger, ctx = {},
} = {}) {
  const emit = makeEmitter({ logger, logFile, ctx, action: 'organize.applied' });
  if (!Array.isArray(plan) || !plan.length) return emit('failed', 'invalid_input — plano vazio');

  const applied = [], failed = [];
  for (const entry of plan) {
    const { workflowId, newName, tags } = entry || {};
    try {
      if (!workflowId) throw new Error('entrada sem workflowId');
      if (!newName && !tags) throw new Error('entrada sem newName nem tags');

      if (newName) {
        if (!parseName(newName).conforms) {
          throw new Error(`newName fora do padrão da convenção: "${newName}"`);
        }
        // Sem undo, não muta — igual a toda escrita do time.
        const snap = await snapshot(workflowId, { logFile, logger, reason: 'organize:rename', ctx });
        if (snap.status !== 'ok') throw new Error(`snapshot falhou (${snap.summary}) — rename abortado`);

        const wf = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`);
        const preIds = wf.nodes.map((n) => n.id);
        const wasActive = wf.active;
        await request('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
          name: newName, nodes: wf.nodes, connections: wf.connections,
          settings: sanitizeSettings(wf.settings),
        });
        const after = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`);
        if (after.nodes.length !== preIds.length || preIds.some((id) => !after.nodes.some((n) => n.id === id))) {
          throw new Error('integrity — nós mudaram num PUT que era só de nome');
        }
        if (after.active !== wasActive) throw new Error(`integrity — active mudou de ${wasActive} para ${after.active}`);
        if (after.name !== newName) throw new Error('integrity — o nome não foi efetivado');
      }

      if (tags?.length) {
        const byName = await ensureTags(tags, { request });
        await request('PUT', `/workflows/${encodeURIComponent(workflowId)}/tags`,
          tags.map((t) => ({ id: byName.get(t) })));
      }
      applied.push({ workflowId, newName: newName || null, tags: tags || null });
    } catch (e) {
      failed.push({ workflowId: workflowId || null, error: e.message });
    }
  }

  const status = failed.length ? (applied.length ? 'human_required' : 'failed') : 'ok';
  return emit(status,
    `Organize: ${applied.length} aplicado(s), ${failed.length} falha(s).`,
    { payload: { applied, failed },
      humanInstructions: failed.length ? 'Revise as falhas; nada além do listado foi alterado.' : null,
      data: { applied: applied.length, failed: failed.length } });
}

// ─── Promoção 🟡 → 🟢 (humano) ───────────────────────────────────────────────
// Renomeia (troca só o emoji), troca a tag teste→prod e ATIVA. Sempre acionada
// por humano (--promote): promover para produção nunca é decisão de agente.
export async function promoteWorkflow(workflowId, {
  request = n8nRequest, snapshot = takeSnapshot, logFile, logger, ctx = {},
} = {}) {
  const emit = makeEmitter({ logger, logFile, ctx, action: 'workflow.promoted' });
  const refs = { workflowId };
  if (!workflowId) return emit('failed', 'invalid_input — workflowId é obrigatório');

  let wf;
  try { wf = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`); }
  catch (e) { return emit('failed', e.message, { refs }); }

  const parsed = parseName(wf.name);
  if (!parsed.conforms) {
    return emit('failed',
      `nome fora do padrão ("${wf.name}") — rode o organize antes de promover`, { refs });
  }
  if (parsed.status !== 'teste') {
    return emit('failed',
      `só se promove fluxo em 🟡 teste; este está "${STATUS[parsed.status].emoji} ${STATUS[parsed.status].label}"`, { refs });
  }

  const snap = await snapshot(workflowId, { logFile, logger, reason: 'promote', ctx });
  if (snap.status !== 'ok') {
    return emit('human_required', `snapshot falhou (${snap.summary}) — promoção abortada, nada mudou`, { refs });
  }

  try {
    const newName = withStatus(wf.name, 'prod');
    await request('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
      name: newName, nodes: wf.nodes, connections: wf.connections,
      settings: sanitizeSettings(wf.settings),
    });
    // Tags: preserva as atuais, tira `teste`, garante `prod` + área + cliente.
    const current = (wf.tags ?? []).map((t) => t.name).filter((t) => t !== 'teste');
    const wanted = [...new Set([...current, ...expectedTags(newName)])];
    const byName = await ensureTags(wanted, { request });
    await request('PUT', `/workflows/${encodeURIComponent(workflowId)}/tags`,
      wanted.map((t) => ({ id: byName.get(t) })));

    await request('POST', `/workflows/${encodeURIComponent(workflowId)}/activate`);
    const after = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`);
    if (!after.active) {
      return emit('human_required',
        `renomeado para "${newName}" mas a ativação não pegou — ative no editor e confira o trigger`, { refs });
    }
    return emit('ok', `Promovido para produção: "${newName}" (ativo, tags: ${wanted.join(', ')})`,
      { refs, payload: { newName, tags: wanted, snapshotId: snap.snapshotId ?? snap.payload?.snapshotId } });
  } catch (e) {
    return emit('human_required',
      `promoção falhou no meio (${e.message}) — use --rollback ${workflowId} para voltar ao snapshot`, { refs });
  }
}
