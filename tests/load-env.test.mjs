// Testes do loader de .env (lib/load-env.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync, rmSync } from 'node:fs';

import { loadEnv } from '../lib/load-env.mjs';

let n = 0;
function envFile(content) {
  const f = join(tmpdir(), `n8n-loadenv-${process.pid}-${++n}.env`);
  writeFileSync(f, content);
  return f;
}

test('loadEnv parseia KEY=VALUE, ignora comentários e linhas vazias', () => {
  const f = envFile('# comentário\nFOO=bar\n\nBAZ=qux\n');
  const parsed = loadEnv(f, { override: true });
  assert.equal(parsed.FOO, 'bar');
  assert.equal(parsed.BAZ, 'qux');
  rmSync(f);
});

test('loadEnv remove aspas envolventes', () => {
  const f = envFile('A="com espaço"\nB=\'simples\'\n');
  const parsed = loadEnv(f, { override: true });
  assert.equal(parsed.A, 'com espaço');
  assert.equal(parsed.B, 'simples');
  rmSync(f);
});

test('loadEnv NÃO sobrescreve variável já no ambiente (sem override)', () => {
  const key = `NDT_TEST_${process.pid}`;
  process.env[key] = 'do-ambiente';
  const f = envFile(`${key}=do-arquivo\n`);
  loadEnv(f);
  assert.equal(process.env[key], 'do-ambiente'); // ambiente vence
  delete process.env[key];
  rmSync(f);
});

test('loadEnv de arquivo inexistente → {} sem lançar', () => {
  assert.deepEqual(loadEnv('/caminho/que/nao/existe/.env'), {});
});
