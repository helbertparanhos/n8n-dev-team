// Testes do teto de custo (lib/budget.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createBudget, BudgetExceededError } from '../lib/budget.mjs';

test('sem teto: nada bloqueia e remaining é infinito', () => {
  const b = createBudget();
  b.add(1000);
  assert.equal(b.cap, null);
  assert.equal(b.remaining(), Infinity);
  assert.doesNotThrow(() => b.assertCanSpend('builder'));
});

test('com teto: bloqueia quando o gasto o atinge', () => {
  const b = createBudget({ maxCostUsd: 1 });
  b.add(0.4);
  assert.doesNotThrow(() => b.assertCanSpend('tester'));   // 0.4 < 1 → pode
  b.add(0.6);                                               // agora está em 1.0
  assert.throws(() => b.assertCanSpend('documenter'), BudgetExceededError);
});

test('a mensagem diz o teto, o gasto e quem não rodou', () => {
  const b = createBudget({ maxCostUsd: 0.5 });
  b.add(0.75);
  try {
    b.assertCanSpend('fixer');
    assert.fail('deveria ter lançado');
  } catch (e) {
    assert.equal(e.code, 'BUDGET_EXCEEDED');
    assert.match(e.message, /0\.5000/);
    assert.match(e.message, /0\.7500/);
    assert.match(e.message, /fixer/);
  }
});

test('add ignora valores inválidos (agente sem custo reportado)', () => {
  const b = createBudget({ maxCostUsd: 1 });
  b.add(undefined); b.add(null); b.add('abc'); b.add(-5);
  assert.equal(b.spent(), 0);
});

test('remaining nunca é negativo', () => {
  const b = createBudget({ maxCostUsd: 1 });
  b.add(3);
  assert.equal(b.remaining(), 0);
});

test('N8N_TEAM_MAX_COST_USD configura o teto pelo ambiente', () => {
  const prev = process.env.N8N_TEAM_MAX_COST_USD;
  process.env.N8N_TEAM_MAX_COST_USD = '2.5';
  try {
    assert.equal(createBudget().cap, 2.5);
    assert.equal(createBudget({ maxCostUsd: 9 }).cap, 9);   // opts vence o env
  } finally {
    if (prev === undefined) delete process.env.N8N_TEAM_MAX_COST_USD;
    else process.env.N8N_TEAM_MAX_COST_USD = prev;
  }
});

test('valor inválido no env → sem teto (não trava a operação por um typo)', () => {
  const prev = process.env.N8N_TEAM_MAX_COST_USD;
  process.env.N8N_TEAM_MAX_COST_USD = 'dois dólares';
  try { assert.equal(createBudget().cap, null); }
  finally {
    if (prev === undefined) delete process.env.N8N_TEAM_MAX_COST_USD;
    else process.env.N8N_TEAM_MAX_COST_USD = prev;
  }
});

test('teto 0 = modo seco: nada é disparado', () => {
  const b = createBudget({ maxCostUsd: 0 });
  assert.equal(b.cap, 0);
  assert.throws(() => b.assertCanSpend('builder'), BudgetExceededError);
});
