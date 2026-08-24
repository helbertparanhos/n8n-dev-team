# Configuração de nodes via API (campo `parameters`)

Forma correta dos nodes mais usados no JSON do workflow. O `typeVersion` indicado
é o comum em instâncias 1.x recentes — **varia por versão; confirme no editor**.
Todo nó exige `id` (UUID), `name` único e `position` `[x, y]`.

## Webhook — `n8n-nodes-base.webhook` (typeVersion 2)
- `parameters`: `path` (sem barra inicial), `httpMethod` (`"POST"`…),
  `responseMode`: `"onReceived"` (200 imediato) | `"lastNode"` | `"responseNode"`.
- **`webhookId` (UUID) no NÍVEL DO NÓ é obrigatório** — sem ele o fluxo ativa,
  mas o webhook de produção não registra (404). Ver gotchas.md.
- Pegadinha: `responseNode` exige um `n8n-nodes-base.respondToWebhook` no fluxo.

## Schedule Trigger — `n8n-nodes-base.scheduleTrigger` (typeVersion 1.2)
- `parameters.rule.interval` é um array. A cada 15 min:
  `[{ "field": "minutes", "minutesInterval": 15 }]`. Cron:
  `[{ "field": "cronExpression", "expression": "0 8 * * 1-5" }]`.
- Pegadinha: o horário segue `settings.timezone` do workflow (ou o da instância).

## HTTP Request — `n8n-nodes-base.httpRequest` (typeVersion 4.2)
- `method`, `url`, `authentication`: `"none"` | `"predefinedCredentialType"`
  (+ `nodeCredentialType`, ex. `"slackApi"`, e o bloco `credentials` no nó) |
  `"genericCredentialType"` (+ `genericAuthType`, ex. `"httpHeaderAuth"`).
- Corpo: `sendBody: true`, `specifyBody: "json"`,
  `jsonBody: "={{ JSON.stringify({ cliente: $json.nome }) }}"`.
- `options.timeout` (ms). Retry é NÍVEL DO NÓ (irmão de `parameters`):
  `retryOnFail: true`, `maxTries: 3`, `waitBetweenTries: 2000`.
- Pegadinha: `sendBody: true` sem `jsonBody`/`bodyParameters` envia corpo vazio.

## Set / Edit Fields — `n8n-nodes-base.set` (typeVersion 3.4)
- `parameters.assignments.assignments`: `[{ "id": "<uuid>", "name": "cliente",
  "value": "={{ $json.nome }}", "type": "string" }]`
  (`type`: string | number | boolean | array | object).
- Manter os campos de entrada junto: `includeOtherFields: true` (nome do campo
  varia por versão; em versões antigas era `keepOnlySet` invertido).
- Pegadinha: `type` errado converte ou falha — número que chega como string,
  declare `string` ou converta na expressão.

## IF — `n8n-nodes-base.if` (typeVersion 2.2)
- `parameters.conditions`:
  `{ "options": { "caseSensitive": true, "typeValidation": "strict", "version": 2 },
  "combinator": "and", "conditions": [ { "id": "<uuid>",
  "leftValue": "={{ $json.status }}", "rightValue": "pago",
  "operator": { "type": "string", "operation": "equals" } } ] }`.
- Saída 0 = true, saída 1 = false.
- Pegadinha: `typeValidation: "strict"` falha quando number chega como string —
  use `"loose"` ou converta na expressão.

## Switch — `n8n-nodes-base.switch` (typeVersion 3.2)
- `parameters.rules.values`: array de regras, cada uma com `conditions` (mesma
  forma do IF v2) e `renameOutput: true` + `outputKey: "vendas"`.
- `options.fallbackOutput`: destino de quem não casa com regra nenhuma — sem
  isso o item é descartado em silêncio.
- Pegadinha: a ordem das regras define a ordem das saídas nas `connections`.

## Code — `n8n-nodes-base.code` (typeVersion 2)
- `parameters`: `mode`: `"runOnceForAllItems"` (default) | `"runOnceForEachItem"`;
  código em `jsCode` (JS) ou `language: "python"` + `pythonCode`.
- Pegadinha: no modo por item NÃO existe `$input.all()` — só `$input.item`.
  Contratos de retorno em code-javascript.md / code-python.md.

## Merge — `n8n-nodes-base.merge` (typeVersion 3)
- `parameters.mode`: `"append"` | `"combine"` (+ `combineBy`:
  `"combineByFields"` / `"combineByPosition"` / `"combineAll"`) | `"chooseBranch"`.
- Pegadinha: o Merge espera as entradas conectadas executarem — branch que não
  produz item pode segurar a saída; o shape mudou entre v2/v3, confirme no editor.

## Split Out — `n8n-nodes-base.splitOut` (typeVersion 1)
- `parameters.fieldToSplitOut`: `"itens"` (campo array a explodir);
  `options.include` para carregar os demais campos junto de cada item.
- Pegadinha: só enxerga o item imediatamente anterior — array 2+ nós atrás,
  materialize antes com `$('Nó').first().json.itens` num Set/Code.

## Loop Over Items — `n8n-nodes-base.splitInBatches` (typeVersion 3)
- `parameters.batchSize`: n; `options.reset` reinicia o estado do loop.
- Saída **0 = done**, saída **1 = loop**: corpo do loop sai da 1 e o último nó
  do corpo liga DE VOLTA na entrada do splitInBatches; done segue o fluxo.
- Pegadinha: esquecer a conexão de volta processa só o primeiro lote.

## Execute Workflow — `n8n-nodes-base.executeWorkflow` (typeVersion 1.2)
- `parameters.workflowId` como resource locator:
  `{ "__rl": true, "value": "<id>", "mode": "id" }` (forma varia por versão).
- `options.waitForSubWorkflow` (default true) espera e devolve a saída do sub.
- O sub-workflow precisa começar com `n8n-nodes-base.executeWorkflowTrigger`.
- Pegadinha: `settings.callerPolicy` do sub pode bloquear a chamada.

## Wait — `n8n-nodes-base.wait` (typeVersion 1.1)
- `parameters.resume`: `"timeInterval"` (+ `amount`, `unit`: `"seconds"` |
  `"minutes"` | `"hours"` | `"days"`) | `"specificTime"` | `"webhook"`.
- Pegadinha: `resume: "webhook"` exige `webhookId` no nível do nó (igual ao
  Webhook trigger). Esperas longas persistem no banco e sobrevivem a restart.

## Sticky Note — `n8n-nodes-base.stickyNote` (typeVersion 1)
- `parameters`: `content` (markdown), `width`, `height`; posicione via `position`.
- Nunca entra em `connections` — é a única exceção legítima de "nó solto". Use
  para documentar contrato de entrada/saída e decisões no próprio canvas.
