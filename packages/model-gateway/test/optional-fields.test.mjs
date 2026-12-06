import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGateway, createOpenAIAdapter } from '../dist/index.js';

const profile = {
  id: 'b5111111-1111-4111-8111-111111111111',
  version: 1,
  name: 'Filling model',
  endpoint: 'https://fill.fixture.test/v1',
  configuredModelId: 'fill-wire',
  kind: 'openai_compatible',
  dataBoundary: 'external',
  status: 'ready',
  responseFormat: 'json_schema',
  capabilities: {
    structuredOutput: true,
    nativeTools: true,
    imageInput: false,
  },
  encryptedApiKey: 'owned-key-marker',
  approvedFallbackIds: [],
};
// Shaped like SessionDecision: required action/rationale, optional question
// and title, nested cases through $defs with their own optional fields.
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'rationale', 'cases'],
  properties: {
    action: { type: 'string', enum: ['dispatch', 'ask'] },
    rationale: { type: 'string', minLength: 1 },
    question: { type: 'string', minLength: 1 },
    title: { type: 'string', maxLength: 60 },
    retryCaseIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
    cases: { type: 'array', items: { $ref: '#/$defs/Case' } },
  },
  $defs: {
    Case: {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { type: 'string', minLength: 1 },
        summary: { type: 'string', minLength: 1 },
        note: { type: ['string', 'null'] },
        retestOf: { type: 'string', format: 'uuid' },
      },
    },
  },
};
const input = {
  taskId: 'b5222222-2222-4222-8222-222222222222',
  profileId: profile.id,
  contextVersion: 1,
  role: 'planner',
  promptVersion: 'fill-test',
  purpose: 'decide',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'TASK' }] }],
  approvedImageIds: [],
  toolSchemas: [],
  outputSchema: schema,
  timeoutMs: 1000,
};
const decide = async (...outputs) => {
  let calls = 0;
  const record = await createGateway({
    profiles: [profile],
    decryptKey: () => 'owned-wire-key',
    adapter: createOpenAIAdapter(async () => {
      const content = outputs[Math.min(calls, outputs.length - 1)];
      calls += 1;
      return new Response(
        JSON.stringify({
          model: profile.configuredModelId,
          choices: [{ finish_reason: 'stop', message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200 },
      );
    }),
  }).generateDecision(input);
  return { record, calls };
};

test('empty optional fields are dropped instead of failing the whole decision', async () => {
  const { record, calls } = await decide(
    JSON.stringify({
      action: 'dispatch',
      rationale: '派发登录用例',
      question: '',
      title: null,
      retryCaseIds: null,
      cases: [{ title: '登录成功', summary: '', note: null }],
    }),
  );
  assert.equal(record.requestResult, 'ok');
  assert.equal(calls, 1, 'no repair round');
  assert.deepEqual(record.data, {
    action: 'dispatch',
    rationale: '派发登录用例',
    cases: [{ title: '登录成功', note: null }],
  });
});

test('an empty optional formatted field (retestOf "") is dropped, not repaired', async () => {
  const { record, calls } = await decide(
    JSON.stringify({
      action: 'dispatch',
      rationale: '派发新用例',
      cases: [{ title: '列表查询', retestOf: '' }],
    }),
  );
  assert.equal(record.requestResult, 'ok');
  assert.equal(calls, 1, 'no repair round');
  assert.deepEqual(record.data.cases, [{ title: '列表查询' }]);
});

test('required fields are never dropped: an empty required value still fails', async () => {
  const empty = JSON.stringify({
    action: 'dispatch',
    rationale: '',
    cases: [],
  });
  const { record } = await decide(empty, empty);
  assert.equal(record.requestResult, 'malformed');
  assert.ok(
    record.schemaErrorTrace.some((path) => path.startsWith('/rationale')),
  );
  const nested = JSON.stringify({
    action: 'dispatch',
    rationale: 'x',
    cases: [{ title: '' }],
  });
  assert.equal(
    (await decide(nested, nested)).record.requestResult,
    'malformed',
  );
});
