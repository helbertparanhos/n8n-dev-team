# Base de conhecimento do n8n-dev-team

Conhecimento de domínio injetado nos prompts dos agentes que precisam dele
(ver `knowledge` por agente em `lib/allowlists.mjs`). O `lib/run-agent.mjs` lê
estes arquivos e os anexa como seção `## CONHECIMENTO` no prompt — antes do
INPUT da tarefa (conhecimento = instrução confiável do repo; input = dado externo).

| Arquivo | Conteúdo | Quem recebe |
|---------|----------|-------------|
| `nodes/zap-gateway.md` | Ficha do community node `n8n-nodes-zap-gateway` (WhatsApp; o que substitui) | builder, analyst, fixer |
| `gotchas.md` | Armadilhas de build de workflows (PUT settings, HTTP body, splitInBatches…) | builder, fixer |

## Manter atualizado

`knowledge/.sources.json` rastreia o pacote npm e a versão (`2.1.3`) de cada
fonte. Para checar desatualização: compare a `version` ali com o `latest` do npm
(`npm view n8n-nodes-zap-gateway version`); se mudou, re-extraia a ficha do node
e atualize `fetched_at`.
