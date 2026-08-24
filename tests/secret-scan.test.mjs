// Testes do scanner de segredo inline (guards.scanWorkflowForSecrets) — a 2ª
// linha de defesa da regra "valor de credencial nunca em parâmetro de nó".

import test from 'node:test';
import assert from 'node:assert/strict';
import { scanWorkflowForSecrets } from '../lib/guards.mjs';

const wf = (nodes) => ({ nodes });
const node = (name, parameters) => ({ name, type: 'n8n-nodes-base.httpRequest', parameters });

test('JWT literal em qualquer parâmetro é pego (e redigido na evidência)', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
  const v = scanWorkflowForSecrets(wf([node('HTTP', { url: 'https://api.exemplo.com.br', headerValue: jwt })]));
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, 'secret_literal');
  assert.ok(!v[0].evidence.includes(jwt), 'evidência deve sair redigida');
  assert.ok(v[0].evidence.includes('[redacted]'));
});

test('par {name: Authorization, value: literal} é pego', () => {
  const v = scanWorkflowForSecrets(wf([node('HTTP', {
    headerParameters: { parameters: [{ name: 'Authorization', value: 'Bearer meu-token-fixo-123' }] },
  })]));
  assert.ok(v.some((x) => x.kind === 'inline_auth_value'));
});

test('token em query string da URL é pego', () => {
  const v = scanWorkflowForSecrets(wf([node('HTTP', {
    url: 'https://api.exemplo.com.br/send?api_key=abc123def456ghi',
  })]));
  assert.ok(v.some((x) => x.kind === 'token_in_url'));
});

test('expressões e refs de credencial NÃO são violação', () => {
  const v = scanWorkflowForSecrets(wf([
    node('HTTP ok', {
      url: '={{ $vars.API_BASE }}/send',
      headerParameters: { parameters: [{ name: 'Authorization', value: '={{ $credentials.token }}' }] },
    }),
    { name: 'Zap', type: 'n8n-nodes-zap-gateway.zapGateway',
      parameters: { phone: '5547999999999', message: 'Olá!' },
      credentials: { zapGatewayApi: { id: 'abc123' } } },
  ]));
  assert.deepEqual(v, []);
});

test('campo curto ou prosa com a palavra token não dispara falso positivo', () => {
  const v = scanWorkflowForSecrets(wf([node('Code', {
    jsCode: 'return [{ json: { texto: "confira seu token no painel" } }];',
    apiKey: 'curto',
  })]));
  assert.deepEqual(v, []);
});

test('workflow sem nós/params não explode', () => {
  assert.deepEqual(scanWorkflowForSecrets({}), []);
  assert.deepEqual(scanWorkflowForSecrets(wf([{ name: 'x' }])), []);
});
