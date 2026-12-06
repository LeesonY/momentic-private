import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGateway, createOpenAIAdapter } from '../dist/index.js';

const profile = {
  id: 'a4111111-1111-4111-8111-111111111111',
  version: 1,
  name: 'Rejecting provider',
  endpoint: 'https://reject.fixture.test/v1',
  configuredModelId: 'reject-wire',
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
// Like the real plan/decision schemas: optional fields and string formats.
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['done'],
  properties: {
    done: { type: 'boolean' },
    url: { type: 'string', format: 'uri', maxLength: 200 },
  },
};
const input = {
  taskId: 'a4222222-2222-4222-8222-222222222222',
  profileId: profile.id,
  contextVersion: 1,
  role: 'planner',
  promptVersion: 'reject-test',
  purpose: 'decide',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'TASK' }] }],
  approvedImageIds: [],
  toolSchemas: [],
  outputSchema: schema,
  timeoutMs: 1000,
};
const gateway = (respond) => {
  const bodies = [];
  return {
    bodies,
    gateway: createGateway({
      profiles: [profile],
      decryptKey: () => 'owned-wire-key',
      adapter: createOpenAIAdapter(async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return respond(bodies.length);
      }),
    }),
  };
};
const completion = (content) =>
  new Response(
    JSON.stringify({
      model: profile.configuredModelId,
      choices: [{ finish_reason: 'stop', message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
    { status: 200 },
  );

test('json_schema is sent non-strict so optional fields and formats are accepted', async () => {
  const h = gateway(() => completion('{"done":true}'));
  const record = await h.gateway.generateDecision(input);
  assert.equal(record.requestResult, 'ok');
  assert.equal(h.bodies[0].response_format.type, 'json_schema');
  assert.equal(h.bodies[0].response_format.json_schema.strict, false);
  assert.deepEqual(h.bodies[0].response_format.json_schema.schema, schema);
});

test('a refused request records the provider status; malformed output does not', async () => {
  const refused = gateway(
    () =>
      new Response('{"error":{"message":"Invalid schema"}}', { status: 400 }),
  );
  const rejected = await refused.gateway.generateDecision(input);
  assert.equal(rejected.requestResult, 'malformed');
  assert.equal(rejected.errorCode, 'VALIDATION_ERROR');
  assert.equal(rejected.providerStatus, 400);
  assert.equal(rejected.providerCalls, 1, 'a refused request is not repaired');

  const down = gateway(() => new Response('bad gateway', { status: 502 }));
  const unavailable = await down.gateway.generateDecision(input);
  assert.equal(unavailable.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(unavailable.providerStatus, 502);

  const wrong = gateway(() => completion('{"done":"yes"}'));
  const malformed = await wrong.gateway.generateDecision(input);
  assert.equal(malformed.requestResult, 'malformed');
  assert.equal('providerStatus' in malformed, false);
});

test('an explicit json_schema 400 is diagnosed without switching wire formats', async () => {
  const h = gateway(() =>
    Response.json(
      {
        error: {
          type: 'invalid_request_error',
          message: 'response_format.json_schema rejected by fixture validator',
        },
      },
      { status: 400 },
    ),
  );
  const record = await h.gateway.generateDecision(input);
  assert.equal(record.requestResult, 'malformed');
  assert.equal(record.errorCode, 'VALIDATION_ERROR');
  assert.equal(record.providerStatus, 400);
  assert.equal(record.providerCalls, 1);
  assert.equal(record.repairCount, 0);
  assert.match(record.rawOutput, /response_format\.json_schema/u);
  assert.deepEqual(
    h.bodies.map((body) => body.response_format.type),
    ['json_schema'],
  );
});

test('the structured-output probe uses a schema shaped like real calls', async () => {
  const h = gateway(() =>
    completion(
      '{"structuredOutput":true,"nativeTools":false,"imageInput":false}',
    ),
  );
  await h.gateway.capabilityProbe(profile.id, 1000);
  const probe = h.bodies.find(
    (body) => body.response_format?.type === 'json_schema',
  );
  assert.ok(probe, 'structured-output probe was sent');
  const probeSchema = probe.response_format.json_schema.schema;
  assert.equal(probe.response_format.json_schema.strict, false);
  assert.ok(!probeSchema.required.includes('note'), 'has an optional field');
  assert.equal(probeSchema.properties.source.format, 'uri');
  assert.equal(probeSchema.properties.note.maxLength, 200);
});
