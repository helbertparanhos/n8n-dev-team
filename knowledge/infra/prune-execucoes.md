# Infra: Limpeza de execuções antigas

**Objetivo:** Apagar 1x/dia as execuções com mais de N dias, mantendo o banco da
instância enxuto sem perder o histórico recente de debug.

**Nome do fluxo (convenção):** `🚧 [INFRA] Prune de execuções` (nasce em construção; promova para 🟢 quando validado)
**Tags:** `infra`, `limpeza`

## Estrutura de nós

1. **Schedule Trigger** → `n8n-nodes-base.scheduleTrigger`
   ```json
   { "rule": { "interval": [ { "field": "cronExpression", "expression": "0 4 * * *" } ] } }
   ```
2. **Parâmetros** → `n8n-nodes-base.code` — no topo, fácil de editar:
   ```json
   { "jsCode": "return [{ json: { diasRetencao: 30, maxPaginas: 20 } }];" }
   ```
3. **Listar execuções** → `n8n-nodes-base.httpRequest`
   - `GET https://n8n.exemplo.com.br/api/v1/executions?limit=100`, credencial `[Infra] n8n API`.
   - Mesma paginação por cursor do `backup-github.md`, MAIS o teto de páginas
     (`options.pagination.pagination.limitPagesFetched: true`, `maxRequests: 20`) —
     instância cheia de execuções não cabe numa rodada; o resto sai amanhã.
   - **A API não filtra por data** — o corte é no Code node seguinte.
4. **Filtrar antigas** → `n8n-nodes-base.code` (uma vez para todos os itens)
   ```json
   { "jsCode": "const dias = $('Parâmetros').first().json.diasRetencao;\nconst corte = Date.now() - dias * 86400000;\nconst execs = $input.all().flatMap(i => i.json.data ?? []);\nreturn execs\n  .filter(e => e.status !== 'running' && new Date(e.startedAt).getTime() < corte)\n  .map(e => ({ json: { id: e.id, startedAt: e.startedAt } }));" }
   ```
   - Se nada passar no filtro, sai `[]` e o loop simplesmente não roda.
5. **Loop** → `n8n-nodes-base.splitInBatches`, `{ "batchSize": 20 }`
   - **Gotcha do v3: saída 0 = done, saída 1 = loop.** Confira as conexões.
6. **Apagar execução** → `n8n-nodes-base.httpRequest` (saída *loop*)
   - `DELETE https://n8n.exemplo.com.br/api/v1/executions/{{ $json.id }}`
   - A saída deste nó volta para a ENTRADA do **Loop** (fecha o ciclo).
7. **Resumo** → `n8n-nodes-base.code` (saída *done*)
   ```json
   { "jsCode": "const n = $('Filtrar antigas').all().length;\nreturn [{ json: { texto: `🧹 Prune: ${n} execuções apagadas (retenção ${$('Parâmetros').first().json.diasRetencao} dias).` } }];" }
   ```
8. **Notificar** (opcional) → e-mail ou zapGateway, mesmo padrão do `error-handler.md`.

## Credenciais necessárias

| Nome sugerido | Tipo n8n | Campos a preencher | Para quê |
|---|---|---|---|
| `[Infra] n8n API` | `httpHeaderAuth` | Name: `X-N8N-API-KEY`, Value: chave da própria instância | listar e apagar execuções |

## Parametrização

- `diasRetencao` (nó 2): padrão 30. É a ÚNICA proteção contra apagar coisa recente.
- `maxPaginas`/`maxRequests`: teto por rodada (20 páginas ≈ 2000 execuções/dia).
- `batchSize` do loop e canal da notificação de resumo.

## Cuidados

- **NUNCA apagar execução com menos de N dias.** O filtro do nó 4 é o guard — não
  inverta a comparação, não remova o `status !== 'running'`.
- DELETE é irreversível. Valide primeiro com o DELETE desconectado, olhando quantos
  itens o nó 4 devolve e se as datas fazem sentido.
- Alternativa sem workflow, quando se tem acesso ao servidor — env vars da instância:
  ```
  EXECUTIONS_DATA_PRUNE=true
  EXECUTIONS_DATA_MAX_AGE=720   # horas (30 dias)
  ```
  Resolve na raiz; este fluxo existe para quem só tem a API.
- Existe também a tool `prune_executions` do MCP para limpeza sob demanda.
