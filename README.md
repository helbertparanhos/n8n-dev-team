# n8n Dev Team

Time de **6 agentes especializados** de desenvolvimento n8n — cada um faz uma
coisa e eles se comunicam por um orquestrador. Reusa 100% do motor do
[claude-fixer](https://www.npmjs.com/package/claude-fixer) (edição + `strat-log v1`)
e as 51 tools do [n8n-pro-mcp](https://www.npmjs.com/package/n8n-pro-mcp).

> Repositório standalone de [Helbert Paranhos](https://helbertparanhos.com.br) para fins educacionais. Os motores
> (`claude-fixer` e `n8n-pro-mcp`) vêm do npm — nada aqui depende de infraestrutura
> interna: aponte o `.env` para a **sua** instância n8n.

## O time

```
                         ┌─────────────────────┐
   tarefa ──────────────▶│  lead-orchestrator  │  roteia + encadeia + dono do trace
                         └──────────┬──────────┘
        ┌───────────┬───────────┬───┴───────┬───────────┬─────────────┐
        ▼           ▼           ▼           ▼           ▼             ▼
    builder      tester       fixer       analyst    documenter   (memória)
   cria+deploy  lê execução  corrige/    segurança+  docs/notas/   save_client
                (read-only)  pausa/play  performance  tags         (Fase 2)
                             via claude-fixer (read-only)

   ── e, fora do alcance dos agentes, no código: ──────────────────────────────
   snapshot (undo)   ·   smoke (dispara o fluxo)   ·   teto de custo
```

| Agente | Responsabilidade | Tools (resumo) |
|--------|------------------|----------------|
| **lead-orchestrator** | Roteia a tarefa, encadeia agentes, é dono do trace. Não toca o n8n. | — (só recall de memória) |
| **builder** | Cria um workflow a partir de um spec **e** deploya. | `create/update/activate/clone_workflow`, `validate_workflow_json` |
| **tester** | Busca uma execução e diz se passou/por quê falhou. **Read-only.** | `get/list_execution(s)`, `summarize_execution_error`, `get_execution_stats` |
| **fixer** | Corrige/pausa/ativa **delegando a edição ao claude-fixer**. | `fix_n8n_workflow`, `apply_proposed_patch`, `de/activate_workflow` |
| **analyst** | Recomenda melhorias de **segurança** e **performance**. **Read-only.** | `generate_audit`, `get_workflow`, `get_execution_stats` |
| **documenter** | Docs, notas internas, **tags**, registro de cliente na memória e **nota no canvas** (sticky note). | tags + `save_client` (Fase 2) + `annotate` (escrita guardada) |

## Como roda

Cada agente é um **playbook** (`agents/<nome>.md`) executado por
`lib/run-agent.mjs`, que monta o prompt e roda `claude -p` com a **allowlist
daquele agente** (`lib/allowlists.mjs`) sob `--strict-mcp-config` — a mesma trava
de segurança do claude-fixer, generalizada por papel. O `lib/orchestrate.mjs`
roteia e encadeia (build-loop / improve-loop).

```js
import { createOrchestrator } from './lib/orchestrate.mjs';

const team = createOrchestrator({ autonomy: 'hybrid' });
const out = await team.run({
  intent: 'build',
  goal: 'Criar e validar o fluxo de captura de leads do cliente ACME',
  spec: { /* nós/conexões do workflow */ },
  name: 'ACME — Lead Capture',
  deploy: true,
  tags: ['lead-capture', 'acme'],
  clientRecord: { clientId: 'acme', clientName: 'ACME Ltda',
    prompt: '...', services: ['lead-capture'] },
});
// out: { status, traceId, summary, results: [...envelopes], costUsd }
```

## Autonomia (regra híbrida)

- **Baixo risco** (`null_ref`, `data_shape`, `expression`) → o fixer **auto-aplica**.
- **Estrutural ou segurança** → o fixer **propõe** e para no **portão humano**.
- Configurável: `autonomy: 'hybrid' | 'auto' | 'human-gate'`.

## O que o CÓDIGO faz (e nenhum agente pode fazer)

Três capacidades são perigosas demais para virar tool na mão de um LLM. Elas vivem
no orquestrador — determinísticas e guardadas, no mesmo espírito do `annotate` e
do `migrate-node`:

| Capacidade | Por que não é uma tool | Guard central |
|---|---|---|
| **Snapshot** ([lib/snapshot.mjs](lib/snapshot.mjs)) | O undo não pode depender de o LLM lembrar de chamá-lo | **Sem undo, não muta**: se o snapshot falha, o fixer/migrate nem roda |
| **Smoke** ([lib/smoke-run.mjs](lib/smoke-run.mjs)) | Disparar um fluxo é irreversível | Recusa disparar fluxo com nó que **envia de verdade** (WhatsApp/e-mail/HTTP POST) sem um humano autorizar |
| **Teto de custo** ([lib/budget.mjs](lib/budget.mjs)) | Um loop que não converge queima orçamento | A cadeia **para** antes do dispatch que estouraria o teto, devolvendo o que já produziu |
| **Portão de segredo** ([lib/guards.mjs](lib/guards.mjs)) | O playbook pede "sem segredo em nó", mas prompt não é garantia | Varre o fluxo **após** o build: token/chave inline → fluxo **desativado** + cadeia aborta |
| **Organize / Promote** ([lib/organize.mjs](lib/organize.mjs)) | Renomear e ativar produção são estruturais | O documenter só **propõe** o plano; aplicar (`--organize-apply`) e promover (`--promote`) é humano, com snapshot antes |
| **Credenciais-casca** ([lib/credentials.mjs](lib/credentials.mjs)) | Valor de segredo não pode passar por um LLM | Cria a credencial com **placeholders** (`[Cliente] Serviço`); qualquer valor vindo do input é descartado |

### Smoke — o que fecha o build-loop

O tester é **read-only por design** (sem `run_webhook`): ele *observa* execuções,
não as provoca. Num fluxo recém-criado não existe execução nenhuma — então o
tester devolvia `untested` e o build-loop nunca chegava a verificar coisa alguma.
O "criar e validar" só fechava se um humano disparasse o fluxo por fora.

Agora o **orquestrador** dispara (uma vez, com guards) e passa o `executionId` ao
tester. O tester continua read-only; quem tem o poder de disparar é o código.

```bash
# cria, dispara com este payload, testa a execução real e documenta:
npm run team -- --smoke '{"email":"lead@acme.com"}' \
  --task '{"intent":"build","spec":{...},"name":"ACME — Lead Capture"}'
```

Se o fluxo tiver um nó que **age no mundo real**, o smoke **recusa** e explica o
que dispararia. Autorizar é uma decisão humana explícita:

```bash
npm run team -- --smoke-force --smoke '{"telefone":"+5511..."}' --task '{...}'
```

> Depois que o fixer aplica uma correção, o orquestrador **re-dispara** — senão o
> tester reanalisaria a execução velha (a que falhou) e o loop nunca convergiria.

### Snapshot e rollback — o undo

Antes de **qualquer** escrita (fixer em modo `auto`, `migrate`), o orquestrador
salva o workflow em `.snapshots/<id>/` (fora do git). Os guards de integridade já
impediam uma escrita *corrompida*; o snapshot cobre o que eles não cobrem — uma
escrita **válida e errada** (o patch aplica, o fluxo piora).

```bash
npm run team -- --snapshots <WORKFLOW_ID>            # o que dá para restaurar
npm run team -- --rollback  <WORKFLOW_ID>            # volta ao mais recente
npm run team -- --rollback  <WORKFLOW_ID> --snapshot <SNAPSHOT_ID>
```

### Teto de custo e resiliência

```bash
npm run team -- --max-cost 1.50 --task '{"intent":"build",...}'
```

Um 429/5xx do Claude no meio da cadeia agora é **retentado** com backoff
(`AGENT_MAX_RETRIES`, default 2) em vez de matar o build inteiro — mas só erro
**transitório**: JSON inválido ou prompt ruim é determinístico, repetir só gastaria
dinheiro.

## Comunicação (strat-log v1)

Um `traceId` por tarefa; cada dispatch propaga `parentEventId`; o `eventId`
devolvido por um agente vira o `causationId` do passo seguinte. Reconstrua a
cadeia inteira com `getTrace(traceId)` do `strat-log.js` (vem no pacote `claude-fixer`).

## Nota no canvas (sticky note)

O documenter pode anotar **no próprio fluxo** sem ganhar `update_workflow` cru: ele
PRODUZ o conteúdo (`payload.stickyNote`) e o orquestrador escreve via
[lib/annotate.mjs](lib/annotate.mjs) de forma **determinística e guardada** —
restrita a nós `stickyNote` (recusa editar qualquer nó de lógica), com
sanitização de `settings` e verificação de integridade após o PUT. Dispare
passando `note` na tarefa (ex.: `--task '{"intent":"document","workflowId":"<ID>","note":true}'`).

## Convenção de nomes, tags e status

Todo fluxo segue **`<emoji> [ÁREA] Cliente — O que faz`** — a regra completa vive
em [knowledge/convencoes.md](knowledge/convencoes.md) (injetada em builder/
documenter/analyst) e a versão executável em [lib/naming.mjs](lib/naming.mjs):

- **🟢 produção** (ativo + tag `prod`) · **🟡 teste** (tag `teste`) ·
  **🔴 desativado** · **🚧 em construção**
- Tags controladas: status + área (`cs`/`vendas`/`conteudo`/`ia`/`infra`/`ops`) +
  `cliente/<slug>` + 1–2 livres.
- Ciclo: `🚧 → 🟡 → 🟢` — e a promoção é sempre humana.

```bash
npm run team -- --organize                           # inventário + plano (nada muda)
npm run team -- --organize-apply organize-plan.json  # aplica (humano; snapshot antes de rename)
npm run team -- --promote <ID> [--smoke '{...}']     # 🟡→🟢: renomeia, retagueia, ATIVA
```

> A API pública do n8n não expõe **pastas** — a organização programática é por
> tags + prefixo `[ÁREA]`, que filtram igual. Pastas na UI, se houver, são manuais.

## Setup de infra

`--task '{"intent":"setup-infra"}'` devolve o **menu**; com `flows`, o time
constrói cada fluxo a partir do template ([knowledge/infra/](knowledge/infra/))
injetado no prompt do builder:

| key | O que monta |
|-----|-------------|
| `error-handler` | Error Trigger → formata → alerta; vira o `errorWorkflow` de todos |
| `backup-github` | 1 commit/dia com todos os workflows (Git Data API; lista vazia não commita) |
| `watchdog` | Fluxos críticos rodaram quando deviam? Seguem ativos? Alerta se não |
| `prune-execucoes` | Apaga execuções com mais de N dias (guard de retenção) |
| `auditoria-semanal` | `POST /audit` da instância → resumo por risco → notificação |
| `relatorio-uso` | Ranking semanal de volume/falhas/duração por fluxo |

```bash
npm run team -- --task '{"intent":"setup-infra","flows":["error-handler","backup-github"]}'
```

Tudo nasce **🚧 inativo**, com as credenciais-casca criadas e a lista
"Credenciais a preencher" na doc — preencha no editor e promova com `--promote`.

## Credenciais sem segredo inline

O builder **nunca** coloca valor de credencial em nó (header, URL, body) — regra
de playbook **e** portão em código (o fluxo é varrido após o build; violação
desativa e aborta). Para credencial que não existe, o builder declara
`credentialsNeeded` e o orquestrador cria a **casca** com placeholders no padrão
`[Cliente] Serviço`; o documenter entrega a seção "Credenciais a preencher"
(tipo, nome exato, campos). Limite honesto: a API pública não **lista**
credenciais — referenciar uma existente por id continua vindo do humano ou da
memória de cliente.

## Conhecimento de domínio (community nodes)

`knowledge/*.md` é conhecimento injetado no prompt dos agentes que precisam dele
(ver `knowledge` em [lib/allowlists.mjs](lib/allowlists.mjs) e o mapa completo em
[knowledge/index.md](knowledge/index.md)). Além da ficha do
**`n8n-nodes-zap-gateway`** e dos gotchas, a v0.7.0 traz os packs: expressões,
configuração de nodes, padrões arquiteturais, erros de validação e Code node
JS/Python — cada agente recebe só o que usa (prompt enxuto).
`knowledge/.sources.json` rastreia a versão do pacote (2.1.3) para detectar
desatualização (`npm view n8n-nodes-zap-gateway version`).

- O **builder** prefere o nó `zapGateway` a um HTTP Request cru em envios WhatsApp.
- O **analyst** detecta HTTP Request/z-api e propõe a troca (eixo `maintainability`,
  campo `suggestedMigration`) — sempre para o portão humano.

## Substituir um nó (migração guardada)

`lib/migrate-node.mjs` troca um nó por outro de forma **determinística e guardada**:
allowlist de origem (`n8n-nodes-base.httpRequest`) → destino (`zapGateway`),
preservando `id`/`name`/posição/**conexões**, com validação estrutural offline,
sanitização de `settings` e guards de integridade/`active`/segredo (em
[lib/guards.mjs](lib/guards.mjs)). Por ser **estrutural**, só roda por comando
humano explícito — o analyst apenas propõe:

```bash
# 1) analyst propõe (vem no resultado do improve, eixo maintainability):
npm run team -- --task '{"intent":"improve","workflowId":"<ID>"}'
# 2) humano aplica a troca proposta:
npm run team -- --migrate '{"workflowId":"<ID>","targetNodeName":"Enviar WhatsApp",
  "newNode":{"type":"n8n-nodes-zap-gateway.zapGateway","parameters":{...},
  "credentials":{"zapGatewayApi":{"id":"<id>"}}}}'
```

## Memória (plugável — Fase 2)

`lib/memory.mjs` é um **adaptador fino** sobre o `strat-log`: o registro do
cliente (prompt + serviços) é gravado como evento `client.recorded` no mesmo
`strat-events.jsonl`, e a API local espelha as tools do futuro MCP `strat-memory`
(`saveClient`→`save_client`, `queryEvents`→`query_events`, etc.). O orquestrador
faz **recall** do cliente antes de planejar (`team.run({ clientId: 'acme', ... })`)
e **persiste** após o documenter. Quando o MCP definitivo nascer, troca-se a
chamada local por `mcp__strat-memory__*` sem mudar o formato. Detalhes em
[MEMORY.md](MEMORY.md).

## Setup

```bash
npm install            # traz o claude-fixer (strat-log.js) do npm
cp .env.example .env   # preencha N8N_API_URL / N8N_API_KEY da SUA instância
npm test               # testes (runner mockado, não chama o n8n)
npm run validate:allowlists
```

> Pré-requisitos: Node 18+, o Claude Code CLI instalado
> (`npm i -g @anthropic-ai/claude-code`) e uma instância n8n com API key.
> Os MCPs `n8n-pro-mcp` e `claude-fixer` são consumidos via `npx`, já pinados
> em `.mcp.json` — não precisa instalar nada além do `npm install`.

## Rodar (CLI)

`scripts/run.mjs` (`npm run team`) carrega o `.env` automaticamente e roda uma
tarefa pelo orquestrador **ou** um agente isolado:

```bash
# um agente isolado (read-only se o agente for read-only)
npm run team -- --agent analyst --workflow <WORKFLOW_ID>
npm run team -- --agent tester  --workflow <WORKFLOW_ID>

# tarefa completa pelo orquestrador (pode mutar o n8n conforme o intent)
npm run team -- --task '{"intent":"analyze","workflowId":"<ID>"}'
npm run team -- --autonomy human-gate --task '{"intent":"improve","workflowId":"<ID>"}'

# build validado de verdade (dispara o fluxo para o tester ter execução real)
npm run team -- --smoke '{"email":"lead@acme.com"}' --max-cost 1.50 \
  --task '{"intent":"build","spec":{...},"name":"ACME — Lead Capture"}'

# undo
npm run team -- --snapshots <ID>          # lista os snapshots salvos
npm run team -- --rollback  <ID>          # restaura o mais recente

# operação
npm run team -- --report [--days 7]       # uso/custo por agente (lê o strat-events.jsonl)
```
Imprime o envelope/resultado + o trace (`getTrace`) do `strat-events.jsonl`.

### Modelo por agente

Cada agente roda num modelo pinado (`lib/allowlists.mjs`): `sonnet` para
builder/fixer/analyst, `haiku` para tester/documenter/lead. Override global com
`AGENT_MODEL` no `.env` (ex.: `AGENT_MODEL=opus`).

## Fases

- **Fase 1 (atual):** roster + allowlists + orquestrador.
- **Fase 2:** `strat-memory` — MCP de memória/runbook compartilhado.
- **Fase 3:** serviço headless (Agent SDK) carregando estes mesmos `agents/*.md`.

---

**Helbert Paranhos / Strat Academy**
