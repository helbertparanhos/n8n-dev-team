// snapshot.mjs — rede de segurança das mutações: salva o workflow ANTES de
// qualquer escrita e sabe restaurá-lo depois.
//
// O fixer (via claude-fixer) e o migrate-node mudam nós/conexões de um fluxo que
// pode estar em produção. Os guards de integridade impedem uma escrita CORROMPIDA,
// mas não impedem uma escrita VÁLIDA E ERRADA (o patch aplica, o fluxo piora).
// O snapshot é o undo: o orquestrador tira um antes de mutar; o humano restaura
// com `npm run team -- --rollback <workflowId>`.
//
// Determinístico e guardado, igual a annotate.mjs / migrate-node.mjs — o LLM
// nunca chama isto; quem chama é o código.
//
// Guards do restore:
//  - o snapshot precisa ter nodes/connections (arquivo íntegro), senão recusa;
//  - settings sanitizado para o schema da API pública;
//  - pós-PUT: todo nó do snapshot precisa existir e a contagem precisa bater;
//  - se `active` divergir do snapshot, escala (human_required) em vez de deixar
//    um fluxo de cliente desligado em silêncio.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { sanitizeSettings, n8nRequest, redactSecrets } from './guards.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';
const PROJECT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

// Fora do git (.gitignore) — snapshots são estado local de operação, não código.
export const SNAPSHOT_DIR = process.env.N8N_TEAM_SNAPSHOT_DIR || join(PROJECT_DIR, '.snapshots');

const dirFor = (dir, workflowId) => join(dir, String(workflowId).replace(/[^\w.-]/g, '_'));

