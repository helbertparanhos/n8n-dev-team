// orchestrate.mjs — o cérebro do lead-orchestrator.
//
// Roteia uma tarefa para o especialista certo, encadeia os agentes (build-loop
// e improve-loop) e é DONO DO TRACE: gera o traceId, emite task.received e
// agent.dispatched, propaga parentEventId no dispatch e usa o eventId devolvido
// por um agente como causationId do passo seguinte. Assim getTrace(traceId)
// reconstrói a cadeia inteira (ver claude-fixer/strat-log.js).
//
// O lead NUNCA chama tools de escrita — ele só dispara os agentes. Toda mutação
// acontece dentro de builder/fixer/documenter, cada um com sua allowlist.
//
// Três coisas o CÓDIGO faz e nenhum agente pode fazer, porque são perigosas
// demais para virar tool na mão de um LLM (mesmo padrão de annotate/migrate):
//   - SNAPSHOT antes de mutar (lib/snapshot.mjs) — sem undo, não muta;
//   - SMOKE do fluxo (lib/smoke-run.mjs) — para o tester read-only ter execução;
//   - TETO DE CUSTO (lib/budget.mjs) — a cadeia para antes de estourar o orçamento.

import { createRequire } from 'node:module';
import { runAgent as defaultRunAgent } from './run-agent.mjs';
import { allowedToolsArg, fixModeFor } from './allowlists.mjs';
import { createMemory } from './memory.mjs';
import { applyStickyNote } from './annotate.mjs';
import { applyNodeMigration } from './migrate-node.mjs';
import { takeSnapshot, restoreSnapshot } from './snapshot.mjs';
import { smokeRun } from './smoke-run.mjs';
import { createBudget } from './budget.mjs';
import { scanWorkflowForSecrets, n8nRequest } from './guards.mjs';
import { inventoryWorkflows, applyOrganizePlan, promoteWorkflow } from './organize.mjs';
import { createCredentialShells } from './credentials.mjs';
import { INFRA_FLOWS, infraFlowName, loadInfraTemplate } from './infra.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';

// Aborta a cadeia devolvendo o que já foi feito (nada é perdido). Usado quando o
// snapshot falha (não podemos mutar sem undo) ou um guard barra o caminho.
class ChainAborted extends Error {
  constructor(status, message) { super(message); this.name = 'ChainAborted'; this.status = status; }
}

// ─── Roteamento ──────────────────────────────────────────────────────────────
// task.intent explícito vence; senão, casa palavras-chave do task.goal.
// Radicais como prefixo: borda de palavra à ESQUERDA, sem borda à direita, para
// casar "documentar"/"taguear"/"melhorar" (e não só a palavra exata).
//
// 'migrate' e 'rollback' NÃO estão aqui de propósito: trocar um nó e restaurar um
// snapshot são mudanças ESTRUTURAIS, SEMPRE acionadas por humano (intent
// explícito). Deixá-las no roteador por texto faria tarefas de improve/build/fix
// com palavras como "substituir"/"voltar" caírem nelas sem spec e falharem —
// inclusive o caminho feliz do analyst ("melhorar substituindo o HTTP").
const INTENT_RULES = [
  // Regras mais ESPECÍFICAS primeiro: "montar a infra inicial" casa setup-infra
  // e build; a ordem faz o desempate determinístico favorecer a específica.
  { intent: 'setup-infra', re: /\b(setup.?infra|infraestrutura|infra inicial|fluxos? de infra)/i },
  { intent: 'organize', re: /\b(organiz|padroniz|renome|taxonomi)/i },
  { intent: 'build', re: /\b(criar|cria|construir|build|novo fluxo|new workflow|deploy)/i },
  { intent: 'improve', re: /\b(melhor|otimiz|improve|optimi|seguran|security|performance|refator)/i },
  { intent: 'fix', re: /\b(corrig|conserta|fix|repair|quebr|falh|erro|error)/i },
  { intent: 'test', re: /\b(test|verific|execu|run|rodar)/i },
  { intent: 'document', re: /\b(document|nota|tag|descrev|explica|client|memó|memor)/i },
  { intent: 'analyze', re: /\b(analis|analy|audit|entend|review)/i },
];

