// Testes das credenciais-casca (lib/credentials.mjs): placeholders sempre,
// nome na convenção, tipo desconhecido vira failed — request injetado.

import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredentialShells, PLACEHOLDER } from '../lib/credentials.mjs';

const LOG = join(tmpdir(), `credentials-test-${process.pid}.jsonl`);

const SCHEMAS = {
  httpHeaderAuth: { properties: { name: { type: 'string' }, value: { type: 'string' } } },
  zapGatewayApi: { properties: { gatewayUrl: { type: 'string' }, apiKey: { type: 'string' } } },
};

function fakeApi() {
  const created = [];
  const request = async (method, path, body) => {
    let m;
    if (method === 'GET' && (m = path.match(/^\/credentials\/schema\/(.+)$/))) {
      const schema = SCHEMAS[decodeURIComponent(m[1])];
      if (!schema) throw new Error('n8n API GET → 404: unknown credential type');
      return schema;
    }
    if (method === 'POST' && path === '/credentials') {
      const cred = { id: `c${created.length + 1}`, ...body };
      created.push(cred);
      return cred;
    }
    throw new Error(`rota não esperada ${method} ${path}`);
  };
  return { created, request };
}

test('cria casca com placeholder em todos os campos do schema', async () => {
  const { created, request } = fakeApi();
  const res = await createCredentialShells(
    [{ type: 'httpHeaderAuth', client: 'Acme', service: 'GitHub PAT' }],
    { request, logFile: LOG });
  assert.equal(res.status, 'ok');
  assert.equal(created[0].name, '[Acme] GitHub PAT');
  assert.deepEqual(created[0].data, { name: PLACEHOLDER, value: PLACEHOLDER });
  assert.deepEqual(res.payload.created[0].fields, ['name', 'value']);
  assert.match(res.humanInstructions, /Preencha no editor/);
});

test('GUARD: valor vindo do input é DESCARTADO (nunca persiste)', async () => {
  const { created, request } = fakeApi();
  await createCredentialShells(
    [{ type: 'zapGatewayApi', name: '[Acme] ZAP Gateway',
      data: { apiKey: 'segredo-que-um-llm-tentou-passar' },
      value: 'outro-segredo' }],
    { request, logFile: LOG });
  const saved = JSON.stringify(created[0]);
  assert.ok(!saved.includes('segredo-que-um-llm-tentou-passar'));
  assert.ok(!saved.includes('outro-segredo'));
  assert.equal(created[0].data.apiKey, PLACEHOLDER);
});

test('nome fora da convenção → failed (sem chamada à API)', async () => {
  const { created, request } = fakeApi();
  const res = await createCredentialShells(
    [{ type: 'httpHeaderAuth', name: 'GitHub PAT sem cliente' }],
    { request, logFile: LOG });
  assert.equal(res.status, 'failed');
  assert.match(res.payload.failed[0].error, /convenção/);
  assert.equal(created.length, 0);
});

test('tipo desconhecido vira failed; os demais seguem', async () => {
  const { created, request } = fakeApi();
  const res = await createCredentialShells([
    { type: 'tipoInventado', client: 'Acme', service: 'X' },
    { type: 'httpHeaderAuth', client: 'Acme', service: 'n8n API' },
  ], { request, logFile: LOG });
  assert.equal(res.status, 'human_required'); // parcial: 1 ok, 1 falha
  assert.equal(created.length, 1);
  assert.equal(res.payload.failed[0].type, 'tipoInventado');
});

test('lista vazia é ok sem side effects', async () => {
  const { created, request } = fakeApi();
  const res = await createCredentialShells([], { request, logFile: LOG });
  assert.equal(res.status, 'ok');
  assert.equal(created.length, 0);
});
