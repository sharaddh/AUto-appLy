import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeBase, normalizeQuestion, questionIdFor } from '../src/whatsapp/knowledgeBase.js';
import { MockWhatsAppClient } from '../src/whatsapp/client.js';
import { WhatsAppService } from '../src/whatsapp/service.js';
import { startWhatsAppServer } from '../src/whatsapp/server.js';

function tmpKbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-wa-'));
  return path.join(dir, 'knowledge.json');
}

function makeService(clientOpts = {}) {
  const kb = new KnowledgeBase(tmpKbPath());
  const client = new MockWhatsAppClient(clientOpts);
  const service = new WhatsAppService({ knowledgeBase: kb, client, maxRetries: 3, sleepFn: async () => {} });
  return { kb, client, service };
}

test('question IDs are stable across punctuation/case', () => {
  assert.equal(normalizeQuestion('  What is your location? '), 'what is your location');
  assert.equal(questionIdFor('What is your location?'), questionIdFor('what is your location'));
  assert.notEqual(questionIdFor('location?'), questionIdFor('salary?'));
});

test('unknown question becomes pending with a question ID and sends nothing', async () => {
  const { client, service, kb } = makeService();
  await client.connect();
  const res = await service.handleInbound({ from: 'recruiter-1', text: 'What is your expected CTC?' });
  assert.equal(res.status, 'pending');
  assert.ok(res.questionId);
  assert.equal(client.sent.length, 0);
  assert.equal(kb.listPending().length, 1);
  assert.equal(kb.listPending()[0].id, res.questionId);
});

test('learned answer is sent with retry recovery', async () => {
  const { client, service } = makeService({ failNextSends: 2 });
  await client.connect();
  const learned = await service.learnAndReply({ question: 'Are you open to remote work?', answer: 'Yes, I prefer remote roles.', from: 'recruiter-1' });
  assert.equal(learned.status, 'learned');
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].text, 'Yes, I prefer remote roles.');

  const res = await service.handleInbound({ from: 'recruiter-1', text: 'Are you open to remote work?' });
  assert.equal(res.status, 'answered');
  assert.equal(res.answer, 'Yes, I prefer remote roles.');
  assert.equal(client.sent.length, 2);
});

test('pending question is answered and cleared via learnAndReply(questionId)', async () => {
  const { client, service, kb } = makeService();
  await client.connect();
  const pending = await service.handleInbound({ from: 'recruiter-2', text: 'When can you join?' });
  assert.equal(pending.status, 'pending');
  const res = await service.learnAndReply({ questionId: pending.questionId, answer: 'I can join immediately after selection.' });
  assert.equal(res.status, 'learned');
  assert.equal(kb.listPending().length, 0);
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].to, 'recruiter-2');
});

test('knowledge persists across KnowledgeBase instances', async () => {
  const file = tmpKbPath();
  const kb1 = new KnowledgeBase(file);
  kb1.learn('Where are you based?', 'Gwalior, India (remote).');
  const kb2 = new KnowledgeBase(file);
  assert.equal(kb2.findAnswer('Where are you based?')?.entry.answer, 'Gwalior, India (remote).');
  assert.equal(kb2.listEntries().length, 1);
});

test('local API requires token, health is open, fail-closed without token', async () => {
  const { kb, client, service } = makeService();
  await client.connect();
  const api = await startWhatsAppServer({
    service,
    knowledgeBase: kb,
    config: { whatsapp: { port: 0, mode: 'mock', apiTokenEnv: 'WHATSAPP_API_TOKEN' } },
    token: 'test-token',
    logger: { info() {}, error() {}, warn() {} }
  });
  try {
    const health = await fetch(`${api.url}/health`);
    assert.equal(health.status, 200);

    const unauthorized = await fetch(`${api.url}/api/whatsapp/pending`);
    assert.equal(unauthorized.status, 401);

    const pendingRes = await fetch(`${api.url}/api/whatsapp/questions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-whatsapp-token': 'test-token' },
      body: JSON.stringify({ from: 'api-recruiter', text: 'What is your GitHub?' })
    });
    const pendingJson = await pendingRes.json();
    assert.equal(pendingJson.status, 'pending');
    assert.ok(pendingJson.questionId);

    const replyRes = await fetch(`${api.url}/api/whatsapp/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-whatsapp-token': 'test-token' },
      body: JSON.stringify({ questionId: pendingJson.questionId, answer: 'https://github.com/sharaddh' })
    });
    const replyJson = await replyRes.json();
    assert.equal(replyJson.status, 'learned');

    const knowledgeRes = await fetch(`${api.url}/api/whatsapp/knowledge`, { headers: { 'x-whatsapp-token': 'test-token' } });
    const knowledgeJson = await knowledgeRes.json();
    assert.equal(knowledgeJson.entries.length, 1);
  } finally {
    await api.close();
  }

  const closedApi = await startWhatsAppServer({
    service,
    knowledgeBase: kb,
    config: { whatsapp: { port: 0, mode: 'mock', apiTokenEnv: 'WHATSAPP_API_TOKEN_DEFINITELY_UNSET_XYZ' } },
    logger: { info() {}, error() {}, warn() {} }
  });
  try {
    const res = await fetch(`${closedApi.url}/api/whatsapp/pending`, { headers: { 'x-whatsapp-token': 'anything' } });
    assert.equal(res.status, 401);
  } finally {
    await closedApi.close();
  }
});
