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
