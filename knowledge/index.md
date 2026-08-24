# Base de conhecimento do n8n-dev-team

Conhecimento de domínio injetado nos prompts dos agentes que precisam dele
(ver `knowledge` por agente em `lib/allowlists.mjs`). O `lib/run-agent.mjs` lê
estes arquivos e os anexa como seção `## CONHECIMENTO` no prompt — antes do
INPUT da tarefa (conhecimento = instrução confiável do repo; input = dado externo).

| Arquivo | Conteúdo | Quem recebe |
|---------|----------|-------------|
| `convencoes.md` | Convenção de nome/tag/emoji de status + credenciais `[Cliente] Serviço` | builder, documenter, analyst |
| `nodes/zap-gateway.md` | Ficha do community node `n8n-nodes-zap-gateway` (WhatsApp; o que substitui) | builder, analyst, fixer |
| `gotchas.md` | Armadilhas de build de workflows (PUT settings, webhookId, binário em fila…) | builder, fixer |
| `node-config.md` | Configuração correta dos nodes mais usados (parameters + pegadinhas) | builder |
| `expressions.md` | Sintaxe de expressões `={{ }}`, `$json`/`$('Nó')`/Luxon e erros clássicos | builder, fixer |
| `workflow-patterns.md` | Padrões arquiteturais (error workflow, idempotência, batching, fila) | builder, analyst |
| `validation-errors.md` | Erros de validação/execução → causa → correção mínima | fixer |
| `code-javascript.md` | Code node em JS (contrato de items, IDs de 19 dígitos, erro) | fixer |
| `code-python.md` | Code node em Python/Pyodide (limitações; quando não usar) | fixer |
| `infra/*.md` | Templates dos fluxos de infraestrutura do `setup-infra` (injetados por tarefa) | builder (via orquestrador) |

## Manter atualizado

`knowledge/.sources.json` rastreia o pacote npm e a versão (`2.1.3`) de cada
fonte. Para checar desatualização: compare a `version` ali com o `latest` do npm
(`npm view n8n-nodes-zap-gateway version`); se mudou, re-extraia a ficha do node
e atualize `fetched_at`.
