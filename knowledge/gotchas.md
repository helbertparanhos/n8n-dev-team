# Gotchas de build de workflows n8n

Armadilhas conhecidas ao criar/editar workflows pela API. Siga-as ao montar nós.

- **PUT /workflows/{id} rejeita `settings` extras.** Envie só
  `{ name, nodes, connections, settings }` e em `settings` apenas campos do schema
  público (`executionOrder`, `errorWorkflow`, `callerPolicy`, `timezone`,
  `save*`, `executionTimeout`). Campos como `availableInMCP` quebram o PUT.
- **HTTP Request com corpo vazio.** `sendBody:true` sem `bodyParameters`/`jsonBody`
  envia corpo vazio. Use `specifyBody:"json"` + `jsonBody:"={{ JSON.stringify({...}) }}"`.
- **`splitInBatches` inverte as saídas** (no n8n v3): saída 0 = *done*, saída 1 =
  *loop*. Conferir ao ligar as conexões.
- **`splitOut`/`splitInBatches` só leem o item imediatamente anterior.** Se o array
  está 2+ nós atrás, referencie explícito num Code node:
  `$('NomeDoNo').first().json.<array>`.
- **Google Drive "Criar pasta" não retorna `webViewLink`.** Monte a URL manualmente
  a partir do `id`.
- **Nós com `name` duplicado** são erro de validação — nomes únicos sempre.
- **Manual Trigger não gera execução** → o fluxo fica `untested`; bugs estruturais
  passam batido. Inspecione o JSON, não confie só em "rodou".
- **Webhook trigger PRECISA de `webhookId`.** Ao criar um nó `n8n-nodes-base.webhook`
  (ou qualquer trigger de webhook) pela API, inclua um `webhookId` (UUID) no NÍVEL
  DO NÓ — irmão de `id`/`type`/`parameters`, não dentro de `parameters`. Sem ele o
  fluxo até ativa (`active:true`), mas o n8n **não registra o webhook de produção**:
  o `POST /webhook/<path>` responde `404 "not registered"` e o fluxo nunca dispara.
  Ex.: `{ "type":"n8n-nodes-base.webhook", "webhookId":"<uuid>", "parameters":{ "path":"...", "httpMethod":"POST" } }`.
  (Confirmado contra o n8n real da Strat em modo fila: nó sem `webhookId` = webhook morto.)
