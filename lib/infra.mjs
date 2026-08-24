// infra.mjs — o cardápio de fluxos de INFRAESTRUTURA que o setup-infra oferece.
//
// Cada entrada aponta para um template em knowledge/infra/*.md — o guia que o
// builder recebe injetado no prompt para construir o fluxo NO PADRÃO (nome da
// convenção, tags, credenciais por referência). O manifesto é a fonte única:
// o menu do orquestrador, o nome do fluxo e o template vêm daqui.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { formatName } from './naming.mjs';

const INFRA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'knowledge', 'infra');

export const INFRA_FLOWS = [
  { key: 'error-handler', title: 'Error Handler Global', file: 'error-handler.md',
    desc: 'Error Trigger → formata → alerta. Depois, todo fluxo aponta settings.errorWorkflow para ele.' },
  { key: 'backup-github', title: 'Backup GitHub', file: 'backup-github.md',
    desc: '1 commit/dia com todos os workflows via Git Data API. Guard: lista vazia não commita.' },
  { key: 'watchdog', title: 'Watchdog', file: 'watchdog.md',
    desc: 'Confere se os fluxos críticos rodaram quando deviam e se seguem ativos; alerta se não.' },
  { key: 'prune-execucoes', title: 'Prune de execuções', file: 'prune-execucoes.md',
    desc: 'Apaga execuções mais antigas que N dias para o banco não inchar.' },
  { key: 'auditoria-semanal', title: 'Auditoria semanal', file: 'auditoria-semanal.md',
    desc: 'POST /audit da instância → resumo por categoria de risco → notificação.' },
  { key: 'relatorio-uso', title: 'Relatório de uso', file: 'relatorio-uso.md',
    desc: 'Agrega execuções da semana por fluxo (volume, falhas, duração) e envia o ranking.' },
];

export function infraFlow(key) {
  const f = INFRA_FLOWS.find((x) => x.key === key);
  if (!f) throw new Error(`setup-infra: fluxo desconhecido "${key}". Válidos: ${INFRA_FLOWS.map((x) => x.key).join(', ')}`);
  return f;
}

// Nome do fluxo na convenção — infra nasce 🚧 (promove-se com --promote depois).
export function infraFlowName(key) {
  return formatName({ status: 'construcao', area: 'INFRA', title: infraFlow(key).title });
}

// Template injetado no prompt do builder (seção CONHECIMENTO). Ausência é erro
// aqui (diferente do knowledge por agente): sem o guia, o builder inventaria.
export function loadInfraTemplate(key) {
  const f = infraFlow(key);
  return readFileSync(join(INFRA_DIR, f.file), 'utf8');
}
