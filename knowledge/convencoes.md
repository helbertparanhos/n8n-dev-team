# Convenções de nomenclatura, tags e status

Padrão único para TODO workflow da instância. O objetivo: bater o olho na lista
e saber o que é, de quem é e em que estado está — e filtrar por tag sem adivinhar.

## Nome do workflow

```
<emoji-status> [ÁREA] Cliente — O que faz
<emoji-status> [ÁREA] O que faz            (sem cliente, ex.: infra)
```

Exemplos: `🟢 [CS] Acme — Atendimento IA` · `🟡 [VENDAS] Acme — Follow-up de proposta`
· `🚧 [INFRA] Backup diário GitHub`.

- **Emoji de status** (sempre o 1º caractere):
  | Emoji | Estado | Regra de consistência |
  |-------|--------|-----------------------|
  | 🟢 | produção | `active:true` + tag `prod` (sem tag `teste`) |
  | 🟡 | teste | tag `teste` (sem tag `prod`); pode estar ativo |
  | 🔴 | desativado | `active:false` |
  | 🚧 | em construção | `active:false`; ainda sem execuções reais |
- **[ÁREA]** em CAIXA ALTA, uma só: `CS`, `VENDAS`, `CONTEUDO`, `IA`, `INFRA`, `OPS`.
- **Cliente** com inicial maiúscula, seguido de ` — ` (travessão com espaços).
- **O que faz**: verbo/substantivo direto, sem "workflow de", sem "fluxo".

## Tags

Vocabulário controlado — SEMPRE reusar antes de criar (sinônimos poluem filtro):

- **Status**: `prod` | `teste` (uma delas, espelhando o emoji).
- **Área**: `cs`, `vendas`, `conteudo`, `ia`, `infra`, `ops` (minúscula).
- **Cliente**: `cliente/<slug>` (ex.: `cliente/acme`) — slug minúsculo, sem acento,
  espaços viram hífen.
- **Livres**: 1–2 no máximo, para o domínio (`backup`, `whatsapp`, `crm`).

Total por fluxo: 3 a 5 tags. Fluxo sem tag de status ou de área está fora do padrão.

## Pastas

A API pública do n8n não expõe pastas — a organização programática é por
**tags + prefixo `[ÁREA]`** (que agrupam e filtram igual). Se a instância tiver
pastas na UI, espelhe as áreas manualmente; o padrão de nome continua valendo.

## Ciclo de vida

```
🚧 construção → 🟡 teste (validado com execução real) → 🟢 produção
                                        ↘ 🔴 desativado (aposentado/incidente)
```

A promoção 🟡→🟢 é operação humana (`npm run team -- --promote <id>`): renomeia,
troca a tag `teste`→`prod` e ativa — nunca é decisão de agente.

## Credenciais

- Nome no padrão **`[Cliente] Serviço`** (ex.: `[Acme] Z-API`, `[Infra] GitHub PAT`).
- Valor de credencial NUNCA aparece em parâmetro de nó (header, URL, body).
  Nó referencia credencial por **id**; quem preenche o valor é humano, no editor.
- Fluxo novo documenta em "Credenciais a preencher" o tipo, o nome exato e os
  campos de cada credencial que precisa existir.
