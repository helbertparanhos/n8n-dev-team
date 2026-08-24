# Code node — Python (Pyodide)

O Code node aceita Python (`language: "python"` + `pythonCode`), rodando em
**Pyodide** (CPython compilado para WASM, dentro do sandbox do n8n). Regra do
time: **prefira JavaScript** — Python aqui é exceção justificada, não default.

## Limitações reais (por design do sandbox)

- **Sem pip / sem pacote externo.** Só a parte da stdlib que o Pyodide embarca:
  `json`, `re`, `datetime`, `math`, `itertools`, `collections` funcionam;
  `requests`, `pandas`, `numpy` NÃO — não existe install em runtime.
- **Sem rede.** Nada de socket/HTTP de dentro do Python — chamada externa é
  papel do nó HTTP Request, antes ou depois do Code.
- **Mais lento que JS.** O runtime Pyodide carrega na primeira execução e cada
  chamada paga o overhead do WASM; em lote grande a diferença aparece.
- Sem filesystem útil, sem subprocess, sem threads de verdade.

## Sintaxe

- Entrada: `_input.all()` (lista de items), `_input.first()`, `_json` (JSON do
  item atual). O prefixo é `_` onde no JS seria `$`.
- Nó anterior por nome: `_('Nome do Nó').all()` / `.first()`.
- Retorno: mesmo contrato do JS, como lista de dicts:
  `return [{"json": {"total": 42}}]` — modo por item devolve um dict
  `{"json": {...}}`.
- Os dados chegam como proxies de objetos JS: acesso por atributo
  (`item.json.email`) funciona; para usar métodos nativos de dict/list em
  estrutura aninhada pode ser preciso converter antes (`.to_py()` — varia por
  versão; confirme no editor).

Exemplo (modo all — dedupe por e-mail, cliente ACME):

```python
vistos = set()
saida = []
for item in _input.all():
    email = str(item.json.email or "").lower()
    if email and email not in vistos:
        vistos.add(email)
        saida.append({"json": {"email": email, "origem": "acme"}})
return saida
```

## Quando usar

- Lógica **puramente de dados** (parse, dedupe, agregação, regex) E quem vai
  manter o fluxo lê Python mas não lê JS.
- Algoritmo já escrito/validado em Python que seria arriscado traduzir.

## Quando NÃO usar

- Qualquer I/O (HTTP, banco, arquivo) — impossível no sandbox; use os nós.
- Performance importa: lote grande, fluxo quente, webhook com resposta síncrona.
- Precisa de lib externa (requests/pandas/numpy) — não vai ter.
- O mesmo código em JS teria o mesmo tamanho — aí JS ganha por padrão.

## Detalhes que mordem

- Datas: `datetime` da stdlib funciona, mas o resto do workflow fala Luxon/ISO —
  devolva sempre ISO 8601 (`dt.isoformat()`) para não criar formato híbrido.
- IDs de 19 dígitos: o int do Python não arredonda, MAS o item vira JSON ao sair
  do nó — o problema volta no próximo nó JS/expressão. O padrão do time se
  mantém: id longo trafega como **string** de ponta a ponta.
- Erros do Pyodide são menos claros que os do JS (traceback do WASM no meio);
  teste no editor antes de ativar.

## Recomendação padrão

JavaScript, salvo pedido explícito de quem mantém o fluxo. Se escrever Python,
deixe uma Sticky Note avisando (o próximo dev vai assumir JS) e documente o
motivo da exceção.
