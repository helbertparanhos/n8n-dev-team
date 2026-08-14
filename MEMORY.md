# Memória do n8n-dev-team — contrato e pluggabilidade

> **Esta NÃO é a memória definitiva.** O MCP de memória/runbook definitivo
> (`strat-memory`) depende de decisões futuras da frota — ver o
> `HERMES-LOG-SPEC.md` §4.3, no projeto claude-fixer. O que existe aqui é um **adaptador
> fino e plugável** (`lib/memory.mjs`) que usa o MESMO store e a MESMA forma de
> registro que o MCP futuro, para a troca ser quase um find-replace.

## Princípio (por que assim)

O futuro `strat-memory` MCP **não cria storage próprio** — é só uma camada de
consulta/semântica sobre o store do `strat-log` (`strat-events.jsonl`). Para ser
máximo plugável, seguimos a mesma regra **agora**:

- **Storage = o mesmo `strat-events.jsonl`** do strat-log v1 (não um banco/arquivo
  paralelo). O registro de cliente é um **evento** `action: "client.recorded"`.
- **API local = os nomes das tools do MCP futuro.** `lib/memory.mjs` expõe
  funções que mapeiam 1:1 nas tools planejadas:

  | função local (`lib/memory.mjs`) | tool do MCP futuro (§4.3) |
  |---|---|
  | `logEvent(envelope)` | `log_event` |
  | `queryEvents({source?,kind?,category?,status?,action?,sinceMs?,refs?,limit?})` | `query_events` |
  | `getTrace(traceId)` | `get_trace` |
  | `searchIncidents({text?,category?,workflowId?})` | `search_incidents` |
  | `getStats({since,groupBy})` | `get_stats` |
  | `saveClient(record, ctx)` | `save_client` |
  | `getClient(clientId)` | `query_events({action:'client.recorded', refs:{clientId}})` |

## A migração (quando o MCP nascer)

1. O `documenter` ganha `mcp__strat-memory__save_client` na allowlist (já está
   reservado, comentado, em `lib/allowlists.mjs`) e passa a gravar **ele mesmo**,
   em vez de devolver o registro no `payload` para o orquestrador persistir.
2. O `lead` ganha `mcp__strat-memory__query_events` para o recall.
3. `lib/orchestrate.mjs` troca `memory.saveClient(...)` / `memory.getClient(...)`
   pelas chamadas de tool. **O formato do registro não muda** — os eventos
   `client.recorded` já gravados continuam válidos.

## Forma do registro de cliente

Evento strat-log v1 (`kind:"ops"`, `action:"client.recorded"`), com o payload de
domínio sempre namespaced por `source`:

```jsonc
{
  "schemaVersion": 1, "eventId": "...", "ts": "...", "traceId": "...",
  "source": "n8n-dev-team", "kind": "ops", "action": "client.recorded",
  "actor": { "type": "agent", "id": "documenter" },
  "refs": { "clientId": "acme", "workflowId": "wf_123" },
  "data": { "n8n-dev-team": {
    "clientId": "acme", "clientName": "ACME Ltda",
    "prompt": "<brief/system prompt do cliente>",
    "services": ["lead-capture", "invoice-sync"],
    "workflows": ["wf_123"], "notes": "..."
  } }
}
```

- **Writer:** `documenter` (via orquestrador, hoje). **Readers:** todos —
  sobretudo o `lead` (recall antes de planejar) e o `builder` (reusar serviços
  conhecidos do cliente).
- **Recall:** `memory.getClient("acme")` devolve o registro mais recente daquele
  `clientId` (merge do `data["n8n-dev-team"]`).
- **Segredos:** `saveClient` derruba qualquer chave que case a blocklist
  (`token|api_key|secret|password|authorization|cookie|credential|key`), além da
  redação que o próprio strat-log já faz. **Nunca** grave credenciais no registro.

## Fluxo no orquestrador

- `run({ clientId })` → recall do cliente **antes** de rotear; anexa em
  `task.recalledClient`.
- build-loop / `document` → após o `documenter` retornar `ok`, persiste o
  `task.clientRecord` via `saveClient`, encadeado (`causationId`) no `eventId` do
  documenter. `getTrace(traceId)` mostra a cadeia incluindo o `client.recorded`.

## Anti-objetivos (desta fase)

Sem banco próprio, sem busca vetorial/semântica (fase posterior, §4.3), sem
schema novo. Tudo é evento strat-log v1 no arquivo local — o sink central
(Supabase, §4.2) e o MCP entram depois **sem** retrabalho de formato.
