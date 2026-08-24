// credentials.mjs — criação DETERMINÍSTICA e GUARDADA de credenciais-casca.
//
// Princípio: valor de segredo NUNCA passa por um LLM nem por parâmetro de nó.
// O builder só DECLARA o que o fluxo precisa (payload.credentialsNeeded:
// [{type, name|client+service, fields?}]); o orquestrador cria aqui a credencial
// com PLACEHOLDERS — e um humano preenche os valores reais no editor do n8n.
//
// Guards:
//  - qualquer valor vindo do input é DESCARTADO: os campos nascem sempre com
//    placeholder (um LLM não tem como injetar um "valor" que persista);
//  - nome precisa seguir a convenção `[Cliente] Serviço` (naming.credentialName);
//  - o schema do tipo vem da API (GET /credentials/schema/:type) — tipo
//    desconhecido vira entrada `failed`, nunca uma credencial inventada.
//
// Limite honesto da API: não existe GET /credentials (listar) na API pública —
// descobrir credencial EXISTENTE é papel do humano ou da memória de cliente.

import { createRequire } from 'node:module';
import { n8nRequest } from './guards.mjs';
import { credentialName, CREDENTIAL_NAME_RE } from './naming.mjs';

const require = createRequire(import.meta.url);
const stratLog = require('claude-fixer/strat-log.js');

const SOURCE = 'n8n-dev-team';
export const PLACEHOLDER = 'PREENCHER_NO_EDITOR';

// Placeholders tipados a partir do JSON schema do tipo de credencial.
function placeholderData(schema) {
  const props = schema?.properties ?? {};
  const data = {};
  for (const [key, def] of Object.entries(props)) {
    const type = def?.type ?? 'string';
    data[key] = type === 'boolean' ? false
      : type === 'number' || type === 'integer' ? 0
        : PLACEHOLDER;
  }
  return data;
}

// createCredentialShells — cria as credenciais declaradas, com placeholders.
// needed: [{ type, name? , client?, service?, fields? }]
// Devolve envelope { status, payload: { created, failed }, humanInstructions }.
export async function createCredentialShells(needed = [], {
  request = n8nRequest, logFile, logger, ctx = {},
} = {}) {
  const startedAt = Date.now();
  const slog = (logger || stratLog.createLogger({ source: SOURCE, logFile }))
    .child({ traceId: ctx.traceId, parentEventId: ctx.parentEventId, actor: { type: 'agent', id: 'orchestrator' } });
  const emit = (status, summary, payload, humanInstructions = null) => {
    const ev = slog.event({
      kind: 'ops', action: 'credential.shell_created',
      severity: status === 'ok' ? 'info' : status === 'failed' ? 'error' : 'warn',
      status, durationMs: Date.now() - startedAt, causationId: ctx.causationId,
      data: { [SOURCE]: { summary, created: payload?.created?.length ?? 0, failed: payload?.failed?.length ?? 0 } },
    });
    return { status, refs: {}, summary, payload, humanInstructions,
      eventId: ev.eventId, traceId: ev.traceId };
  };

  if (!Array.isArray(needed) || !needed.length) {
    return emit('ok', 'Nenhuma credencial a criar.', { created: [], failed: [] });
  }

  const created = [], failed = [];
  for (const item of needed) {
    const { type } = item || {};
    // Nome: o declarado (se já na convenção) ou montado de client+service.
    const name = item?.name && CREDENTIAL_NAME_RE.test(item.name)
      ? item.name
      : (item?.client && item?.service ? credentialName(item.client, item.service) : null);
    try {
      if (!type) throw new Error('entrada sem type');
      if (!name) throw new Error(`nome fora da convenção \`[Cliente] Serviço\` (recebido: "${item?.name ?? ''}")`);

      const schema = await request('GET', `/credentials/schema/${encodeURIComponent(type)}`);
      // GUARD CENTRAL: os dados são SEMPRE placeholders — nunca valores do input.
      const data = placeholderData(schema);
      const res = await request('POST', '/credentials', { name, type, data });
      created.push({ id: res.id, name, type, fields: Object.keys(data) });
    } catch (e) {
      failed.push({ type: type ?? null, name, error: e.message });
    }
  }

  const status = failed.length ? (created.length ? 'human_required' : 'failed') : 'ok';
  const fill = created.length
    ? `Preencha no editor do n8n (Credentials): ${created.map((c) => `"${c.name}" (${c.type}: ${c.fields.join(', ')})`).join('; ')}.`
    : null;
  return emit(status,
    `Credenciais-casca: ${created.length} criada(s), ${failed.length} falha(s).`,
    { created, failed }, fill);
}
