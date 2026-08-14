// load-env.mjs — loader mínimo de .env (sem dependência externa).
//
// O time precisa que N8N_API_URL/N8N_API_KEY estejam em process.env para o
// `claude -p` spawnado herdá-los e o .mcp.json interpolar ${N8N_API_*}. O
// claude-fixer faz isso com dotenv; aqui evitamos a dependência com um parser
// de uma função. Variáveis JÁ definidas no ambiente VENCEM o .env (não
// sobrescreve) — assim um override explícito no shell continua valendo.

import { readFileSync } from 'node:fs';

let loaded = false;

export function loadEnv(path, { override = false } = {}) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return {}; }
  const parsed = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    // remove aspas envolventes, se houver
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
    if (override || process.env[key] === undefined) process.env[key] = val;
  }
  return parsed;
}

// Carrega uma única vez por processo (idempotente). Retorna o que foi parseado.
export function loadEnvOnce(path) {
  if (loaded) return {};
  loaded = true;
  return loadEnv(path);
}