// Intents que o TEXTO pode alcançar. migrate/rollback ficam de fora — só por
// intent explícito de um humano. O lead também é limitado a esta lista: um LLM
// não pode se auto-conceder uma mudança estrutural.
export const ROUTABLE_INTENTS = INTENT_RULES.map((r) => r.intent);

// Todos os intents que o texto casa, na ordem das regras. Base do desempate.
export function matchIntents(text) {
  const t = String(text || '');
  return INTENT_RULES.filter((r) => r.re.test(t)).map((r) => r.intent);
}

// Roteamento SÍNCRONO por regra (sem lead). Continua sendo a espinha dorsal:
// determinístico, testável e de graça. O lead só entra quando isto é ambíguo.
export function routeIntent(task = {}) {
  if (task.intent) return task.intent;
  const matches = matchIntents(task.goal || task.description || '');
  return matches[0] || 'analyze'; // default seguro: read-only
}

export function createOrchestrator(opts = {}) {
  const runAgent = opts.runAgent || defaultRunAgent;
  const autonomy = opts.autonomy || 'hybrid';          // 'hybrid' | 'auto' | 'human-gate'
  const maxRetries = opts.maxRetries ?? 2;             // espelha o claude-fixer
  const logFile = opts.logFile;
  const lead = (opts.logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ actor: { type: 'agent', id: 'lead-orchestrator' } });
  // Camada de memória plugável (lib/memory.mjs). Hoje grava/lê o próprio
  // strat-events.jsonl; amanhã troca por mcp__strat-memory__* sem mudar formato.
  const memory = opts.memory || createMemory({ logFile, logger: opts.logger });
  // Escrita determinística/guardada de sticky notes (lib/annotate.mjs). O
  // documenter decide o conteúdo; a escrita (restrita a stickyNote) é aqui.
  const annotate = opts.annotate || applyStickyNote;
  // Substituição determinística/guardada de nó (lib/migrate-node.mjs). SÓ é
  // acionada por intent 'migrate' explícito (humano) — nunca em modo auto.
  const migrate = opts.migrate || applyNodeMigration;
  // Undo. `snapshot: false` desliga (não recomendado: sem undo, não mutamos).
  const snapshot = opts.snapshot === false ? null : (opts.snapshot || takeSnapshot);
  const restore = opts.restore || restoreSnapshot;
  // Disparo guardado do fluxo, para o tester (read-only) ter o que observar.
  const smoke = opts.smoke || smokeRun;
  // Organização/promoção determinísticas (lib/organize.mjs) e credenciais-casca
  // (lib/credentials.mjs) — todas injetáveis nos testes, como o resto.
  const inventory = opts.inventory || inventoryWorkflows;
  const applyOrganize = opts.applyOrganize || applyOrganizePlan;
  const promote = opts.promote || promoteWorkflow;
  const credentialShells = opts.credentialShells || createCredentialShells;
  // Leitura/desativação diretas usadas pelo portão de segredo pós-build.
  const fetchWorkflow = opts.fetchWorkflow
    || ((id) => n8nRequest('GET', `/workflows/${encodeURIComponent(id)}`));
  const deactivate = opts.deactivate
    || ((id) => n8nRequest('POST', `/workflows/${encodeURIComponent(id)}/deactivate`));
  // Teto de custo por tarefa (null = sem teto, comportamento histórico).
  const budget = opts.budget || createBudget({ maxCostUsd: opts.maxCostUsd });
  // O lead desempata roteamento ambíguo. Desligue com `useLead: false` para
  // manter o roteamento 100% determinístico (e de graça).
  const useLead = opts.useLead !== false;

  // Se o documenter pediu uma nota no canvas (payload.stickyNote), aplica-a
  // deterministicamente, encadeada no eventId do documenter (causationId).
  async function maybeAnnotate(doc, workflowId, base) {
    const note = doc?.payload?.stickyNote;
    if (!workflowId || !note?.content) return null;
    return annotate(
      { workflowId, content: note.content, title: note.title, nodeId: note.nodeId },
      { logFile, logger: opts.logger,
        ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId: doc.eventId } },
    );
  }

  // Persiste o registro do cliente como evento strat-log v1 (action:client.recorded),
  // encadeado no eventId do documenter (causationId). É o equivalente local do
  // futuro `save_client` que o documenter chamaria via MCP.
  function persistClient(task, workflowId, docEventId, base) {
    const rec = task.clientRecord;
    if (!rec || !rec.clientId) return null;
    return memory.saveClient(
      { ...rec, workflows: [...new Set([...(rec.workflows || []), workflowId].filter(Boolean))] },
      { traceId: base.traceId, parentEventId: base.parentEventId, causationId: docEventId },
    );
  }

  // Fecha um fluxo: documenter → registro do cliente → nota no canvas.
  // Usado pelo build-loop E pelo improve-loop (antes, só o build documentava —
  // uma melhoria aplicada ficava sem rastro no próprio n8n).
  async function documentStep(task, workflowId, base, ctx, causationId, results) {
    const doc = await dispatch('documenter', {
      workflowId, tags: task.tags, clientRecord: task.clientRecord, note: task.note,
      refs: workflowId ? { workflowId } : undefined,
    }, { ...ctx, causationId });
    results.push(doc);
    if (doc.status === 'ok') {
      persistClient(task, workflowId, doc.eventId, base);
      const note = await maybeAnnotate(doc, workflowId, base);
      if (note) results.push({ agent: 'documenter', ...note });
    }
    return doc;
  }

  // ─── Snapshot antes de mutar ────────────────────────────────────────────────
  // REGRA: sem undo, não muta. Se o snapshot falhar (n8n fora do ar, id errado),
  // a cadeia ABORTA em vez de aplicar um patch que não sabemos desfazer.
  async function guardMutation(workflowId, reason, base, causationId, results) {
    if (!snapshot || !workflowId) return null;
    const snap = await snapshot(workflowId, {
      logFile, logger: opts.logger, reason,
      ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId },
    });
    results.push({ agent: 'snapshot', ...snap });
    if (snap.status !== 'ok') {
      throw new ChainAborted('human_required',
        `Mutação abortada: não foi possível snapshotar o workflow ${workflowId} antes de alterá-lo (${snap.summary}). ` +
        'Nada foi modificado.');
    }
    return snap;
  }

  // ─── Smoke: dá ao tester uma execução real para observar ────────────────────
  // O tester é read-only (sem run_webhook) — num fluxo novo ele só pode devolver
  // 'untested'. Quem dispara é o CÓDIGO, com guards (lib/smoke-run.mjs).
  // Devolve o executionId, ou aborta a cadeia se não deu para disparar: um build
  // que se diz "validado" sem execução seria mentira.
  async function smokeStep(task, workflowId, base, causationId, results) {
    const sm = await smoke({
      workflowId,
      payload: task.smoke?.payload ?? {},
      allowSideEffects: !!task.smoke?.allowSideEffects,
      waitMs: task.smoke?.waitMs,
    }, {
      logFile, logger: opts.logger,
      ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId },
    });
    results.push({ agent: 'smoke', ...sm });
    if (sm.status !== 'ok') {
      throw new ChainAborted(sm.status === 'failed' ? 'failed' : 'human_required',
        `Fluxo criado, mas o smoke não pôde validá-lo: ${sm.summary}`);
    }
    return sm.payload?.executionId ?? null;
  }

  // dispatch — emite agent.dispatched (do lead) e roda o agente com o
  // parentEventId = esse dispatch, propagando o causationId recebido.
  // Consulta o TETO DE CUSTO antes de gastar: se já estourou, lança e a cadeia
  // fecha com o que já produziu.
  async function dispatch(agent, input, ctx, extra = {}) {
    budget.assertCanSpend(agent);
    const d = lead.event({
      kind: 'ops', action: 'agent.dispatched', severity: 'info',
      traceId: ctx.traceId, parentEventId: ctx.parentEventId, causationId: ctx.causationId,
      refs: input?.refs || (input?.workflowId ? { workflowId: input.workflowId } : undefined),
      data: { [SOURCE]: { agent, intent: ctx.intent } },
    });
    const env = await runAgent(agent, input, {
      ctx: { traceId: ctx.traceId, parentEventId: d.eventId, causationId: ctx.causationId },
      allowedTools: allowedToolsArg(agent),
      logger: opts.logger, logFile,
      // Conhecimento POR TAREFA (ex.: template de infra) — vem do repo, não do input.
      extraKnowledge: extra.extraKnowledge,
    });
    budget.add(env?.cost?.usd);
    return env;
  }

  // ─── Portão de segredo inline (pós-build) ──────────────────────────────────
  // 2ª linha de defesa da regra "valor de credencial NUNCA em parâmetro de nó"
  // (a 1ª é o playbook do builder). Varre o fluxo recém-criado; se achar segredo
  // ou token inline, DESATIVA o fluxo e aborta a cadeia. Fetch falhando não
  // bloqueia (ruído de infra não é evidência de segredo) — registra e segue.
  async function secretGate(workflowId, base, causationId, results) {
    let wf;
    try { wf = await fetchWorkflow(workflowId); }
    catch (e) {
      results.push({ agent: 'secret-gate', status: 'skipped',
        summary: `verificação de segredo pulada (fetch falhou: ${e.message})` });
      return;
    }
    const violations = scanWorkflowForSecrets(wf);
    if (!violations.length) return;
    let deactivated = false;
    if (wf.active) { try { await deactivate(workflowId); deactivated = true; } catch { /* reportado abaixo */ } }
    const ev = lead.event({
      kind: 'ops', action: 'secret.blocked', severity: 'error', status: 'human_required',
      traceId: base.traceId, parentEventId: base.parentEventId, causationId,
      refs: { workflowId },
      data: { [SOURCE]: { violations: violations.length, deactivated } },
    });
    results.push({ agent: 'secret-gate', status: 'human_required', refs: { workflowId },
      summary: `${violations.length} segredo(s)/token(s) inline detectado(s)`,
      payload: { violations, deactivated }, eventId: ev.eventId, traceId: ev.traceId });
    throw new ChainAborted('human_required',
      `Fluxo ${workflowId} contém valor de credencial inline (${violations.map((v) => `${v.node}: ${v.kind}`).join('; ')}). `
      + (deactivated ? 'Ele foi DESATIVADO. '
        : wf.active ? 'A desativação automática falhou — desative no editor. ' : '')
      + 'Mova os valores para credenciais e referencie por id.');
  }

  // Cria as credenciais-casca que o builder declarou (payload.credentialsNeeded)
  // — placeholders sempre; humano preenche no editor. Opt-out: createCredentials:false.
  async function credentialStep(task, built, base, results) {
    const needed = built.payload?.credentialsNeeded;
    if (!Array.isArray(needed) || !needed.length || task.createCredentials === false) return null;
    const res = await credentialShells(needed, {
      logFile, logger: opts.logger,
      ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId: built.eventId },
    });
    results.push({ agent: 'credentials', ...res });
    return res;
  }

  // ─── build-loop: builder → [smoke] → tester → (fail) fixer → re-smoke → re-tester ───
  async function buildChain(task, base, results) {
    const ctx = { ...base, intent: 'build' };

    const built = await dispatch('builder', {
      spec: task.spec, name: task.name, deploy: task.deploy ?? true,
      recalledClient: task.recalledClient, // contexto do cliente (prompt+serviços) p/ reuso
      refs: task.refs,
    }, ctx);
    results.push(built);
    if (built.status === 'failed' || built.status === 'error') {
      return finish('failed', results, 'Builder não conseguiu criar/deployar o fluxo.');
    }
    const workflowId = built.refs?.workflowId || built.payload?.workflowId;
    // O builder diz que deployou, mas não devolveu o id do fluxo — sem ele o
    // smoke/tester/documenter operariam sobre `undefined`. Escala em vez de
    // seguir com um id inválido e produzir uma falha confusa lá na frente.
    if (!workflowId) {
      return finish('human_required', results,
        'Builder reportou sucesso mas não devolveu o workflowId — verifique o fluxo no n8n.');
    }

    // Segredo inline no fluxo criado → desativa e aborta (2ª linha de defesa).
    await secretGate(workflowId, base, built.eventId, results);
    // Credenciais que o fluxo precisa → cascas com placeholder, humano preenche.
    await credentialStep(task, built, base, results);

    // Smoke inicial: sem ele, o tester observa o vazio e devolve 'untested'.
    let executionId = task.smoke
      ? await smokeStep(task, workflowId, base, built.eventId, results)
      : null;

    let lastTest = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const test = await dispatch('tester', { workflowId, executionId, refs: { workflowId } },
        { ...ctx, causationId: results[results.length - 1].eventId });
      results.push(test);
      lastTest = test;
      if (test.status === 'passed') break;
      // 'untested' = nunca rodou (0 execuções). Não é falha a corrigir —
      // ex.: build com deploy:false, ou sem smoke. Encerra o loop sem o fixer.
      if (test.status === 'untested') break;

      if (attempt === maxRetries) {
        return finish('human_required', results,
          `Fluxo ainda falha após ${maxRetries} tentativas de correção.`);
      }

      // Portão híbrido por severidade: baixo risco aplica, resto propõe.
      const category = test.payload?.category;
      const mode = fixModeFor(category, autonomy);
      // Só snapshota quando o fixer VAI mesmo escrever (mode auto). Em
      // propose-only ele não muta nada — snapshotar seria ruído e uma chamada à toa.
      if (mode === 'auto') {
        await guardMutation(workflowId, `fix:${category || 'unknown'}`, base, test.eventId, results);
      }
      const fix = await dispatch('fixer', {
        workflowId, mode, ...test.payload, refs: { workflowId, executionId: test.payload?.executionId },
      }, { ...ctx, causationId: test.eventId });
      results.push(fix);

      if (fix.status === 'proposed') {
        return finish('proposed', results,
          'Correção proposta aguardando aprovação humana (mudança de risco mais alto).');
      }
      if (fix.status === 'human_required' || fix.status === 'failed' || fix.status === 'error') {
        return finish('human_required', results, fix.summary || 'Fixer escalou.');
      }
      // fix.applied → precisa de uma execução NOVA para o próximo giro, senão o
      // tester reanalisa a execução velha (a que falhou) e o loop nunca converge.
      if (task.smoke) {
        executionId = await smokeStep(task, workflowId, base, fix.eventId, results);
      }
    }

    // Sucesso (passed) ou criado-sem-execução (untested) → documenta.
    const verified = lastTest && lastTest.status === 'passed';
    const untested = lastTest && lastTest.status === 'untested';
    if (verified || untested) {
      await documentStep(task, workflowId, base, ctx, lastTest.eventId, results);
    }
    return finish('ok', results, untested
      ? 'Fluxo criado e documentado (ainda sem execução para verificar).'
      : 'Fluxo criado, testado e documentado.');
  }

  // ─── improve-loop: analyst → portão por finding → fixer.apply → tester → doc ──
  async function improveChain(task, base, results) {
    const ctx = { ...base, intent: 'improve' };
    const workflowId = task.workflowId || task.refs?.workflowId;

    const analysis = await dispatch('analyst', { workflowId, refs: { workflowId } }, ctx);
    results.push(analysis);

    const findings = analysis.payload?.findings || [];
    const applied = [], proposed = [];
    for (const f of findings) {
      // Findings de manutenção (suggestedMigration, troca de nó) e qualquer um
      // sem suggestedPatch vão para o portão humano — NUNCA auto-aplicados.
      // A migração só ocorre depois, via intent:'migrate' explícito.
      if (!f.suggestedPatch) { proposed.push(f); continue; }
      // Eixo segurança nunca é "baixo risco": sobe pro portão humano.
      const category = f.axis === 'security' ? 'security' : (f.category || 'config');
      const mode = fixModeFor(category, autonomy);
      if (mode !== 'auto') { proposed.push(f); continue; }

      // Um snapshot por tarefa é o bastante: o primeiro apply já preserva o
      // estado original, e é a ele que o rollback volta.
      if (!applied.length) {
        await guardMutation(workflowId, `improve:${category}`, base, analysis.eventId, results);
      }
      const fix = await dispatch('fixer', {
        workflowId, mode: 'auto', proposedPatch: f.suggestedPatch, refs: { workflowId },
      }, { ...ctx, causationId: analysis.eventId });
      results.push(fix);
      (fix.status === 'applied' ? applied : proposed).push(f);
    }

    if (applied.length) {
      const test = await dispatch('tester', { workflowId, refs: { workflowId } },
        { ...ctx, causationId: results[results.length - 1].eventId });
      results.push(test);
      // O fluxo MUDOU: documenta (tags/nota) e persiste o cliente, igual ao
      // build-loop. Antes, uma melhoria aplicada não deixava rastro no n8n.
      await documentStep(task, workflowId, base, ctx, test.eventId, results);
    }
    const status = proposed.length ? 'proposed' : 'ok';
    return finish(status, results,
      `${applied.length} melhoria(s) aplicada(s), ${proposed.length} aguardando aprovação.`);
  }

  // Migração isolada (acionada por humano via intent:'migrate'): aplica um
  // migration spec proposto pelo analyst, de forma determinística e guardada.
  async function migrateChain(task, base, results) {
    const spec = task.migration || task.spec || {};
    const workflowId = spec.workflowId || task.workflowId;
    // Troca de nó mexe em conexões: é a mutação que MAIS precisa de undo.
    await guardMutation(workflowId, 'migrate', base, task.causationId, results);
    const res = await migrate({ ...spec, workflowId }, {
      logFile, logger: opts.logger,
      ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId: task.causationId },
    });
    results.push({ agent: 'migration', ...res });
    const status = res.status === 'ok' ? 'ok' : res.status; // failed | human_required | ok
    return finish(status, results, res.summary);
  }

  // ─── setup-infra: monta a infraestrutura-base da instância ─────────────────
  // Sem task.flows → devolve o MENU (proposed) para o humano escolher. Com
  // flows → um mini build-chain por fluxo: builder (com o template injetado no
  // prompt) → portão de segredo → credenciais-casca → documenter. Tudo nasce
  // 🚧 INATIVO — ativar é decisão humana (--promote), porque fluxo de infra
  // mexe na instância inteira (error handler, backup, prune).
  async function setupInfraChain(task, base, results) {
    const ctx = { ...base, intent: 'setup-infra' };
    const chosen = task.flows;
    if (!Array.isArray(chosen) || !chosen.length) {
      results.push({ agent: 'infra', status: 'proposed',
        summary: 'Menu de fluxos de infra disponível.',
        payload: { available: INFRA_FLOWS.map(({ key, title, desc }) => ({ key, title, desc })) } });
      return finish('proposed', results,
        'Escolha os fluxos e rode de novo com task.flows — ex.: '
        + '{"intent":"setup-infra","flows":["error-handler","backup-github"]}.');
    }

    const outcomes = [];
    for (const key of chosen) {
      let template, name;
      try { template = loadInfraTemplate(key); name = infraFlowName(key); }
      catch (e) {
        results.push({ agent: 'infra', status: 'failed', summary: e.message });
        outcomes.push({ key, status: 'failed' });
        continue;
      }
      const built = await dispatch('builder',
        { infra: key, name, deploy: false, spec: task.specs?.[key] },
        ctx, { extraKnowledge: `### infra/${key} (template do fluxo a construir)\n\n${template}` });
      results.push(built);
      if (built.status === 'failed' || built.status === 'error') { outcomes.push({ key, status: 'failed' }); continue; }
      const workflowId = built.refs?.workflowId || built.payload?.workflowId;
      if (!workflowId) { outcomes.push({ key, status: 'human_required' }); continue; }

      await secretGate(workflowId, base, built.eventId, results);
      await credentialStep(task, built, base, results);
      await documentStep(
        { ...task, tags: [...new Set(['infra', ...(task.tags || [])])], note: task.note ?? true },
        workflowId, base, ctx, built.eventId, results);
      outcomes.push({ key, status: 'ok', workflowId });
    }
    const ok = outcomes.filter((o) => o.status === 'ok').length;
    const status = ok === outcomes.length ? 'ok' : ok ? 'human_required' : 'failed';
    return finish(status, results,
      `Setup de infra: ${ok}/${outcomes.length} fluxo(s) criado(s) — nascem 🚧 inativos; `
      + 'preencha as credenciais e promova com --promote.');
  }

  // ─── organize: inventário → plano (documenter) → aplicação (humano) ────────
  // Renomear é mudança ESTRUTURAL: o caminho roteável por texto só chega até o
  // plano (proposed). A aplicação exige task.apply + plan explícitos
  // (--organize-apply), no mesmo espírito do migrate.
  async function organizeChain(task, base, results) {
    const ctx = { ...base, intent: 'organize' };
    if (task.apply) {
      const res = await applyOrganize(task.plan, {
        logFile, logger: opts.logger, snapshot: snapshot || undefined,
        ctx: { traceId: base.traceId, parentEventId: base.parentEventId },
      });
      results.push({ agent: 'organize', ...res });
      return finish(res.status, results, res.summary);
    }

    const inv = await inventory();
    results.push({ agent: 'inventory', status: 'ok',
      summary: `${inv.conforming}/${inv.total} fluxo(s) conformes; ${inv.nonConforming.length} fora do padrão.`,
      payload: { total: inv.total, conforming: inv.conforming } });
    if (!inv.nonConforming.length) {
      return finish('ok', results, 'Instância já está no padrão — nada a organizar.');
    }

    // Cap explícito (não silencioso): o plano cobre até 40 fluxos por rodada.
    const batch = inv.nonConforming.slice(0, 40);
    const doc = await dispatch('documenter', {
      organize: true,
      inventory: batch.map(({ workflowId, name, active, tags, issues }) =>
        ({ workflowId, name, active, tags, issues })),
    }, ctx);
    results.push(doc);
    if (doc.status !== 'ok' || !Array.isArray(doc.payload?.plan) || !doc.payload.plan.length) {
      return finish('human_required', results, doc.summary || 'Documenter não produziu um plano.');
    }
    const rest = inv.nonConforming.length - batch.length;
    return finish('proposed', results,
      `Plano com ${doc.payload.plan.length} ajuste(s) proposto`
      + (rest > 0 ? ` (cobrindo 40 de ${inv.nonConforming.length} — rode de novo para o resto)` : '')
      + ' — revise e aplique com: npm run team -- --organize-apply <plano.json>');
  }

  // ─── promote: 🟡 → 🟢 (humano) ─────────────────────────────────────────────
  // Nunca roteável por texto: promover para produção é decisão humana. Com
  // task.smoke, valida a promoção com uma execução real (smoke → tester).
  async function promoteChain(task, base, results) {
    const workflowId = task.workflowId || task.refs?.workflowId;
    const res = await promote(workflowId, {
      logFile, logger: opts.logger, snapshot: snapshot || undefined,
      ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId: task.causationId },
    });
    results.push({ agent: 'promote', ...res });
    if (res.status !== 'ok') return finish(res.status, results, res.summary);

    if (task.smoke) {
      const executionId = await smokeStep(task, workflowId, base, res.eventId, results);
      const test = await dispatch('tester', { workflowId, executionId, refs: { workflowId } },
        { ...base, intent: 'promote', causationId: res.eventId });
      results.push(test);
      if (test.status === 'failed') {
        return finish('human_required', results,
          `Promovido, mas o smoke pós-promoção FALHOU (${test.summary}) — considere --rollback ${workflowId}.`);
      }
    }
    return finish('ok', results, res.summary);
  }

  // Rollback (humano): restaura o último snapshot — ou um específico.
  // Não é roteável por texto, pela mesma razão do migrate.
  async function rollbackChain(task, base, results) {
    const workflowId = task.workflowId || task.refs?.workflowId;
    const res = await restore({ workflowId, snapshotId: task.snapshotId }, {
      logFile, logger: opts.logger,
      ctx: { traceId: base.traceId, parentEventId: base.parentEventId, causationId: task.causationId },
    });
    results.push({ agent: 'rollback', ...res });
    return finish(res.status === 'ok' ? 'ok' : res.status, results, res.summary);
  }

  // Passo único (test / fix / analyze isolados).
  async function singleChain(agent, input, base, intent, results) {
    // Um fix isolado que vai escrever também precisa de undo.
    if (agent === 'fixer' && input.mode === 'auto') {
      await guardMutation(input.workflowId, `fix:${input.category || 'unknown'}`, base, undefined, results);
    }
    const env = await dispatch(agent, input, { ...base, intent });
    results.push(env);
    return finish(env.status === 'error' ? 'error' : 'ok', results, env.summary);
  }

  // Documentar isolado: dispatch + persistência + (opcional) nota no canvas.
  async function documentChain(task, base, results) {
    const doc = await documentStep(task, task.workflowId, base, { ...base, intent: 'document' },
      undefined, results);
    return finish(doc.status === 'error' ? 'error' : 'ok', results, doc.summary);
  }

  function finish(status, results, summary) {
    const traceId = results[0]?.traceId || null;
    const cost = results.reduce((acc, r) => acc + (r.cost?.usd || 0), 0);
    lead.event({
      kind: 'ops', action: 'task.completed', severity: status === 'ok' ? 'info' : 'warn',
      status, traceId, durationMs: undefined,
      ...(cost ? { cost: { usd: cost } } : {}),
      data: { [SOURCE]: { summary, steps: results.map((r) => `${r.agent}:${r.status}`) } },
    });
    return { status, traceId, summary, results, costUsd: cost,
      budget: { cap: budget.cap, spent: budget.spent() } };
  }

  // ─── Roteamento com desempate pelo lead ─────────────────────────────────────
  // A regra (regex) resolve o caso comum de graça. O lead — o único agente sem
  // NENHUMA tool — entra só quando a regra é ambígua (2+ intents casam: "melhorar
  // o fluxo que está quebrado") ou quando não casa nada mas há um goal. Ele
  // escolhe DENTRO de ROUTABLE_INTENTS: um LLM não se auto-concede migrate/rollback.
  async function resolveIntent(task, base, results) {
    if (task.intent) return task.intent;
    const text = String(task.goal || task.description || '');
    const matches = matchIntents(text);
    if (matches.length === 1) return matches[0];
    if (!text.trim()) return 'analyze';                   // sem sinal → read-only
    if (!useLead) return matches[0] || 'analyze';         // roteamento determinístico

    const env = await dispatch('lead-orchestrator', {
      goal: text,
      candidates: matches.length ? matches : ROUTABLE_INTENTS,
      context: { workflowId: task.workflowId ?? null, hasSpec: !!task.spec },
    }, { ...base, intent: 'route' });
    results.push(env);

    const picked = env?.payload?.intent;
    // Alucinou, errou ou devolveu migrate/rollback → cai na regra antiga.
    if (ROUTABLE_INTENTS.includes(picked)) return picked;
    return matches[0] || 'analyze';
  }

  // ─── run — ponto de entrada ────────────────────────────────────────────────
  async function run(task = {}) {
    // Recall: se a tarefa tem clientId, recupera prompt + serviços do cliente
    // ANTES de planejar (equivale ao lead chamar query_events no MCP futuro).
    // Builder/lead podem reusar via task.recalledClient.
    const recalledClient = task.clientId ? memory.getClient(task.clientId) : null;
    if (recalledClient) task = { ...task, recalledClient };

    const root = lead.event({
      kind: 'ops', action: 'task.received', severity: 'info',
      traceId: task.traceId, // undefined → strat-log gera um novo
      refs: task.workflowId ? { workflowId: task.workflowId }
        : (task.clientId ? { clientId: task.clientId } : undefined),
      data: { [SOURCE]: { goal: task.goal, intent: task.intent, recalledClient: !!recalledClient } },
    });
    const base = { traceId: root.traceId, parentEventId: root.eventId };

    // `results` vive AQUI (não em cada cadeia) para que um abort no meio — teto de
    // custo, snapshot que falhou — ainda devolva tudo o que já foi produzido.
    const results = [];
    try {
      const intent = await resolveIntent(task, base, results);
      switch (intent) {
        case 'build': return await buildChain(task, base, results);
        case 'improve': return await improveChain(task, base, results);
        case 'setup-infra': return await setupInfraChain(task, base, results);
        case 'organize': return await organizeChain(task, base, results);
        case 'promote': return await promoteChain(task, base, results);
        case 'migrate': return await migrateChain(task, base, results);
        case 'rollback': return await rollbackChain(task, base, results);
        case 'fix': return await singleChain('fixer', {
          workflowId: task.workflowId, mode: fixModeFor(task.category, autonomy), ...task,
          refs: task.workflowId ? { workflowId: task.workflowId } : undefined,
        }, base, 'fix', results);
        case 'test': return await singleChain('tester',
          { workflowId: task.workflowId, executionId: task.executionId,
            refs: task.workflowId ? { workflowId: task.workflowId } : undefined },
          base, 'test', results);
        case 'document': return await documentChain(task, base, results);
        case 'analyze':
        default: return await singleChain('analyst',
          { workflowId: task.workflowId, refs: task.workflowId ? { workflowId: task.workflowId } : undefined },
          base, 'analyze', results);
      }
    } catch (err) {
      // Teto de custo estourado ou mutação abortada: fecha a tarefa com o que já
      // existe, em vez de vazar a exceção e perder o trabalho feito.
      if (err?.code === 'BUDGET_EXCEEDED') return finish('human_required', results, err.message);
      if (err instanceof ChainAborted) return finish(err.status, results, err.message);
      throw err;
    }
  }

  return { run, dispatch, routeIntent, memory, migrate, restore, snapshot, smoke, budget,
    autonomy, maxRetries };
}