// ─── takeSnapshot — GET do workflow + grava em disco ─────────────────────────
// Retorna { status:'ok'|'failed', snapshotId, file, ... }. NUNCA lança: uma
// falha ao snapshotar é reportada, e quem chama decide (o orquestrador ABORTA a
// mutação — sem undo, não muta).
export async function takeSnapshot(workflowId, opts = {}) {
  const { request = n8nRequest, dir = SNAPSHOT_DIR, logFile, logger, ctx = {}, reason = null } = opts;
  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'orchestrator' } });

  const emit = (status, rootCause, payload = null) => {
    const safe = redactSecrets(rootCause);
    const ev = slog.event({
      kind: 'ops', action: 'snapshot.taken',
      severity: status === 'ok' ? 'info' : 'error',
      status, refs: { workflowId }, durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { reason, snapshotId: payload?.snapshotId, rootCause: safe } },
    });
    return { status, refs: { workflowId }, summary: safe, ...payload,
      eventId: ev.eventId, traceId: ev.traceId };
  };

  if (!workflowId) return emit('failed', 'invalid_input — workflowId é obrigatório');

  let wf;
  try { wf = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`); }
  catch (e) { return emit('failed', e.message); }

  if (!Array.isArray(wf?.nodes)) return emit('failed', 'invalid_workflow — resposta do n8n sem `nodes`');

  const snapshotId = `${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}_${randomUUID().slice(0, 8)}`;
  const target = dirFor(dir, workflowId);
  const file = join(target, `${snapshotId}.json`);
  const body = {
    snapshotId, workflowId, takenAt: new Date(startedAt).toISOString(), reason,
    traceId: ctx.traceId ?? null,
    workflow: {
      name: wf.name, nodes: wf.nodes, connections: wf.connections ?? {},
      settings: wf.settings ?? {}, active: wf.active ?? false,
    },
  };

  try {
    mkdirSync(target, { recursive: true });
    writeFileSync(file, JSON.stringify(body, null, 2), 'utf8');
  } catch (e) {
    return emit('failed', `snapshot_write_failed — ${e.message}`);
  }
  return emit('ok', `Snapshot de ${workflowId} (${wf.nodes.length} nós) salvo`,
    { snapshotId, file, nodes: wf.nodes.length, active: body.workflow.active });
}

// ─── listSnapshots — mais recente primeiro ──────────────────────────────────
export function listSnapshots(workflowId, { dir = SNAPSHOT_DIR } = {}) {
  const target = dirFor(dir, workflowId);
  if (!existsSync(target)) return [];
  return readdirSync(target)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()                       // snapshotId começa com o ISO → ordena por tempo
    .map((f) => {
      try {
        const s = JSON.parse(readFileSync(join(target, f), 'utf8'));
        return { snapshotId: s.snapshotId, takenAt: s.takenAt, reason: s.reason,
          nodes: s.workflow?.nodes?.length ?? 0, active: s.workflow?.active ?? false,
          traceId: s.traceId ?? null, file: join(target, f) };
      } catch { return null; }
    })
    .filter(Boolean);
}

// ─── restoreSnapshot — PUT do estado salvo, com guards ──────────────────────
// spec: { workflowId, snapshotId? } — sem snapshotId, restaura o MAIS RECENTE.
export async function restoreSnapshot(spec = {}, opts = {}) {
  const { request = n8nRequest, dir = SNAPSHOT_DIR, logFile, logger, ctx = {} } = opts;
  const { workflowId, snapshotId } = spec;
  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'orchestrator' } });

  const emit = (status, rootCause, payload = null) => {
    const safe = redactSecrets(rootCause);
    const ev = slog.event({
      kind: 'ops', action: 'snapshot.restored',
      severity: status === 'ok' ? 'info' : status === 'failed' ? 'error' : 'warn',
      status, refs: { workflowId }, durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { snapshotId: payload?.snapshotId ?? snapshotId ?? null, rootCause: safe } },
    });
    return { status, refs: { workflowId }, summary: safe, payload,
      humanInstructions: status === 'human_required'
        ? `Verifique o workflow ${workflowId} no editor do n8n — o estado pode estar parcialmente restaurado.` : null,
      eventId: ev.eventId, traceId: ev.traceId };
  };

  if (!workflowId) return emit('failed', 'invalid_input — workflowId é obrigatório');

  const all = listSnapshots(workflowId, { dir });
  if (!all.length) return emit('failed', `not_found — nenhum snapshot salvo para o workflow ${workflowId}`);
  const chosen = snapshotId ? all.find((s) => s.snapshotId === snapshotId) : all[0];
  if (!chosen) return emit('failed', `not_found — snapshot "${snapshotId}" não existe para ${workflowId}`);

  let snap;
  try { snap = JSON.parse(readFileSync(chosen.file, 'utf8')); }
  catch (e) { return emit('failed', `snapshot_unreadable — ${e.message}`); }

  const wf = snap.workflow;
  // Guard de INTEGRIDADE DO ARQUIVO: um snapshot truncado restauraria um fluxo
  // vazio por cima de um fluxo bom. Recusa antes de tocar o n8n.
  if (!wf || !Array.isArray(wf.nodes) || typeof wf.connections !== 'object' || wf.connections === null) {
    return emit('failed', `corrupt_snapshot — "${chosen.snapshotId}" não tem nodes/connections válidos; nada foi gravado`);
  }

  try {
    await request('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
      name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: sanitizeSettings(wf.settings),
    });
    const after = await request('GET', `/workflows/${encodeURIComponent(workflowId)}`);

    // Pós-PUT: o estado atual precisa ser o do snapshot.
    for (const n of wf.nodes) {
      if (!after.nodes.some((a) => a.id === n.id)) {
        return emit('human_required', `integrity — nó "${n.name || n.id}" do snapshot não voltou após o PUT`);
      }
    }
    if (after.nodes.length !== wf.nodes.length) {
      return emit('human_required', `integrity — esperado ${wf.nodes.length} nós, obtido ${after.nodes.length}`);
    }
    // `active` não vai no PUT: se divergir do snapshot, o humano religa (o
    // orquestrador não ativa fluxo por conta própria).
    if (after.active !== wf.active) {
      return emit('human_required',
        `restaurado, mas o estado active é ${after.active} e o snapshot era ${wf.active}; ` +
        `${wf.active ? 'reative' : 'desative'} o workflow ${workflowId}`);
    }
    return emit('ok', `Workflow ${workflowId} restaurado ao snapshot ${chosen.snapshotId} (${wf.nodes.length} nós)`,
      { snapshotId: chosen.snapshotId, takenAt: snap.takenAt, nodes: wf.nodes.length });
  } catch (e) {
    return emit('failed', e.message);
  }
}
