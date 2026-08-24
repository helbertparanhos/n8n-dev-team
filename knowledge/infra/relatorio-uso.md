# Infra: Relatório semanal de uso

**Objetivo:** Agregar 1x/semana as execuções da instância por workflow (volume, sucesso,
falha, duração média) e mandar o ranking no canal de alerta. Visibilidade de custo e
saúde sem abrir o editor.

**Nome do fluxo (convenção):** `🚧 [INFRA] Relatório de uso` (nasce em construção; promova para 🟢 quando validado)
**Tags:** `infra`, `relatorio`

## Estrutura de nós

1. **Schedule Trigger** → `n8n-nodes-base.scheduleTrigger` (segunda, 08:00)
   ```json
   { "rule": { "interval": [ { "field": "weeks", "weeksInterval": 1, "triggerAtDay": [ 1 ], "triggerAtHour": 8 } ] } }
   ```
2. **Listar execuções** → `n8n-nodes-base.httpRequest`
   - `GET https://n8n.exemplo.com.br/api/v1/executions?limit=100`, credencial `[Infra] n8n API`.
   - Mesma paginação por cursor do `backup-github.md`, com teto de páginas
     (`limitPagesFetched: true`, `maxRequests: 30`).
   - **A API não filtra por data** — o corte dos 7 dias é no Code node.
3. **Nomes dos fluxos** → `n8n-nodes-base.httpRequest`, `"executeOnce": true`
   - `GET https://n8n.exemplo.com.br/api/v1/workflows?limit=100` (paginado igual) —
     a lista de execuções traz `workflowId`, não o nome; o mapa id→nome vem daqui.
4. **Agregar e rankear** → `n8n-nodes-base.code` (uma vez para todos os itens)
   - Referencie os nós anteriores explícito (gotcha dos 2+ nós atrás):
   ```json
   { "jsCode": "const corte = Date.now() - 7 * 86400000;\nconst execs = $('Listar execuções').all().flatMap(i => i.json.data ?? [])\n  .filter(e => new Date(e.startedAt).getTime() >= corte);\nconst nomes = {};\n$('Nomes dos fluxos').all().flatMap(i => i.json.data ?? []).forEach(w => { nomes[w.id] = w.name; });\nconst porWf = {};\nfor (const e of execs) {\n  const w = porWf[e.workflowId] ??= { nome: nomes[e.workflowId] ?? e.workflowId, total: 0, sucesso: 0, falha: 0, somaMs: 0, comDuracao: 0 };\n  w.total++;\n  if (e.status === 'success') w.sucesso++;\n  if (e.status === 'error') w.falha++;\n  if (e.stoppedAt) { w.somaMs += new Date(e.stoppedAt) - new Date(e.startedAt); w.comDuracao++; }\n}\nconst lista = Object.values(porWf).map(w => ({ ...w, mediaSeg: w.comDuracao ? Math.round(w.somaMs / w.comDuracao / 1000) : null }));\nconst linha = w => `• ${w.nome}: ${w.total} exec, ${w.falha} falhas, média ${w.mediaSeg ?? '?'}s`;\nconst topVolume = [...lista].sort((a, b) => b.total - a.total).slice(0, 5);\nconst topFalhas = lista.filter(w => w.falha > 0).sort((a, b) => b.falha - a.falha).slice(0, 5);\nconst texto = [\n  `📊 Semana: ${execs.length} execuções em ${lista.length} workflows`,\n  '', 'Top volume:', ...topVolume.map(linha),\n  '', topFalhas.length ? 'Top falhas:' : 'Sem falhas na semana 🎉', ...topFalhas.map(linha)\n].join('\\n');\nreturn [{ json: { assunto: '[n8n] Relatório semanal de uso', texto } }];" }
   ```
5. **Notificar** → e-mail ou zapGateway, mesmo padrão do `error-handler.md` (nós 3a/3b).

## Credenciais necessárias

| Nome sugerido | Tipo n8n | Campos a preencher | Para quê |
|---|---|---|---|
| `[Infra] n8n API` | `httpHeaderAuth` | Name: `X-N8N-API-KEY`, Value: chave da própria instância | executions + workflows |
| `[Infra] SMTP` ou `[Infra] WhatsApp` | ver `error-handler.md` | idem | canal do relatório |

## Parametrização

- Janela do relatório (7 dias) e dia/hora do disparo.
- Teto de páginas (`maxRequests`): 30 páginas ≈ 3000 execuções; suba se a instância
  gira mais que isso por semana.
- Tamanho dos rankings (top 5) e canal de notificação.

## Cuidados

- Se o teto de páginas cortar antes de cobrir os 7 dias, o relatório sai INCOMPLETO
  sem avisar — a lista vem da mais recente para trás. Cheque: se a execução mais
  antiga retornada ainda estiver dentro da janela, aumente o `maxRequests` e diga
  isso no próprio texto do relatório.
- Este fluxo conta a si mesmo e aos demais de infra — normal aparecerem no ranking
  de volume. Se poluir, filtre por prefixo `[INFRA]` no nome dentro do Code node.
- Duração média ignora execuções sem `stoppedAt` (em andamento/travadas) — é média
  do que terminou, não do que existe.
- Só leitura na API: este fluxo não altera nada; ainda assim, credencial por id
  (`<id-existente>`), nunca chave no nó.
