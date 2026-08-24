# Erros de validação e execução — diagnóstico rápido

Formato: **erro → causa provável → correção mínima**. Corrija o mínimo que
resolve; não reescreva o workflow por causa de uma mensagem.

- **"Expected item but received array" / saída inválida do Code node** →
  contrato de items errado. Todo nó devolve `[{ json: {...} }, ...]`; no Code em
  modo por item, devolva UM objeto `{ json: {...} }`, sem array.

- **"Cannot read property 'x' of undefined"** → caminho inexistente no payload
  (campo opcional, branch que não trouxe o dado). Guard na expressão:
  `$json.cliente?.email ?? ''`; no Code: `if (!item.json.cliente) ...`.

- **Nó órfão / "node not connected"** → nó fora de `connections`. Ligue-o ou
  remova; `connections` referenciam nós por **name**, e Sticky Note é a única
  exceção legítima de nó solto.

- **Nome de nó duplicado** → dois nós com o mesmo `name` invalidam o workflow e
  bagunçam as connections. Renomeie um deles E atualize `connections` + toda
  expressão `$('Nome')` que apontava para ele.

- **"Credentials not found" / credencial ausente** → o bloco `credentials` do nó
  aponta para id inexistente ou não foi enviado. Referencie credencial por **id
  existente** na instância (liste antes de montar o nó); nunca invente id nem
  crie credencial com segredo chumbado.

- **"Workflow could not be activated"** → trigger de produção inválido: fluxo só
  com Manual Trigger (não ativa), `path` de webhook duplicado com outro fluxo
  ativo, ou trigger com parâmetro obrigatório faltando. Corrija o trigger; path
  colidindo, troque o `path`.

- **401/403 da API externa** → credencial expirada ou sem permissão. NÃO é bug
  do workflow: reporte para um humano trocar/reautorizar a credencial. Atenção:
  403 pode ser permissão do **recurso** (conta sem acesso àquela pasta/objeto),
  não do token — a correção é grant de acesso, não credencial nova.

- **404 no webhook de produção ("not registered")** → uma de três: workflow
  inativo; URL errada (`/webhook-test/` é só com o editor escutando; produção é
  `/webhook/`); ou nó webhook criado **sem `webhookId`** no nível do nó (ver
  gotchas.md). Ative, ajuste a URL ou recrie o nó com `webhookId`.

- **"JSON parameter needs to be valid JSON"** → `jsonBody` montado por
  concatenação quebrou com aspas/quebra de linha vindas do dado. Reescreva como
  `"={{ JSON.stringify({ ... }) }}"` — nunca interpole string dentro de JSON à mão.

- **"Can't get data for expression" / paired item ausente** → `$('Nó').item`
  depois de Merge/agregação, onde o pareamento de item se perdeu. Troque para
  `$('Nó').first()` ou capture o dado antes da agregação.

- **429 Too Many Requests** → rate limit do serviço. `retryOnFail` +
  `waitBetweenTries` maior no HTTP Request; se persistir, `batchSize` menor no
  splitInBatches e um Wait entre lotes.

- **Timeout de execução** → o fluxo estourou `settings.executionTimeout` (ou o
  limite da instância). Reduza o lote, desacople (webhook responde rápido,
  Schedule consome a fila) e só aumente `options.timeout` do HTTP se o serviço
  de destino for lento de verdade.

- **"Unrecognized node type"** → community node não instalado na instância ou
  `type` digitado errado (`n8n-nodes-base.htttpRequest`). Confira o `type`
  exato; instalar pacote na instância é decisão humana, não do builder.

Regra geral de triagem: erro de **estrutura** (nome, conexão, tipo, contrato de
items) o time corrige sozinho; erro de **acesso** (credencial, permissão,
pacote ausente) escala para humano com o diagnóstico pronto.
