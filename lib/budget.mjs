// budget.mjs — teto de custo da tarefa.
//
// Um build-loop com 2 retries dispara builder+tester+fixer+tester+documenter, a
// maioria em sonnet. Sem teto, uma tarefa mal formulada (ou um fluxo que nunca
// fecha) gasta até o timeout. O orquestrador consulta o budget ANTES de cada
// dispatch: se o teto já foi atingido, a cadeia PARA com `human_required` em vez
// de continuar queimando — o trabalho já feito é devolvido, nada é perdido.
//
// Sem teto configurado (default) o comportamento é o de hoje: nada bloqueia.

export class BudgetExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetExceededError';
    this.code = 'BUDGET_EXCEEDED';
  }
}

// Resolve o teto: opts.maxCostUsd → env N8N_TEAM_MAX_COST_USD → null (sem teto).
// Aceita 0 (= não gaste nada) de propósito: é um "modo seco" previsível.
function resolveCap(maxUsd) {
  const raw = maxUsd ?? process.env.N8N_TEAM_MAX_COST_USD;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function createBudget({ maxCostUsd } = {}) {
  const cap = resolveCap(maxCostUsd);
  let spent = 0;

  return {
    cap,
    spent: () => spent,
    remaining: () => (cap === null ? Infinity : Math.max(0, cap - spent)),

    // Soma o custo real devolvido pelo `claude -p` (envelope.cost.usd).
    add(usd) {
      const n = Number(usd);
      if (Number.isFinite(n) && n > 0) spent += n;
      return spent;
    },

    // Chamado ANTES de gastar. Lança se o teto já foi atingido — quem chama
    // (orchestrate.run) captura e fecha a tarefa como human_required.
    assertCanSpend(label) {
      if (cap === null || spent < cap) return;
      throw new BudgetExceededError(
        `budget_exceeded — teto de US$ ${cap.toFixed(4)} atingido (gasto US$ ${spent.toFixed(4)}); ` +
        `"${label}" não foi disparado. Aumente o teto (--max-cost / N8N_TEAM_MAX_COST_USD) ou refine a tarefa.`,
      );
    },
  };
}
