# Code node — JavaScript

Referência do Code node (`n8n-nodes-base.code`) em JS. Antes de escrever código:
transformação simples de campos é Set, chamada externa é HTTP Request. Code é
para a lógica que os nós declarativos não cobrem.

## Contrato de retorno

- **Modo `runOnceForAllItems`** (default): devolva um **array de items**:
  `return [{ json: { total: 42 } }, { json: { total: 7 } }];`
- **Modo `runOnceForEachItem`**: devolva **um item**: `return { json: {...} };`
  (array aqui é erro).
- Binary anda junto do json e não passa sozinho — repasse explícito:
  `return [{ json: {...}, binary: $input.first().binary }];`
- "Nada a fazer": devolva `[{ json: {} }]`. Devolver `[]` zera a saída e o nó
  seguinte **não executa** — use só quando esse for o efeito desejado.

## Entrada e nós anteriores

- `$input.all()` — todos os items (modo all); `$input.first()` — o primeiro.
- `$input.item` — o item atual (só no modo por item; `$json` é atalho do `.json`).
- `$('Nome do Nó').all()` / `.first().json` — saída de qualquer nó já executado;
  é assim que se pega um array que ficou 2+ nós atrás.
- Itere e monte a saída nova:
  `const out = []; for (const item of $input.all()) { out.push({ json: {...} }) } return out;`

## Por item vs todos

- `runOnceForAllItems`: agregações, dedupe, ordenação, cruzar dados de dois nós.
- `runOnceForEachItem`: transformação 1→1 simples. **Não existe `$input.all()`**
  nesse modo. Na dúvida, fique no modo all.

## O que existe (e o que não existe)

- **Não conte com `$helpers`** — disponibilidade varia por versão e não é o
  caminho suportado; para HTTP use o nó HTTP Request (credencial gerenciada,
  retry e timeout de graça).
- `fetch` nativo existe (Node 18+), mas só para o que o HTTP Request não resolve
  — fetch no Code fica sem credencial gerenciada, sem retry e escondido do canvas.
- `require` de módulo externo depende de config da instância
  (`NODE_FUNCTION_ALLOW_EXTERNAL`); assuma que **não** está liberado.
- Luxon está disponível global: `DateTime.now().setZone('America/Sao_Paulo')`,
  `DateTime.fromISO($json.criado_em).plus({ days: 7 }).toFormat('yyyy-LL-dd')`.
- `console.log(...)` aparece junto da execução no editor (onde exatamente varia
  por versão); use para depurar, remova do código final.

## IDs grandes (19 dígitos) — NUNCA Number

- `Number` e `JSON.parse` arredondam acima de 2^53, **em silêncio**:
  `JSON.parse('{"pk":1234567890123456789}').pk` → `1234567890123456800`.
- Trate id longo como **string** da origem ao destino. Se a API manda número
  cru no corpo, capture com regex no texto bruto antes do parse
  (`body.replace(/"pk":\s*(\d{15,})/g, '"pk":"$1"')`) ou peça o campo em string.
- Nunca faça aritmética nem comparação numérica com esses ids.

## Tratamento de erro

- `throw new Error('msg')` → o nó falha: aciona `retryOnFail`, `onError` e o
  error workflow. Use quando o dado é inválido de verdade e o fluxo deve parar.
- Falha esperada sem derrubar o fluxo: devolva item com flag —
  `{ json: { ok: false, motivo: 'sem e-mail' } }` — e roteie com IF depois.
- try/catch em volta de parse de dado externo, sempre:
  `try { p = JSON.parse(txt) } catch { return [{ json: { ok: false } }] }`.
- Mensagem de erro boa inclui o dado ofensor:
  `throw new Error(\`pedido sem cliente: ${JSON.stringify(item.json)}\`)`.
