# Infra: Watchdog de fluxos críticos

**Objetivo:** Verificar a cada 30 min se os fluxos críticos continuam ativos e executando
com sucesso dentro do intervalo esperado. Pega tanto fluxo travado quanto fluxo
desativado sem querer.

**Nome do fluxo (convenção):** `🚧 [INFRA] Watchdog` (nasce em construção; promova para 🟢 quando validado)
**Tags:** `infra`, `monitoramento`

## Estrutura de nós

1. **Schedule Trigger** → `n8n-nodes-base.scheduleTrigger`
   ```json
   { "rule": { "interval": [ { "field": "minutes", "minutesInterval": 30 } ] } }
   ```
2. **Fluxos críticos** → `n8n-nodes-base.code` — a lista vive AQUI, no topo, fácil de editar:
   ```json
   { "jsCode": "return [\n  { json: { workflowId: '<id-existente>', nome: 'Backup GitHub', intervaloMaxMin: 1560 } },\n  { json: { workflowId: '<id-existente>', nome: 'Sync de pedidos', intervaloMaxMin: 45 } }\n];" }
   ```
3. **Última execução ok** → `n8n-nodes-base.httpRequest` (roda 1x por item da lista)
   - `GET https://n8n.exemplo.com.br/api/v1/executions?status=success&workflowId={{ $json.workflowId }}&limit=1`
   - Credencial `[Infra] n8n API` via `httpHeaderAuth`.
4. **Ativos agora** → `n8n-nodes-base.httpRequest`, `"executeOnce": true`
   - `GET https://n8n.exemplo.com.br/api/v1/workflows?active=true&limit=100`
   - Com 100+ fluxos ativos, use a mesma paginação por cursor do `backup-github.md`.
5. **Comparar** → `n8n-nodes-base.code` (uma vez para todos os itens)
   - Referencie os nós anteriores explícito — eles estão 2+ nós atrás (gotcha):
   ```json
   { "jsCode": "const criticos = $('Fluxos críticos').all();\nconst ultimas = $('Última execução ok').all();\nconst ativos = new Set($('Ativos agora').all().flatMap(i => i.json.data ?? []).map(w => w.id));\nconst agora = Date.now();\nconst problemas = [];\ncriticos.forEach((c, i) => {\n  const { workflowId, nome, intervaloMaxMin } = c.json;\n  const ult = ultimas[i]?.json?.data?.[0];\n  const fim = ult ? new Date(ult.stoppedAt ?? ult.startedAt).getTime() : 0;\n  if (!ativos.has(workflowId)) problemas.push(`${nome}: DESATIVADO`);\n  else if (agora - fim > intervaloMaxMin * 60000) problemas.push(`${nome}: sem sucesso há ${Math.round((agora - fim) / 60000)} min (máx ${intervaloMaxMin})`);\n});\nreturn [{ json: { problemas, texto: '⚠️ Watchdog:\\n' + problemas.join('\\n') } }];" }
   ```
6. **Tem problema?** → `n8n-nodes-base.if`
   ```json
   { "conditions": { "conditions": [ { "leftValue": "={{ $json.problemas.length }}", "rightValue": 0, "operator": { "type": "number", "operation": "gt" } } ] } }
   ```
7. **Alerta** (saída true) → e-mail ou zapGateway, mesmo padrão do `error-handler.md` (nós 3a/3b).

## Credenciais necessárias

| Nome sugerido | Tipo n8n | Campos a preencher | Para quê |
|---|---|---|---|
| `[Infra] n8n API` | `httpHeaderAuth` | Name: `X-N8N-API-KEY`, Value: chave da própria instância | executions + workflows |
| `[Infra] SMTP` ou `[Infra] WhatsApp` | ver `error-handler.md` | idem | canal do alerta |

## Parametrização

- **Lista de críticos** (nó 2): id, nome amigável e intervalo máximo em minutos de cada fluxo.
- Frequência do watchdog (30 min é o padrão; não desça de 10).
- Canal de alerta.

## Cuidados

- `intervaloMaxMin` com folga de ~2x sobre o intervalo real do fluxo vigiado — justo
  demais gera falso positivo a cada deploy ou pico de fila.
- O pareamento por índice no nó 5 depende de o nó 3 devolver exatamente 1 item por
  item de entrada (é o comportamento do HTTP Request). Não insira nó entre 2 e 3.
- NÃO coloque o próprio watchdog na lista de críticos dele mesmo.
- Quem vigia o watchdog? Aponte o `settings.errorWorkflow` DESTE fluxo para o
  Error Handler Global — se o watchdog quebrar, alguém fica sabendo.
- Fluxo com trigger só de webhook pode passar horas sem executar legitimamente:
  calibre o intervalo ou deixe fora da lista.
