// guards.mjs — utilitários de segurança compartilhados pelas escritas
// determinísticas/guardadas (annotate.mjs, migrate-node.mjs). Fonte única de
// verdade para sanitização de settings, detecção/redação de segredo e a request
// à API pública do n8n.

// Campos de settings aceitos pela API pública do n8n (PUT rejeita extras como
// `availableInMCP`). Mantemos só o que o schema conhece.
export const ALLOWED_SETTINGS = [
  'saveExecutionProgress', 'saveManualExecutions', 'saveDataErrorExecution',
  'saveDataSuccessExecution', 'executionTimeout', 'errorWorkflow', 'timezone',
  'executionOrder', 'callerPolicy', 'callerIds',
];

export function sanitizeSettings(s) {
  const out = {};
  for (const k of ALLOWED_SETTINGS) if (s && s[k] !== undefined) out[k] = s[k];
  return out;
}

// Padrões de SEGREDO de alta confiança (JWT, OpenAI sk-, Slack xox-, AWS AKIA,
// Google AIza). Narrow de propósito — não casa prosa com a palavra "token".
export const SECRET_RE = /(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/;

export const redactSecrets = (s) => String(s ?? '').replace(new RegExp(SECRET_RE, 'g'), '[redacted]');
export const hasSecret = (s) => SECRET_RE.test(String(s ?? ''));

// ─── Scanner de segredo INLINE em workflow ───────────────────────────────────
// Regra do time: valor de credencial NUNCA vive em parâmetro de nó — nó
// referencia credencial por id. O playbook do builder é a 1ª linha de defesa;
// isto é a 2ª, determinística: o orquestrador varre o fluxo APÓS o build e
// bloqueia a cadeia (e desativa o fluxo) se achar segredo inline.
//
// Três detecções, por ordem de confiança:
//  1. SECRET_RE em qualquer string de parameters (JWT/sk-/xox-/AKIA/AIza);
//  2. par nome/valor de header-auth: name ~ /authorization|api[-_]?key|x-api-key/
//     com value LITERAL (não-expressão `=...`) e comprido;
//  3. token em query string de URL (?api_key=...&token=...).
// Expressões (`={{ ... }}`) e refs de credencial ficam de fora: são o jeito certo.

const AUTH_NAME_RE = /^(authorization|x-api-key|api[-_]?key|apikey|access[-_]?token|client[-_]?secret)$/i;
const URL_TOKEN_RE = /[?&](api_?key|apikey|token|access_token|key|secret)=[A-Za-z0-9._~%-]{10,}/i;
const isExpression = (v) => typeof v === 'string' && v.trimStart().startsWith('=');

export function scanWorkflowForSecrets(workflow) {
  const violations = [];
  const seen = new Set();
  const push = (node, kind, evidence) => {
    const k = `${node}|${kind}|${evidence}`;
    if (!seen.has(k)) { seen.add(k); violations.push({ node, kind, evidence: redactSecrets(evidence).slice(0, 120) }); }
  };

  for (const node of workflow?.nodes || []) {
    const walk = (val, keyHint) => {
      if (typeof val === 'string') {
        if (SECRET_RE.test(val)) push(node.name, 'secret_literal', `${keyHint}: ${val}`);
        else if (!isExpression(val) && URL_TOKEN_RE.test(val)) push(node.name, 'token_in_url', `${keyHint}: ${val}`);
        return;
      }
      if (Array.isArray(val)) { val.forEach((v, i) => walk(v, `${keyHint}[${i}]`)); return; }
      if (val && typeof val === 'object') {
        // Par {name, value} de header/query auth com valor literal comprido.
        const nm = val.name ?? val.key;
        if (typeof nm === 'string' && AUTH_NAME_RE.test(nm.trim())
          && typeof val.value === 'string' && !isExpression(val.value) && val.value.length >= 12) {
          push(node.name, 'inline_auth_value', `${keyHint}.${nm}`);
        }
        for (const [k, v] of Object.entries(val)) {
          // Campo cujo NOME já denuncia (ex.: parameters.apiKey: "abc...").
          if (typeof v === 'string' && AUTH_NAME_RE.test(k) && !isExpression(v) && v.length >= 12) {
            push(node.name, 'inline_auth_value', `${keyHint}.${k}`);
          }
          walk(v, `${keyHint}.${k}`);
        }
      }
    };
    walk(node.parameters ?? {}, 'parameters');
  }
  return violations;
}

// request padrão: API pública do n8n (N8N_API_URL/N8N_API_KEY do .env).
export async function n8nRequest(method, path, body) {
  const base = (process.env.N8N_API_URL || process.env.N8N_URL || '').replace(/\/+$/, '');
  const key = process.env.N8N_API_KEY;
  if (!base || !key) throw new Error('N8N_API_URL e N8N_API_KEY são obrigatórios');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(`${base}/api/v1${path}`, {
      method, headers: { 'X-N8N-API-KEY': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`n8n API ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  } finally { clearTimeout(timer); }
}
