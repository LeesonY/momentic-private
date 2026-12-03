import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODEL_REASONING_EFFORTS, validateContract } from '@localqa/contracts';
import {
  createGateway,
  createOpenAIAdapter,
  createAnthropicAdapter,
} from '../dist/index.js';
import { createFrozenGateway } from '../../../apps/api/dist/frozen-model.js';
import { createWorkerModelOptions } from '../../orchestrator/dist/process-model.js';

const profile = {
  id: 'e7111111-1111-4111-8111-111111111111',
  version: 1,
  name: 'Reasoning effort wire',
  endpoint: 'https://effort.fixture.test/v1',
  configuredModelId: 'effort-wire',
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
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['done'],
  properties: { done: { type: 'boolean' } },
};
const input = {
  taskId: 'e7222222-2222-4222-8222-222222222222',
  profileId: profile.id,
  contextVersion: 1,
  role: 'executor',
  promptVersion: 'effort-test',
  purpose: 'decide',
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] },
    { role: 'user', content: [{ type: 'text', text: 'TASK' }] },
  ],
  approvedImageIds: [],
  toolSchemas: [],
  outputSchema: schema,
  timeoutMs: 1000,
};
const completion = () =>
  new Response(
    JSON.stringify({
      model: profile.configuredModelId,
      choices: [
        { finish_reason: 'stop', message: { content: '{"done":true}' } },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 10 },
    }),
    { status: 200 },
  );
const decideBody = async (config) => {
  let body;
  const result = await createGateway({
    profiles: [{ ...profile, ...config }],
    decryptKey: () => 'owned-wire-key',
    adapter: createOpenAIAdapter(async (_url, init) => {
      body = JSON.parse(init.body);
      return completion();
    }),
  }).generateDecision(input);
  assert.equal(result.requestResult, 'ok');
  return body;
};
const base = {
  name: 'm',
  endpoint: 'https://effort.fixture.test/v1',
  configuredModelId: 'm',
  adapter: 'openai_compatible',
  dataBoundary: 'external',
};

test('contracts accept the OpenAI effort levels, reject others, and patch clears with null', () => {
  assert.deepEqual(
    [...MODEL_REASONING_EFFORTS],
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  for (const reasoningEffort of MODEL_REASONING_EFFORTS)
    assert.equal(
      validateContract('ModelProfileCreate', { ...base, reasoningEffort })
        .success,
      true,
    );
  for (const reasoningEffort of ['ultra', 'HIGH', '', 3, null])
    assert.equal(
      validateContract('ModelProfileCreate', { ...base, reasoningEffort })
        .success,
      false,
    );
  assert.equal(
    validateContract('ModelProfilePatch', {
      expectedVersion: 1,
      reasoningEffort: null,
    }).success,
    true,
  );
});

test('an OpenAI-compatible call sends reasoning_effort only when the profile sets one', async () => {
  assert.equal(
    (await decideBody({ reasoningEffort: 'high' })).reasoning_effort,
    'high',
  );
  assert.equal('reasoning_effort' in (await decideBody({})), false);
});

test('capability probes carry the effort on OpenAI-compatible wires only', async () => {
  for (const [kind, factory] of [
    ['openai_compatible', createOpenAIAdapter],
    ['anthropic_messages', createAnthropicAdapter],
  ]) {
    let body;
    const adapter = factory(async (_url, init) => {
      body = JSON.parse(init.body);
      return new Response('{}', { status: 400 });
    });
    await adapter.probeCapability(
      {
        endpoint: profile.endpoint,
        model: profile.configuredModelId,
        apiKey: 'owned-wire-key',
        capability: 'nativeTools',
        maxOutputTokens: 256,
        reasoningEffort: 'low',
      },
      new AbortController().signal,
    );
    assert.equal(
      body.reasoning_effort,
      kind === 'openai_compatible' ? 'low' : undefined,
    );
  }
  const anthropic = createAnthropicAdapter(fetch).build({
    endpoint: profile.endpoint,
    model: profile.configuredModelId,
    purpose: 'decide',
    messages: input.messages,
    outputSchema: schema,
    tools: [],
    maxOutputTokens: 256,
    responseFormat: 'json_object',
    reasoningEffort: 'high',
  });
  assert.equal('reasoning_effort' in anthropic.body, false);
});

test('API frozen gateways and Worker bindings carry the frozen effort', async () => {
  const document = {
    ...profile,
    adapter: 'openai_compatible',
    reasoningEffort: 'xhigh',
  };
  delete document.kind;
  delete document.encryptedApiKey;
  delete document.approvedFallbackIds;
  let body;
  const frozen = createFrozenGateway(
    { document, apiKey: 'owned-wire-key' },
    async (_url, init) => {
      body = JSON.parse(init.body);
      return completion();
    },
  );
  assert.equal((await frozen.generateDecision(input)).requestResult, 'ok');
  assert.equal(body.reasoning_effort, 'xhigh');
  const options = createWorkerModelOptions({
    load: async (_id, version) => {
      const versioned = { ...document, version };
      if (version === 2) delete versioned.reasoningEffort;
      return { document: versioned, apiKey: 'owned-wire-key' };
    },
  });
  assert.equal((await options.profile(profile.id, 1)).reasoningEffort, 'xhigh');
  assert.equal(
    'reasoningEffort' in (await options.profile(profile.id, 2)),
    false,
  );
});

test('a profile can declare the 128k output ceiling of GPT-6.2 models', () => {
  for (const [maxOutputTokens, ok] of [
    [128000, true],
    [128001, false],
  ])
    assert.equal(
      validateContract('ModelProfileCreate', {
        ...base,
        maxOutputTokens,
        contextWindowTokens: 1050000,
      }).success,
      ok,
    );
});
