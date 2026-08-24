# Infra: Auditoria de segurança semanal

**Objetivo:** Rodar 1x/semana o security audit nativo do n8n (credenciais sem uso,
nós de risco, configurações da instância) e entregar o resumo no canal de alerta,
sem ninguém precisar lembrar de abrir o editor.

**Nome do fluxo (convenção):** `🚧 [INFRA] Auditoria semanal` (nasce em construção; promova para 🟢 quando validado)
**Tags:** `infra`, `seguranca`

## Estrutura de nós

1. **Schedule Trigger** → `n8n-nodes-base.scheduleTrigger` (segunda, 07:00)
   ```json
   { "rule": { "interval": [ { "field": "weeks", "weeksInterval": 1, "triggerAtDay": [ 1 ], "triggerAtHour": 7 } ] } }
   ```
2. **Gerar audit** → `n8n-nodes-base.httpRequest`
   - `POST https://n8n.exemplo.com.br/api/v1/audit`, credencial `[Infra] n8n API`
     (`authentication: "genericCredentialType"`, `genericAuthType: "httpHeaderAuth"`).
   - Corpo é opcional, mas se enviar, lembre o gotcha do corpo vazio — `specifyBody: "json"`:
   ```json
   { "jsonBody": "={{ JSON.stringify({ additionalOptions: { daysAbandonedWorkflow: 90 } }) }}" }
   ```
3. **Resumir por categoria** → `n8n-nodes-base.code`
   - A resposta traz um relatório por categoria de risco (ex.: `Credentials Risk Report`,
     `Nodes Risk Report`, `Instance Risk Report`, `Database Risk Report`,
     `Filesystem Risk Report`), cada um com `risk` e `sections[]`. Categoria sem achado
     pode simplesmente não vir — trate defensivo:
   ```json
   { "jsCode": "const rel = $json;\nconst linhas = Object.values(rel)\n  .filter(cat => cat && cat.sections)\n  .map(cat => {\n    const apontamentos = cat.sections.reduce((n, s) => n + (s.location?.length ?? 0), 0);\n    return `• ${cat.risk}: ${cat.sections.length} seções, ${apontamentos} apontamentos`;\n  });\nreturn [{ json: {\n  assunto: '[n8n] Auditoria semanal',\n  texto: linhas.length ? '🔒 Audit da semana:\\n' + linhas.join('\\n') : '🔒 Audit limpo — nenhum apontamento.'\n} }];" }
   ```
4. **Notificar** → e-mail ou zapGateway, mesmo padrão do `error-handler.md` (nós 3a/3b).

## Credenciais necessárias

| Nome sugerido | Tipo n8n | Campos a preencher | Para quê |
|---|---|---|---|
| `[Infra] n8n API` | `httpHeaderAuth` | Name: `X-N8N-API-KEY`, Value: chave da própria instância | gerar o audit |
| `[Infra] SMTP` ou `[Infra] WhatsApp` | ver `error-handler.md` | idem | canal do resumo |

## Parametrização

- Dia/hora do disparo (padrão: segunda 07:00).
- `daysAbandonedWorkflow`: a partir de quantos dias sem execução um fluxo conta como
  abandonado no relatório (padrão sugerido: 90).
- Canal de notificação e nível de detalhe do resumo (só contagem vs. listar os títulos
  das seções).

## Cuidados

- O audit LÊ, não corrige nada — o fluxo é seguro de rodar, mas o resumo só vale se
  alguém agir em cima. Combine quem trata os apontamentos.
- O formato da resposta pode variar entre versões do n8n; por isso o Code node itera
  sobre o que vier em vez de fixar as chaves. Se mudar muito, ajuste o resumo, não
  o fluxo.
- Resumo por WhatsApp/e-mail NÃO deve colar o relatório bruto: ele cita nomes de
  credenciais e workflows internos. Mande contagens; o detalhe se olha na instância.
- O mesmo audit existe sob demanda via tool `generate_audit` do MCP — este fluxo só
  garante a cadência semanal.
