# Padrões de arquitetura de workflows n8n

Esqueletos que o time usa ao montar workflows. Escolha o padrão ANTES de criar
nós — retrofit de idempotência/erro num fluxo pronto custa o dobro.

## Espinha dorsal padrão

`trigger → validação de entrada → roteamento → processamento → saída/resposta`

- **Valide logo depois do trigger** (IF ou Code): campos obrigatórios presentes?
  formato ok? Entrada inválida sai por um branch de descarte/log — nunca deixe
  payload ruim atravessar o fluxo para estourar 5 nós depois.
- **Roteie com Switch** quando há 3+ caminhos (tipo de evento, status); IF para
  binário. Nomeie as saídas (`outputKey`) para o JSON ficar legível.
- **Um nó = uma responsabilidade.** Fluxo de 40 nós fazendo tudo é sinal de que
  faltou sub-workflow.

## Error workflow global

- Crie um workflow com **Error Trigger** (`n8n-nodes-base.errorTrigger`) que
  notifica/loga; nos demais, aponte `"settings": { "errorWorkflow": "<id>" }`.
- O Error Trigger recebe `execution.id`, `execution.url`, o erro e
  `workflow.name` — dá para montar alerta com link direto da execução.
- Error workflow não dispara em execução manual — teste com o trigger real.

## Idempotência / dedupe

- Antes de inserir/criar, **cheque se já existe** (chave natural: e-mail, id
  externo). Padrão: buscar → IF "já existe?" → só o branch vazio insere.
- Marca d'água em banco: guarde `last_processed_at`/último id numa tabela,
  filtre a busca por "> marca" e atualize a marca **depois** do processamento OK
  (atualizar antes = perder itens em caso de falha no meio).
- Webhooks reentregam: dedupe pelo id do evento antes de processar.

## Retry e rate limit (429)

- HTTP Request: `retryOnFail: true` + `maxTries` + `waitBetweenTries` (nível do
  nó) resolve falha transiente sem nó extra.
- 429 com janela longa: loop com **Wait** (30–60s) antes de repetir, ou
  `batchSize` menor. Prevenir com batching > reagir com retry.

## Batching / loop

- `splitInBatches` ("Loop Over Items"): saída **0 = done**, saída **1 = loop**
  (v3) — o corpo do loop sai da 1 e o último nó do corpo liga **de volta** na
  entrada do próprio splitInBatches; done segue o fluxo.
- Operação cara (API externa, LLM) sempre em lote pequeno, com Wait entre lotes.

## Sub-workflows (Execute Workflow)

- Lógica repetida em 2+ fluxos → sub-workflow começando com **Execute Workflow
  Trigger**; chame via Execute Workflow passando só o payload necessário.
- Contrato explícito: documente numa Sticky Note o shape de entrada e de saída.
- `settings.callerPolicy` do sub controla quem pode chamá-lo.

## Fila / desacoplamento

- Webhook de entrada responde rápido (`responseMode: "onReceived"` → 200
  imediato) e o processamento pesado segue depois; quem chamou não espera.
- Precisa devolver resultado? `responseMode: "responseNode"` + Respond to
  Webhook — mas aí o caller espera o fluxo inteiro; mantenha esse caminho curto.
- Processamento realmente longo: grave o job num banco e um Schedule Trigger
  consome a fila — sobrevive a restart e ganha retry de graça.

## Paginação de APIs

- Loop: HTTP Request → IF "tem próxima página?" (cursor/`next`/`len == pageSize`)
  → volta com o cursor; acumule num Code node ou processe página a página.
- Condição de parada **dupla** (sem cursor OU página vazia) — cursor que nunca
  zera = loop infinito até o timeout da execução.

## Sync: buscar → comparar → agir só no delta

- Busque o estado atual do destino, compare com a origem por chave única e aja
  só em quem mudou: cria os novos, atualiza os diferentes, ignora o resto.
- Nunca "apaga tudo e recria": destrói ids, dispara webhooks alheios e não é
  idempotente. Delta vazio = execução sem efeito — e é assim que deve ser.
