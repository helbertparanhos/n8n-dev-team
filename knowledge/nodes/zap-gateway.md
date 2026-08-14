# Node: ZAP Gateway (`n8n-nodes-zap-gateway`)

Community node da **Strat Academy** — camada de abstração de **WhatsApp** sobre
Z-API/UAZAPI, chamando um **ZAP Gateway** self-hosted (faz fallback entre
providers automaticamente). **Prefira este node** a um HTTP Request cru para
Z-API/UAZAPI em qualquer envio de WhatsApp.

- **Pacote npm:** `n8n-nodes-zap-gateway@2.1.3`
- **Node type (campo `type` no JSON):** `n8n-nodes-zap-gateway.zapGateway`
- **typeVersion:** `1`
- **Credencial:** `zapGatewayApi` (campos: `gatewayUrl`, `apiKey`). Referencie por
  **id existente**; nunca invente segredo (criar credencial não é do builder).

## Resources e operations

**resource `message`:**

| operation | parâmetros (obrigatórios → opcionais) |
|-----------|----------------------------------------|
| `sendText` | `phone`, `message` |
| `sendImage` | `phone`, `imageUrl` → `caption` |
| `sendDocument` | `phone`, `documentUrl`, `fileName` → `caption` |
| `sendAudio` | `phone`, `audioUrl` |
| `sendLink` | `phone`, `message`, `linkUrl` → `linkTitle`, `linkDescription` |
| `sendButtonList` | `phone`, `message`, `buttons[]` (1–3: `{id,label}`) → `title`, `footer` |
| `sendBulk` | `bulkMessages[]` (`{phone,message}`) |

**resource `instance`:**

| operation | parâmetros |
|-----------|------------|
| `getStatus` | — |
| `getQRCode` | — |
| `checkPhone` | `phone` (validado, só dígitos) |
| `checkPhoneSmart` | `phone` (qualquer formato) |
| `getGroups` | — |

Parâmetros comuns a todas: `instanceId` (qual instância WhatsApp do gateway),
`resource`, `operation`, e `options.includeFullResponse` (bool, default false).

`phone` = código país + DDD + número, só dígitos: ex. `5547999999999`.

## Forma do nó no JSON do workflow

```json
{
  "type": "n8n-nodes-zap-gateway.zapGateway",
  "typeVersion": 1,
  "name": "Enviar WhatsApp",
  "position": [100, 200],
  "credentials": { "zapGatewayApi": { "id": "<id-existente>" } },
  "parameters": {
    "instanceId": "<id-da-instancia>",
    "resource": "message",
    "operation": "sendText",
    "phone": "5547999999999",
    "message": "Olá!",
    "options": { "includeFullResponse": false }
  }
}
```

## SUBSTITUI (antes → depois)

**Antes** — HTTP Request POST direto para Z-API/UAZAPI:
```json
{ "type": "n8n-nodes-base.httpRequest", "name": "Enviar WhatsApp",
  "parameters": { "method": "POST",
    "url": "https://api.z-api.io/instances/INST/token/TKN/send-text",
    "sendBody": true, "specifyBody": "json",
    "jsonBody": "={{ JSON.stringify({ phone: $json.phone, message: $json.texto }) }}" } }
```
**Depois** — nó `zapGateway` (mesmo `name`, mesma posição → conexões preservadas):
```json
{ "type": "n8n-nodes-zap-gateway.zapGateway", "typeVersion": 1, "name": "Enviar WhatsApp",
  "credentials": { "zapGatewayApi": { "id": "<id>" } },
  "parameters": { "instanceId": "<id>", "resource": "message", "operation": "sendText",
    "phone": "={{ $json.phone }}", "message": "={{ $json.texto }}" } }
```

**Mapeamento de campos** (HTTP body → parâmetro do zapGateway), por operação:
- `phone` no body → `phone`.
- texto da mensagem (`message`/`texto`/`body`) → `message`.
- url de mídia → `imageUrl`/`documentUrl`/`audioUrl` conforme o endpoint original
  (`/send-image` → `sendImage`, `/send-document` → `sendDocument`, etc.).
- Preserve as **expressões n8n** (`={{ ... }}`) que extraíam os valores no HTTP
  Request — só mude o destino do campo.

**Regras da troca:**
- Preserve `id`, `name` e `position` do nó original (as `connections` do n8n são
  por **name** — mudar o name quebraria os links).
- Só troque `type` → `zapGateway`, `typeVersion` → 1, `parameters` e `credentials`.
- A instância n8n alvo precisa ter o `n8n-nodes-zap-gateway` instalado, senão o
  nó falha em runtime — a troca é **estrutural** e sempre passa por portão humano.
