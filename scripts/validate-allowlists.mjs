#!/usr/bin/env node
// Valida as allowlists do time: a rede de segurança contra um typo que vaze
// escopo. Sai com código != 0 se algo estiver errado (falha o check do PR).
//
// Garante:
//  1. todo agente tem role e statuses;
//  2. nenhum nome de tool duplicado dentro de um agente;
//  3. tools têm prefixo MCP conhecido (mcp__n8n-pro__ / mcp__claude-fixer__);
//  4. agentes read-only (write:false) NÃO recebem nenhuma tool de escrita n8n;
//  5. o lead-orchestrator não tem NENHUMA tool n8n (ele só roteia);
//  6. todo path em `knowledge` existe em knowledge/ e é .md.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AGENTS, N8N_WRITE_TOOLS } from '../lib/allowlists.mjs';

const KNOWLEDGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'knowledge');
const KNOWN_PREFIXES = ['mcp__n8n-pro__', 'mcp__claude-fixer__', 'mcp__strat-memory__'];
const errors = [];
const fail = (a, msg) => errors.push(`✗ ${a}: ${msg}`);

for (const [name, def] of Object.entries(AGENTS)) {
  if (!def.role) fail(name, 'sem role');
  if (!Array.isArray(def.statuses) || !def.statuses.length) fail(name, 'sem statuses');
  if (!Array.isArray(def.tools)) { fail(name, 'tools deve ser array'); continue; }

  const seen = new Set();
  for (const t of def.tools) {
    if (seen.has(t)) fail(name, `tool duplicada: ${t}`);
    seen.add(t);
    if (!KNOWN_PREFIXES.some((p) => t.startsWith(p))) fail(name, `prefixo MCP desconhecido: ${t}`);

    // Regra 4: read-only não pode ter tool de escrita n8n.
    if (def.write === false && N8N_WRITE_TOOLS.has(t)) {
      fail(name, `agente read-only com tool de ESCRITA: ${t}`);
    }
  }

  // Regra 5: o lead não toca o n8n.
  if (name === 'lead-orchestrator') {
    const n8n = def.tools.filter((t) => t.startsWith('mcp__n8n-pro__'));
    if (n8n.length) fail(name, `o lead não pode ter tools n8n: ${n8n.join(', ')}`);
  }

  // Regra 6: paths de knowledge existem e são .md.
  for (const k of def.knowledge ?? []) {
    if (!k.endsWith('.md')) fail(name, `knowledge deve ser .md: ${k}`);
    else if (!existsSync(join(KNOWLEDGE_DIR, k))) fail(name, `knowledge inexistente: knowledge/${k}`);
  }
}

if (errors.length) {
  console.log('Erros nas allowlists:');
  errors.forEach((e) => console.log('  ' + e));
  console.log(`\n${errors.length} erro(s) — corrija antes do merge.`);
  process.exit(1);
}
console.log(`✓ Allowlists válidas para ${Object.keys(AGENTS).length} agentes.`);
