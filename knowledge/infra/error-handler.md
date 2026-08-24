# Infra: Error Handler Global

**Objetivo:** Fluxo único que recebe toda falha de execução da instância e dispara um
alerta formatado. Sem ele, workflow quebrado morre em silêncio.

**Nome do fluxo (convenção):** `🚧 [INFRA] Error Handler Global` (nasce em construção; promova para 🟢 quando validado)
**Tags:** `infra`, `alerta`

## Estrutura de nós

1. **Error Trigger** → `n8n-nodes-base.errorTrigger`
   - Sem parâmetros. É este trigger que torna o fluxo elegível como `errorWorkflow` dos demais.
2. **Formatar erro** → `n8n-nodes-base.code`
   - Tudo que precisa já chega no payload do trigger — não busque nada na API:

   ```json
   {
     "jsCode": "const e = $json;\nconst base = 'https://n8n.exemplo.com.br';\nconst url = e.execution?.url ?? `${base}/workflow/${e.workflow?.id}/executions/${e.execution?.id}`;\nreturn [{ json: {\n  assunto: `[n8n] Falha: ${e.workflow?.name ?? 'workflow desconhecido'}`,\n  texto: [\n    `Workflow: ${e.workflow?.name} (${e.workflow?.id})`,\n    `Nó que falhou: ${e.execution?.lastNodeExecuted ?? 'desconhecido'}`,\n    `Erro: ${e.execution?.error?.message ?? 'sem mensagem'}`,\n    `Execução: ${url}`\n  ].join('\\n')\n} }];"
   }
   ```
3. **Notificação** — documente os DOIS ramos; o operador liga o que usa:
   - **3a. E-mail** → `n8n-nodes-base.emailSend`
     ```json
     {
       "fromEmail": "n8n@exemplo.com.br",
       "toEmail": "ops@exemplo.com.br",
       "subject": "={{ $json.assunto }}",
       "text": "={{ $json.texto }}"
     }
     ```
     No nível do nó: `"credentials": { "smtp": { "id": "<id-existente>", "name": "[Infra] SMTP" } }`.
   - **3b. WhatsApp** → `n8n-nodes-zap-gateway.zapGateway`
     - Operação de envio de texto: destino (número ou id de grupo) + `message: "={{ $json.texto }}"`.
     - É community node: confirme os nomes exatos dos parâmetros na instância antes de montar.
     - No nível do nó: `"credentials": { "zapGatewayApi": { "id": "<id-existente>", "name": "[Infra] WhatsApp" } }`.

## Credenciais necessárias

| Nome sugerido | Tipo n8n | Campos a preencher | Para quê |
|---|---|---|---|
| `[Infra] SMTP` | `smtp` | host, porta, usuário, senha | ramo de e-mail |
| `[Infra] WhatsApp` | credencial do nó zapGateway | URL do gateway + token | ramo de WhatsApp |

## Parametrização

- **Canal:** deixe conectado só o ramo que a operação usa (ou os dois).
- **Destinatários:** `toEmail` / destino do WhatsApp.
- **Base URL** do fallback da URL de execução (`https://n8n.exemplo.com.br`).

## Pós-criação (obrigatório)

Cada workflow da instância deve apontar para este fluxo:

```json
{ "settings": { "errorWorkflow": "<id deste fluxo>" } }
```

Via API é `PUT /api/v1/workflows/{id}` — e vale o gotcha do PUT: envie só
`{ name, nodes, connections, settings }`, com `settings` restrito aos campos do
schema público. Campo extra (ex.: `availableInMCP`) derruba o PUT.

## Cuidados

- NUNCA aponte o `errorWorkflow` deste próprio fluxo para ele mesmo — loop de erro.
- O Error Trigger só dispara em execução de produção (trigger real). Teste provocando
  erro num fluxo ativo, não com Manual Trigger.
- Nenhum segredo em nó: credencial sempre referenciada por id (`<id-existente>`).
- Mantenha o fluxo curto e burro: quanto mais nós aqui, maior a chance de o próprio
  alerta falhar — e falha do error handler não gera alerta de lugar nenhum.
