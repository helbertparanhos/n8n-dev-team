// Testes da convenção em código (lib/naming.mjs): parse/format, consistência
// emoji ↔ active ↔ tags e os nomes de credencial.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseName, formatName, withStatus, checkConsistency, expectedTags,
  clientSlug, clientTag, credentialName, CREDENTIAL_NAME_RE,
} from '../lib/naming.mjs';

test('parseName: padrão completo com cliente', () => {
  const p = parseName('🟢 [CS] Acme — Atendimento IA');
  assert.deepEqual(p, { conforms: true, status: 'prod', area: 'CS', client: 'Acme', title: 'Atendimento IA' });
});

test('parseName: sem cliente (infra)', () => {
  const p = parseName('🚧 [INFRA] Backup GitHub');
  assert.equal(p.conforms, true);
  assert.equal(p.client, null);
  assert.equal(p.title, 'Backup GitHub');
});

test('parseName: nome fora do padrão não conforma', () => {
  assert.equal(parseName('My workflow 3 (cópia)').conforms, false);
  assert.equal(parseName('[CS] Sem emoji').conforms, false);
  assert.equal(parseName('').conforms, false);
});

test('formatName ↔ parseName são inversos', () => {
  const name = formatName({ status: 'teste', area: 'vendas', client: 'Acme', title: 'Follow-up' });
  assert.equal(name, '🟡 [VENDAS] Acme — Follow-up');
  const p = parseName(name);
  assert.equal(p.status, 'teste');
  assert.equal(p.area, 'VENDAS');
});

test('withStatus troca só o emoji', () => {
  assert.equal(withStatus('🟡 [CS] Acme — Atendimento', 'prod'), '🟢 [CS] Acme — Atendimento');
  assert.throws(() => withStatus('nome qualquer', 'prod'), /fora do padrão/);
});

test('checkConsistency: 🟢 exige active + tag prod', () => {
  const { issues } = checkConsistency({ name: '🟢 [CS] Acme — X', active: false, tags: ['cs', 'cliente/acme'] });
  assert.ok(issues.some((i) => i.includes('inativo')));
  assert.ok(issues.some((i) => i.includes('`prod`')));
});

test('checkConsistency: fluxo conforme não tem issues', () => {
  const { issues } = checkConsistency({
    name: '🟢 [CS] Acme — X', active: true, tags: ['prod', 'cs', 'cliente/acme'],
  });
  assert.deepEqual(issues, []);
});

test('checkConsistency: 🔴 ativo é inconsistência', () => {
  const { issues } = checkConsistency({ name: '🔴 [OPS] Antigo', active: true, tags: ['ops'] });
  assert.ok(issues.some((i) => i.includes('ativo')));
});

test('checkConsistency: nome fora do padrão retorna 1 issue e para', () => {
  const { issues } = checkConsistency({ name: 'aleatório', active: true, tags: [] });
  assert.equal(issues.length, 1);
});

test('expectedTags deriva status + área + cliente', () => {
  assert.deepEqual(expectedTags('🟢 [CS] Acme — X'), ['prod', 'cs', 'cliente/acme']);
  assert.deepEqual(expectedTags('🚧 [INFRA] Backup GitHub'), ['infra']);
  assert.deepEqual(expectedTags('sem padrão'), []);
});

test('clientSlug normaliza acento/espaço', () => {
  assert.equal(clientSlug('Ação São João'), 'acao-sao-joao');
  assert.equal(clientTag('Acme Ltda'), 'cliente/acme-ltda');
});

test('credentialName segue [Cliente] Serviço', () => {
  const n = credentialName('Acme', 'GitHub PAT');
  assert.equal(n, '[Acme] GitHub PAT');
  assert.ok(CREDENTIAL_NAME_RE.test(n));
  assert.ok(!CREDENTIAL_NAME_RE.test('GitHub PAT sem cliente'));
});
