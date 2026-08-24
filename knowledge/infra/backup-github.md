# Infra: Backup GitHub

**Objetivo:** Exportar todos os workflows da instância 1x/dia e gravar num repositório
GitHub como UM commit por dia, via Git Data API (blobs → tree → commit → ref).

**Nome do fluxo (convenção):** `🚧 [INFRA] Backup GitHub` (nasce em construção; promova para 🟢 quando validado)
**Tags:** `infra`, `backup`

## Estrutura de nós

1. **Schedule Trigger** → `n8n-nodes-base.scheduleTrigger`
   ```json
   { "rule": { "interval": [ { "field": "cronExpression", "expression": "0 3 * * *" } ] } }
   ```
2. **Listar workflows** → `n8n-nodes-base.httpRequest`
   - `GET https://n8n.exemplo.com.br/api/v1/workflows?limit=100` com
     `authentication: "genericCredentialType"`, `genericAuthType: "httpHeaderAuth"` e a
     credencial `[Infra] n8n API` (a instância chamando a PRÓPRIA API).
   - Paginação embutida do nó (a API pagina por cursor):
   ```json
   { "options": { "pagination": { "pagination": {
     "paginationMode": "updateAParameterInEachRequest",
     "parameters": { "parameters": [ { "type": "qs", "name": "cursor", "value": "={{ $response.body.nextCursor }}" } ] },
     "paginationCompleteWhen": "other",
     "completeExpression": "={{ !$response.body.nextCursor }}" } } } }
   ```
3. **Ref atual** → `n8n-nodes-base.httpRequest` com `"executeOnce": true` no nível do nó
   - `GET https://api.github.com/repos/acme/n8n-backups/git/ref/heads/main` → `object.sha` = commit pai.
   - Credencial `[Infra] GitHub PAT`; header extra `Accept: application/vnd.github+json`.
4. **Commit pai** → `n8n-nodes-base.httpRequest`, `executeOnce: true`
   - `GET .../git/commits/{{ $json.object.sha }}` → `tree.sha` = `base_tree`.
5. **Preparar arquivos** → `n8n-nodes-base.code` (uma vez para todos os itens)
   - Junta as páginas de `$('Listar workflows').all()` (cada item tem `json.data[]`).
   - **Guard:** `if (workflows.length === 0) throw new Error('Lista vazia — abortando backup');`
   - Sai um item por workflow:
     `{ path: 'workflows/' + wf.id + '__' + slug(wf.name) + '.json', conteudo: JSON.stringify(wf, null, 2) }`.
6. **Criar blob** → `n8n-nodes-base.httpRequest` (roda 1x por item, um blob por arquivo)
   - `POST .../git/blobs` com `specifyBody: "json"` (gotcha do corpo vazio):
   ```json
   { "jsonBody": "={{ JSON.stringify({ content: $json.conteudo, encoding: 'utf-8' }) }}" }
   ```
7. **Montar tree** → `n8n-nodes-base.code`
   - Zipa `$input.all()` (shas dos blobs) com `$('Preparar arquivos').all()` (paths) por índice.
   - Sai UM item: `{ base_tree: $('Commit pai').first().json.tree.sha, tree: [ { path, mode: '100644', type: 'blob', sha } ] }`.
8. **Criar tree** → `POST .../git/trees`,
   `jsonBody: "={{ JSON.stringify({ base_tree: $json.base_tree, tree: $json.tree }) }}"`.
9. **Criar commit** → `POST .../git/commits`,
   `jsonBody: "={{ JSON.stringify({ message: 'backup ' + $now.toFormat('yyyy-MM-dd'), tree: $json.sha, parents: [ $('Ref atual').first().json.object.sha ] }) }}"`.
10. **Atualizar ref** → `PATCH .../git/refs/heads/main`,
    `jsonBody: "={{ JSON.stringify({ sha: $json.sha, force: false }) }}"`.
11. **Notificar resumo** (opcional) → e-mail ou zapGateway, mesmo padrão do `error-handler.md` (nós 3a/3b).

## Credenciais necessárias

| Nome sugerido | Tipo n8n | Campos a preencher | Para quê |
|---|---|---|---|
| `[Infra] n8n API` | `httpHeaderAuth` | Name: `X-N8N-API-KEY`, Value: chave de API da própria instância | listar os workflows |
| `[Infra] GitHub PAT` | `httpHeaderAuth` | Name: `Authorization`, Value: `Bearer <PAT com escopo repo>` | Git Data API |

## Parametrização

- Owner/repo (`acme/n8n-backups`) e branch (`main`).
- Horário do cron (madrugada, fora do pico).
- Pasta de destino no repo (`workflows/`).

## Cuidados

- **Se a lista vier vazia ou a API falhar no meio, NÃO commitar.** Um dia só-deleção
  provavelmente é bug, não realidade. O guard do nó 5 cobre a lista vazia; para o resto,
  NÃO ligue `continueOnFail`/`onError: continue` em nenhum HTTP Request — a falha deve
  parar o fluxo antes do PATCH da ref.
- A ordem importa: blobs → tree → commit → ref. O PATCH da ref é o único passo que muda
  o repo; tudo antes dele é inofensivo se abortar no meio.
- `executeOnce: true` nos nós 3 e 4 — sem isso eles rodam uma vez POR PÁGINA de workflows.
- Nada de PAT ou chave em nó: só por credencial (`<id-existente>`).
