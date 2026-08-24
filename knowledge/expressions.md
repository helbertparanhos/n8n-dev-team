# Expressões n8n

Como escrever expressões nos campos dos nós via API (campo `parameters` do JSON).
Regra número um: **expressão é uma string que começa com `=`**.

## Sintaxe base

- Campo com expressão: `"={{ $json.email }}"`. O `=` inicial é o que liga o modo
  expressão; `{{ }}` sozinho vira **texto literal** (erro clássico nº 1).
- Interpolação em texto: `"=Olá {{ $json.nome }}, seu pedido é {{ $json.id }}"` —
  o `=` vale para o valor inteiro, um só por campo.
- Expressão pura devolvendo não-string: `"={{ $json.total * 1.1 }}"` (número),
  `"={{ $json.itens }}"` (array/objeto — só em campo que aceite; ver abaixo).

## Variáveis disponíveis

- `$json` — JSON do item atual, vindo do nó imediatamente anterior.
- `$('Nome do Nó')` — dados de qualquer nó já executado:
  - `.item.json` — item pareado com o item atual (item linking);
  - `.first().json` / `.last().json` — primeiro/último item;
  - `.all()` — todos os items (`[{json: {...}}, ...]`).
- `$node["Nome"].json` — sintaxe legada; prefira `$('Nome')`.
- `$input.first()` / `$input.all()` / `$input.item` — entrada do nó atual (uso
  típico no Code node; em expressões, `$json` cobre quase tudo).
- `$vars.minhaVariavel` — variáveis da instância (read-only em runtime).
- `$env.MINHA_VAR` — variável de ambiente; pode estar bloqueada por
  `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` (aí falha/devolve vazio).
- `$now` / `$today` — DateTime do **Luxon**, não string:
  `{{ $now.toFormat('yyyy-LL-dd HH:mm') }}`, `{{ $now.plus({ days: 3 }).toISO() }}`,
  `{{ $now.setZone('America/Sao_Paulo').toFormat('dd/LL') }}`.
- `$itemIndex` — índice do item atual; `$runIndex` — quantas vezes o nó já rodou
  nesta execução (loops).
- `$execution.id`, `$workflow.id`, `$workflow.name` — metadados úteis para log.
- Fallbacks: `{{ $json.nome ?? 'sem nome' }}`, `{{ $json.cliente?.email }}`.

## Erros clássicos

- **Faltou o `=`** → o valor chega cru no destino (`{{ $json.x }}` aparece no
  e-mail/na API). Toda expressão via API começa com `=`.
- **Nó renomeado quebra referência.** `$('Busca ACME')` aponta por nome. O editor
  reescreve expressões ao renomear; **a API não** — renomeou um nó no JSON, faça
  grep no workflow por `$('NomeAntigo')` e `$node["NomeAntigo"`. Lembre:
  `connections` também referenciam por nome.
- **`$json` vs `$('Nó').item.json`.** `$json` = só o nó imediatamente anterior.
  Dado de 2+ nós atrás: `$('Nome').item.json.campo` — ou `.first()` quando não
  há pareamento de item (depois de agregações/Merge).
- **Aspas dentro de corpo JSON.** Montar `jsonBody` concatenando
  `"{ \"msg\": \"{{ $json.msg }}\" }"` quebra na primeira aspa/quebra de linha
  do valor. Sempre:
  `"jsonBody": "={{ JSON.stringify({ texto: $json.msg, tel: $json.phone }) }}"`.
- **Objeto em campo string** vira `[object Object]`. Serialize:
  `{{ JSON.stringify($json.payload) }}`.
- **`.item` sem pareamento** ("can't get data for expression"/paired item) —
  depois de Merge/agregação o item linking se perde; troque para `.first()`.

## Campo fixo vs campo de expressão

- Campos de texto/número aceitam expressão com `=`. Campos de **opção**
  (`method`, `responseMode`, dropdowns) esperam o valor literal exato
  (`"POST"`, `"lastNode"`) — não meta expressão neles sem necessidade.
- Booleans no JSON do workflow são `true`/`false` literais (não `"true"` string).
- Datas: compare como DateTime do Luxon ou converta as duas pontas para ISO
  string; comparar string BR (`dd/LL/yyyy`) com ISO ordena errado em silêncio.
