import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import {
  createGateway,
  createOpenAIAdapter,
  toOpenAIChatRequest,
} from '../dist/index.js';
import { OPENAI_INLINE_SCHEMA_MAX_BYTES } from '../dist/openai-wire-schema.js';
import { DECISION_SCHEMA, parametersForTool } from '../../agents/dist/index.js';
import rejectedKimiBody from './fixtures/kimi-rejected-decide-schema.json' with { type: 'json' };
import acceptedKimiBody from './fixtures/kimi-decide-schema-inlined-ok.json' with { type: 'json' };

const profileId = 'f3111111-1111-4111-8111-111111111111';
const taskId = 'f3222222-2222-4222-8222-222222222222';
const uuid = '11111111-1111-4111-8111-111111111111';

function profile(responseFormat) {
  return {
    id: profileId,
    version: 1,
    name: 'g3f',
    endpoint: 'https://model.g3f.test/v1',
    configuredModelId: 'g3f-model',
    kind: 'openai_compatible',
    dataBoundary: 'external',
    capabilities: {
      structuredOutput: true,
      nativeTools: true,
      imageInput: false,
    },
    responseFormat,
    status: 'ready',
    encryptedApiKey: 'slot',
    approvedFallbackIds: [],
  };
}

function schema(format) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['value'],
    properties: { value: { type: 'string', format } },
  };
}

function completion(content) {
  return new Response(
    JSON.stringify({
      id: 'local',
      model: 'g3f-model',
      choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function harness(responseFormat, contents, respond = completion) {
  const bodies = [];
  let sent = 0;
  const gateway = createGateway({
    profiles: [profile(responseFormat)],
    decryptKey: () => 'local-test-key',
    adapter: createOpenAIAdapter(async (_url, init) => {
      sent += 1;
      const body = JSON.parse(init.body);
      bodies.push(body);
      const content = contents[Math.min(sent - 1, contents.length - 1)];
      return respond(content, body);
    }),
  });
  return { gateway, bodies, sent: () => sent };
}

function decide(gateway, outputSchema, extra = {}) {
  return gateway.generateDecision({
    taskId,
    profileId,
    contextVersion: 1,
    role: 'executor',
    promptVersion: 'g3f',
    purpose: 'decide',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'repro' }] }],
    approvedImageIds: [],
    toolSchemas: extra.toolSchemas ?? [],
    outputSchema,
    timeoutMs: 1000,
    maxOutputTokens: 200,
    maxInputTokens: 4000,
    knownEvidenceIds: [],
    ...(extra.fallbackProfileId
      ? { fallbackProfileId: extra.fallbackProfileId }
      : {}),
  });
}

test('uuid and uri formats reject not-valid and accept a real value', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map((item) => String(item)).join(' '));
  };
  try {
    for (const format of ['uuid', 'uri']) {
      const bad = harness('json_schema', [
        JSON.stringify({ value: 'not-valid' }),
      ]);
      const rejected = await decide(bad.gateway, schema(format));
      assert.equal(bad.sent(), 2);
      assert.equal(rejected.requestResult, 'malformed');
      assert.equal(rejected.errorCode, 'VALIDATION_ERROR');
      assert.equal(rejected.data, null);
      assert.equal(rejected.providerCalls, 2);
      assert.equal(rejected.repairCount, 1);
      assert.equal(rejected.requests, 2);
      assert.equal(rejected.inputTokens, 8);
      assert.equal(rejected.outputTokens, 4);
      assert.equal(rejected.usageSource, 'reported');
      assert.equal(bad.bodies[0].response_format.type, 'json_schema');
      assert.equal(bad.bodies[0].response_format.json_schema.strict, false);

      const goodValue = format === 'uuid' ? uuid : 'https://example.com/a';
      const good = harness('json_schema', [
        JSON.stringify({ value: goodValue }),
      ]);
      const accepted = await decide(good.gateway, schema(format));
      assert.equal(good.sent(), 1);
      assert.equal(accepted.requestResult, 'ok');
      assert.equal(accepted.errorCode, null);
      assert.deepEqual(accepted.data, { value: goodValue });
      assert.equal(accepted.providerCalls, 1);
      assert.equal(accepted.repairCount, 0);
      assert.equal(accepted.requests, 1);
    }
    assert.equal(
      warnings.some((line) => line.includes('unknown format')),
      false,
    );
  } finally {
    console.warn = original;
  }
});

test('date-time and uri-reference have positive and negative samples', async () => {
  const cases = [
    ['date-time', '2026-10-05T00:00:00Z', 'not-valid'],
    ['uri-reference', '/docs/readme', 'http://exa mple.com/a'],
  ];
  for (const [format, goodValue, badValue] of cases) {
    const bad = harness('json_schema', [JSON.stringify({ value: badValue })]);
    const rejected = await decide(bad.gateway, schema(format));
    assert.equal(rejected.requestResult, 'malformed');
    assert.equal(rejected.errorCode, 'VALIDATION_ERROR');
    assert.equal(rejected.data, null);
    assert.equal(rejected.providerCalls, 2);
    assert.equal(rejected.repairCount, 1);
    assert.equal(bad.sent(), 2);

    const good = harness('json_schema', [JSON.stringify({ value: goodValue })]);
    const accepted = await decide(good.gateway, schema(format));
    assert.equal(accepted.requestResult, 'ok');
    assert.equal(accepted.errorCode, null);
    assert.deepEqual(accepted.data, { value: goodValue });
    assert.equal(accepted.providerCalls, 1);
    assert.equal(good.sent(), 1);
  }
});

test('one successful repair matches the two reported usage attempts', async () => {
  const run = harness('json_schema', [
    JSON.stringify({ value: 'not-valid' }),
    JSON.stringify({ value: uuid }),
  ]);
  const record = await decide(run.gateway, schema('uuid'));
  assert.equal(run.sent(), 2);
  assert.equal(record.requestResult, 'repaired');
  assert.equal(record.errorCode, null);
  assert.deepEqual(record.data, { value: uuid });
  assert.equal(record.repairCount, 1);
  assert.equal(record.providerCalls, 2);
  assert.equal(record.requests, 2);
  assert.equal(record.inputTokens, 8);
  assert.equal(record.outputTokens, 4);
  assert.equal(record.usageSource, 'reported');
});

test('const default examples and enum object fields are instance data', async () => {
  const label = { format: 'business-label', kind: 'invoice' };
  const schemas = [
    { type: 'object', const: label },
    { type: 'object', default: label },
    { type: 'object', examples: [label] },
    { type: 'object', enum: [label] },
    {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        label: { type: 'object' },
      },
      const: { id: uuid, label },
    },
  ];
  for (const outputSchema of schemas) {
    const payload = outputSchema.const ?? label;
    const run = harness('json_schema', [JSON.stringify(payload)]);
    const record = await decide(run.gateway, outputSchema);
    assert.equal(run.sent(), 1);
    assert.equal(record.requestResult, 'ok');
    assert.equal(record.errorCode, null);
    assert.deepEqual(record.data, payload);
    assert.equal(record.providerCalls, 1);
    assert.equal(record.repairCount, 0);
  }
});

test('unknown format nested in schema keywords sends nothing', async () => {
  const nested = { type: 'string', format: 'business-label' };
  const schemas = [
    { type: 'object', properties: { value: nested } },
    { type: 'array', items: nested },
    { type: 'array', items: [{ type: 'string', format: 'uuid' }, nested] },
    { type: 'array', additionalItems: nested },
    { type: 'array', contains: nested },
    { $defs: { Row: { properties: { id: nested } } }, $ref: '#/$defs/Row' },
    { definitions: { Row: { properties: { id: nested } } } },
    { patternProperties: { '^id$': nested } },
    { allOf: [{ type: 'object' }, { properties: { id: nested } }] },
    { anyOf: [{ type: 'string' }, nested] },
    { oneOf: [{ properties: { id: nested } }] },
    { not: nested },
    { if: { type: 'object' }, then: { properties: { id: nested } } },
    {
      dependencies: {
        a: { properties: { b: nested } },
        name: ['a'],
      },
    },
  ];
  for (const outputSchema of schemas) {
    const run = harness('json_schema', [JSON.stringify({ value: 'x' })]);
    const record = await decide(run.gateway, outputSchema);
    assert.equal(run.sent(), 0);
    assert.equal(record.providerCalls, 0);
    assert.equal(record.repairCount, 0);
    assert.equal(record.requestResult, 'malformed');
    assert.equal(record.errorCode, 'VALIDATION_ERROR');
    assert.equal(record.data, null);
  }
});

test('unsupported format and an illegal schema send nothing', async () => {
  const unknown = harness('json_schema', [JSON.stringify({ value: uuid })]);
  const unknownRecord = await decide(unknown.gateway, schema('not-a-format'));
  assert.equal(unknown.sent(), 0);
  assert.equal(unknownRecord.providerCalls, 0);
  assert.equal(unknownRecord.repairCount, 0);
  assert.equal(unknownRecord.requests, 0);
  assert.equal(unknownRecord.requestResult, 'malformed');
  assert.equal(unknownRecord.errorCode, 'VALIDATION_ERROR');
  assert.equal(unknownRecord.data, null);

  const illegal = harness('json_schema', [JSON.stringify({ value: 'x' })]);
  const illegalRecord = await decide(illegal.gateway, {
    type: 'object',
    required: { not: 'an array' },
  });
  assert.equal(illegal.sent(), 0);
  assert.equal(illegalRecord.providerCalls, 0);
  assert.equal(illegalRecord.repairCount, 0);
  assert.equal(illegalRecord.requestResult, 'malformed');
  assert.equal(illegalRecord.errorCode, 'VALIDATION_ERROR');
});

test('json_schema and native_tools keep their request shapes and the same format gate', async () => {
  const tools = [{ name: 'observe', parameters: { type: 'object' } }];
  for (const mode of ['json_schema', 'native_tools']) {
    const bad = harness(mode, [JSON.stringify({ value: 'not-valid' })]);
    const rejected = await decide(bad.gateway, schema('uuid'), {
      toolSchemas: tools,
    });
    assert.equal(rejected.requestResult, 'malformed');
    assert.equal(rejected.providerCalls, 2);
    assert.equal(bad.bodies[0].tools[0].function.name, 'observe');
    if (mode === 'json_schema') {
      assert.equal(bad.bodies[0].response_format.type, 'json_schema');
      assert.equal(bad.bodies[0].response_format.json_schema.strict, false);
    } else {
      assert.equal(Object.hasOwn(bad.bodies[0], 'response_format'), false);
    }

    const good = harness(mode, [JSON.stringify({ value: uuid })]);
    const accepted = await decide(good.gateway, schema('uuid'), {
      toolSchemas: tools,
    });
    assert.equal(accepted.requestResult, 'ok');
    assert.deepEqual(accepted.data, { value: uuid });
    assert.equal(accepted.providerCalls, 1);
    if (mode === 'native_tools') {
      assert.equal(Object.hasOwn(good.bodies[0], 'response_format'), false);
    }
  }
});

test('canonical ToolCall check still rejects a non-uuid after a schema without formats', async (t) => {
  // The in-memory provider replies immediately. Keep schema compilation and
  // scheduler delays out of the shared deadline across validation repairs.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const call = {
    done: false,
    toolCalls: [
      {
        name: 'click',
        args: {
          target: {
            snapshotId: 'not-valid',
            pageId: 'not-valid',
            nodeId: 'n1',
          },
        },
      },
    ],
  };
  const loose = harness('json_schema', [JSON.stringify(call)]);
  const rejected = await decide(loose.gateway, { type: 'object' });
  assert.equal(loose.sent(), 1);
  assert.equal(rejected.requestResult, 'malformed');
  assert.equal(rejected.errorCode, 'VALIDATION_ERROR');
  assert.equal(rejected.data, null);
  assert.equal(rejected.providerCalls, 1);
  assert.equal(rejected.repairCount, 0);

  const valid = {
    done: false,
    note: '点击按钮',
    toolCalls: [
      {
        name: 'click',
        args: {
          target: { snapshotId: uuid, pageId: uuid, nodeId: 'n1' },
        },
      },
    ],
  };
  const accepted = harness('json_schema', [JSON.stringify(valid)]);
  const record = await decide(accepted.gateway, DECISION_SCHEMA);
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.errorCode, null);
  assert.equal(record.providerCalls, 1);
  assert.deepEqual(record.data, valid);

  const formatted = harness('json_schema', [JSON.stringify(call)]);
  const stillBad = await decide(formatted.gateway, DECISION_SCHEMA);
  assert.equal(formatted.sent(), 3);
  assert.equal(stillBad.requestResult, 'malformed');
  assert.equal(stillBad.errorCode, 'VALIDATION_ERROR');
  assert.equal(stillBad.data, null);
  assert.equal(stillBad.repairCount, 2);
  assert.equal(stillBad.providerCalls, 3);
});

const kimiDecision = rejectedKimiBody.response_format.json_schema.schema;
const kimiTools = rejectedKimiBody.tools.map((tool) => tool.function);
const wireSchema = (body) => body.response_format.json_schema.schema;
const build = (outputSchema, tools = [], responseFormat) =>
  toOpenAIChatRequest({
    model: 'fixture-model',
    messages: [],
    maxOutputTokens: 200,
    outputSchema,
    tools,
    responseFormat,
  });

/** Independent graph check for these fixtures, which contain only local refs. */
function assertWireDag(root) {
  const seen = new Set();
  const active = new Set();
  const refs = new Set();
  function visit(node) {
    if (node === null || typeof node !== 'object') return;
    assert.ok(!active.has(node), 'recursive schema reference');
    if (seen.has(node)) return;
    active.add(node);
    if (typeof node.$ref === 'string') {
      const pointer = decodeURIComponent(node.$ref);
      assert.ok(pointer === '#' || pointer.startsWith('#/'), pointer);
      let target = root;
      const path = pointer === '#' ? [] : pointer.slice(2).split('/');
      for (const token of path) {
        const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
        assert.ok(Object.hasOwn(target, key), `unresolved ref: ${pointer}`);
        target = target[key];
      }
      refs.add(pointer);
      visit(target);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== '$defs' && key !== 'definitions') visit(value);
    }
    active.delete(node);
    seen.add(node);
  }
  visit(root);
  for (const map of ['$defs', 'definitions']) {
    for (const name of Object.keys(root[map] ?? {})) {
      const escape = name.replaceAll('~', '~0').replaceAll('/', '~1');
      assert.ok(refs.has(`#/${map}/${escape}`), `unused ${map}/${escape}`);
    }
  }
}

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

function assertInlined(root) {
  assert.doesNotMatch(JSON.stringify(root), /"(?:\$ref|\$defs|definitions)":/u);
}

const cutoffJsonValue = {
  anyOf: [
    { type: 'string' },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'null' },
    { type: 'array', items: {} },
    { type: 'object', additionalProperties: {} },
  ],
};

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

test('the rejected Kimi fixture inlines to the exact wire JSON of the accepted request', () => {
  const canonical = deepFreeze(structuredClone(kimiDecision));
  const input = JSON.stringify(canonical);
  const { response_format, tools } = build(canonical, kimiTools);
  assert.equal(Object.keys(canonical.$defs).length, 24);
  assert.throws(() => assertWireDag(canonical), /recursive schema reference/);
  const schema = response_format.json_schema.schema;
  assertInlined(schema);
  assert.equal(jsonBytes(schema), 9474);
  assert.equal(
    JSON.stringify({ response_format, tools }),
    JSON.stringify(acceptedKimiBody),
  );
  const toolCalls = schema.properties.toolCalls;
  assert.equal(toolCalls.maxItems, 4);
  assert.equal(toolCalls.items.oneOf.length, 17);
  const submitCase = toolCalls.items.oneOf.find(
    ({ properties }) => properties.name.const === 'submit_case',
  );
  assert.deepEqual(
    submitCase.properties.args.properties.candidate.properties.criteria.items
      .properties.expectedValue,
    cutoffJsonValue,
  );
  assert.deepEqual(
    tools,
    rejectedKimiBody.tools,
    'ref-free parameters are untouched',
  );
  assert.equal(
    JSON.stringify(canonical),
    input,
    'canonical request was not changed',
  );
});

test('an offline provider rejects even acyclic refs; the real adapter sends ref-free JSON and keeps toolCalls', async () => {
  const decision = {
    done: false,
    note: '点击按钮',
    toolCalls: [
      {
        name: 'click',
        args: { target: { snapshotId: uuid, pageId: uuid, nodeId: 'n1' } },
      },
    ],
  };
  const reply = (content, body) => {
    try {
      assertInlined(wireSchema(body));
      for (const tool of body.tools) assertInlined(tool.function.parameters);
    } catch {
      // Models the observed ref rejection, not Moonshot's full validator.
      return Response.json(
        {
          error: {
            type: 'invalid_request_error',
            message:
              "response_format.json_schema: At path 'properties.toolCalls.items': detected infinite recursion",
          },
        },
        { status: 400 },
      );
    }
    return completion(content);
  };
  const acyclic = {
    $defs: { Row: { type: 'object' } },
    type: 'object',
    properties: {
      toolCalls: { type: 'array', items: { $ref: '#/$defs/Row' } },
    },
  };
  assertWireDag(acyclic);
  assert.equal(
    reply('', {
      response_format: { json_schema: { schema: acyclic } },
      tools: [],
    }).status,
    400,
  );
  const run = harness('json_schema', [JSON.stringify(decision)], reply);
  const record = await decide(run.gateway, kimiDecision, {
    toolSchemas: kimiTools,
  });
  assert.equal(run.sent(), 1);
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.repairCount, 0);
  assert.equal(record.wireSchemaDiagnostics, undefined);
  assert.deepEqual(record.data, decision);
  assert.equal(run.bodies[0].response_format.type, 'json_schema');
  assert.deepEqual(
    run.bodies[0].response_format,
    acceptedKimiBody.response_format,
  );
});

test('recursive native tool parameters are separate schema roots in both tool-advertising modes', () => {
  const params = deepFreeze(parametersForTool('submit_case'));
  assert.throws(() => assertWireDag(params), /recursive schema reference/);
  const schema = {
    $ref: '#/$defs/JsonValue',
    $defs: { JsonValue: { type: 'boolean' } },
  };
  const tools = [{ name: 'submit_case', parameters: params }];
  for (const mode of ['json_schema', 'native_tools']) {
    const body = build(schema, tools, mode);
    const projected = body.tools[0].function.parameters;
    assertInlined(projected);
    const expectedValue =
      projected.properties.candidate.properties.criteria.items.properties
        .expectedValue;
    assert.deepEqual(expectedValue.anyOf.slice(-2), [
      { type: 'array', items: cutoffJsonValue },
      { type: 'object', additionalProperties: cutoffJsonValue },
    ]);
    if (mode === 'json_schema')
      assert.deepEqual(wireSchema(body), { type: 'boolean' });
    else assert.equal(Object.hasOwn(body, 'response_format'), false);
  }
  const jsonObject = build(schema, tools, 'json_object');
  assert.deepEqual(jsonObject.response_format, { type: 'json_object' });
  assert.equal(Object.hasOwn(jsonObject, 'tools'), false);
});

test('mutual and root cycles are cut before inlining shared and escaped local refs', () => {
  const a = { $ref: '#/$defs/A~1~0%20' };
  const b = { $ref: '#/definitions/B' };
  const shared = { $ref: '#/$defs/Shared' };
  const schema = {
    type: 'object',
    properties: {
      left: a,
      right: b,
      shared,
      root: { $ref: '#', description: 'recursive root' },
    },
    $defs: {
      'A/~ ': { properties: { b, shared } },
      Shared: { type: 'string', format: 'uuid' },
      Unreachable: { $ref: '#/$defs/Unreachable' },
    },
    definitions: {
      B: { properties: { a: { ...a, type: 'object' }, shared } },
      Unused: { const: 123 },
    },
  };
  const projected = wireSchema(build(schema));
  assertInlined(projected);
  const sharedSchema = schema.$defs.Shared;
  const bSchema = {
    properties: { a: { type: 'object' }, shared: sharedSchema },
  };
  assert.deepEqual(projected.properties, {
    left: { properties: { b: bSchema, shared: sharedSchema } },
    right: bSchema,
    shared: sharedSchema,
    root: { description: 'recursive root' },
  });
});

test('reachability follows schema positions, not const/default/examples/enum objects', () => {
  const instance = {
    $ref: '#/$defs/InstanceOnly',
    $defs: { business: 'unchanged' },
    'x-roles': ['business-label'],
  };
  const schema = {
    const: instance,
    default: instance,
    examples: [instance],
    enum: [instance],
    properties: {
      'x-result-schema': { $ref: '#/$defs/Prop' },
      tuple: { items: [true, { $ref: '#/$defs/Tuple' }] },
    },
    allOf: [{ if: {}, then: { $ref: '#/$defs/Conditional' } }],
    dependencies: {
      field: { $ref: '#/$defs/Dependency' },
      prop: ['other'],
    },
    $defs: {
      InstanceOnly: { type: 'string' },
      Prop: false,
      Tuple: { contains: { $ref: '#/$defs/Nested' } },
      Conditional: { type: 'object' },
      Dependency: {},
      Nested: { type: 'integer' },
    },
  };
  assert.deepEqual(wireSchema(build(schema)), {
    const: instance,
    default: instance,
    examples: [instance],
    enum: [instance],
    properties: {
      'x-result-schema': false,
      tuple: { items: [true, { contains: { type: 'integer' } }] },
    },
    allOf: [{ if: {}, then: { type: 'object' } }],
    dependencies: { field: {}, prop: ['other'] },
  });
  const noRefs = { type: 'object', $defs: { unused: {} } };
  assert.deepEqual(wireSchema(build(noRefs)), { type: 'object' });
});

test('acyclic ref siblings stay conjunctive, including pre-existing allOf', () => {
  const schema = {
    type: 'object',
    required: ['value'],
    properties: {
      value: {
        $ref: '#/definitions/Atom',
        maxLength: 4,
        pattern: '[a-z]+',
        allOf: [{ pattern: 'z$' }],
      },
    },
    definitions: { Atom: { type: 'string', minLength: 3, pattern: '^a' } },
  };
  const wire = wireSchema(build(schema));
  assertInlined(wire);
  assert.deepEqual(wire.properties.value, {
    maxLength: 4,
    pattern: '[a-z]+',
    allOf: [schema.definitions.Atom, { pattern: 'z$' }],
  });
  const ajv = new Ajv({ strict: false });
  for (const [value, expected] of [
    ['abz', true],
    ['bbz', false],
    ['abczs', false],
    ['abx', false],
    ['az', false],
  ]) {
    assert.equal(ajv.compile(schema)({ value }), expected);
    assert.equal(ajv.compile(wire)({ value }), expected);
  }
});

test('explicit legacy dialects keep refs when inlining would activate ignored siblings', () => {
  const draft07 = 'http://json-schema.org/draft-07/schema#';
  const pure = {
    $schema: draft07,
    $ref: '#/definitions/Value',
    definitions: { Value: { type: 'string' } },
  };
  assert.deepEqual(wireSchema(build(pure)), {
    $schema: draft07,
    type: 'string',
  });
  const withSibling = { ...pure, minLength: 2 };
  assert.deepEqual(wireSchema(build(withSibling)), withSibling);
  const nested = {
    $schema: draft07,
    type: 'object',
    properties: { value: { $ref: pure.$ref, minLength: 2 } },
    definitions: pure.definitions,
  };
  assert.deepEqual(wireSchema(build(nested)), nested);
  const modern = 'https://json-schema.org/draft/2020-12/schema';
  assert.deepEqual(wireSchema(build({ ...withSibling, $schema: modern })), {
    $schema: modern,
    minLength: 2,
    allOf: [{ type: 'string' }],
  });
});

test('OpenAPI explicit and implicit discriminator mappings keep their definition targets', () => {
  const $defs = {
    A: {
      type: 'object',
      properties: { kind: { const: 'A' } },
      required: ['kind'],
    },
    B: {
      type: 'object',
      properties: { kind: { const: 'B' } },
      required: ['kind'],
    },
    Alias: { $ref: '#/$defs/A' },
  };
  const oneOf = [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }];
  const explicit = {
    propertyName: 'kind',
    mapping: { A: '#/$defs/Alias', B: '#/$defs/B' },
  };
  const implicit = { propertyName: 'kind' };
  for (const discriminator of [explicit, implicit]) {
    const schema = deepFreeze({ oneOf, $defs, discriminator });
    assert.deepEqual(wireSchema(build(schema)), schema);
  }
});

const adapterBuild = (
  outputSchema,
  tools = [],
  responseFormat = 'json_schema',
) =>
  createOpenAIAdapter(() => {
    throw new Error('build must not send');
  }).build({
    endpoint: 'https://fixture.invalid/v1',
    model: 'fixture-model',
    purpose: 'decide',
    messages: [],
    maxOutputTokens: 200,
    outputSchema,
    tools,
    responseFormat,
  });

const sizeLimitNote = (target, toolIndex) => ({
  code: 'SCHEMA_INLINE_SIZE_LIMIT',
  target,
  ...(toolIndex === undefined ? {} : { toolIndex }),
  limitBytes: OPENAI_INLINE_SCHEMA_MAX_BYTES,
});

function expandingDag() {
  const defs = { N0: { type: 'string' } };
  const ref = (i) => ({ $ref: `#/$defs/N${i}` });
  for (let i = 1; i <= 36; i++)
    defs[`N${i}`] = {
      type: 'object',
      properties: { left: ref(i - 1), right: ref(i - 1) },
    };
  // Only a few KB before expansion; the full wire tree would be enormous.
  const pruned = { ...ref(36), $defs: defs };
  return { pruned, input: { ...pruned, $defs: { ...defs, Unused: {} } } };
}

test('the inline limit is inclusive and measures actual UTF-8 JSON per schema', () => {
  const small = { $ref: '#/$defs/Small', $defs: { Small: { type: 'object' } } };
  const inline = (description) => ({
    properties: { value: { type: 'string', description } },
  });
  const chunk = '汉🧪"\\\u0001';
  const chunkBytes = jsonBytes(chunk) - 2;
  for (const difference of [-1, 0, 1]) {
    const intendedBytes = OPENAI_INLINE_SCHEMA_MAX_BYTES + difference;
    const space = intendedBytes - jsonBytes(inline(''));
    const description =
      chunk.repeat(Math.floor(space / chunkBytes)) +
      'a'.repeat(space % chunkBytes);
    const expected = inline(description);
    assert.equal(jsonBytes(expected), intendedBytes);
    assert.ok(
      JSON.stringify(expected).length < OPENAI_INLINE_SCHEMA_MAX_BYTES,
      'not a UTF-16 length test',
    );
    const refs = { properties: { value: { $ref: '#/$defs/Value' } } };
    const target = expected.properties.value;
    const input = deepFreeze({ ...refs, $defs: { Value: target, Unused: {} } });
    const built = adapterBuild(input, [{ name: 'small', parameters: small }]);
    assert.deepEqual(built.body.tools[0].function.parameters, {
      type: 'object',
    });
    assert.equal(Object.hasOwn(built.body, 'wireSchemaDiagnostics'), false);
    if (difference > 0) {
      assert.deepEqual(wireSchema(built.body), {
        ...refs,
        $defs: { Value: target },
      });
      assert.deepEqual(built.wireSchemaDiagnostics, [
        sizeLimitNote('response_format'),
      ]);
    } else {
      assert.deepEqual(wireSchema(built.body), expected);
      assert.equal(built.wireSchemaDiagnostics, undefined);
    }
  }
});

test('an oversized expanded DAG keeps pruned refs without spilling into other schema roots', () => {
  const { pruned, input } = expandingDag();
  const small = { $ref: '#/$defs/N36', $defs: { N36: { type: 'object' } } };
  assert.ok(jsonBytes(input) < 6000);
  assertWireDag(pruned);
  const snapshot = JSON.stringify(deepFreeze(input));
  const tools = [
    { name: 'small', parameters: small },
    { name: 'large', parameters: input },
  ];
  for (const format of ['json_schema', 'native_tools']) {
    const built = adapterBuild(small, tools, format);
    if (format === 'json_schema')
      assert.deepEqual(wireSchema(built.body), { type: 'object' });
    else assert.equal(Object.hasOwn(built.body, 'response_format'), false);
    assert.deepEqual(built.body.tools[0].function.parameters, {
      type: 'object',
    });
    assert.deepEqual(built.body.tools[1].function.parameters, pruned);
    assert.deepEqual(built.wireSchemaDiagnostics, [
      sizeLimitNote('tool_parameters', 1),
    ]);
  }
  const jsonObject = adapterBuild(input, tools, 'json_object');
  assert.equal(Object.hasOwn(jsonObject.body, 'tools'), false);
  assert.equal(jsonObject.wireSchemaDiagnostics, undefined);
  assert.equal(JSON.stringify(input), snapshot);
});

test('inline limit yields one local diagnostic, not one per repair and never on the wire', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) =>
    warnings.push(JSON.parse(message)),
  );
  const { pruned, input } = expandingDag();
  const run = harness('json_schema', [
    JSON.stringify({ value: 'not-valid' }),
    JSON.stringify({ value: uuid }),
  ]);
  const record = await decide(run.gateway, schema('uuid'), {
    toolSchemas: [{ name: 'fixture_tool_name_not_logged', parameters: input }],
  });
  assert.equal(run.sent(), 2);
  assert.equal(record.requestResult, 'repaired');
  assert.deepEqual(record.data, { value: uuid });
  const diagnostics = [sizeLimitNote('tool_parameters', 0)];
  assert.deepEqual(record.wireSchemaDiagnostics, diagnostics);
  assert.deepEqual(warnings, [
    {
      event: 'model.wire_schema.inline_skipped',
      taskId,
      profileId,
      diagnostics,
    },
  ]);
  for (const body of run.bodies) {
    assert.equal(Object.hasOwn(body, 'wireSchemaDiagnostics'), false);
    assert.deepEqual(body.tools[0].function.parameters, pruned);
  }
});

test('inline limit diagnostics survive model fallback and duplicate targets are logged once', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) =>
    warnings.push(JSON.parse(message)),
  );
  const fallbackProfileId = 'f3333333-3333-4333-8333-333333333333';
  const { input } = expandingDag();
  for (const mode of ['json_schema', 'json_object']) {
    warnings.length = 0;
    const primary = {
      ...profile('json_schema'),
      approvedFallbackIds: [fallbackProfileId],
    };
    const fallback = { ...profile(mode), id: fallbackProfileId };
    const sent = [];
    const run = createGateway({
      profiles: [primary, fallback],
      decryptKey: () => 'local-test-key',
      adapter: createOpenAIAdapter(async (_url, init) => {
        sent.push(JSON.parse(init.body));
        if (sent.length === 1)
          return Response.json(
            { error: { message: 'fixture rate limit' } },
            { status: 429 },
          );
        return completion(JSON.stringify({ value: uuid }));
      }),
    });
    const record = await decide(run, schema('uuid'), {
      fallbackProfileId,
      toolSchemas: [{ name: 'fixture_tool', parameters: input }],
    });
    assert.equal(record.requestResult, 'ok');
    assert.equal(record.fallbackUsed, true);
    assert.deepEqual(
      sent.map((body) => body.response_format.type),
      ['json_schema', mode],
    );
    const diagnostics = [sizeLimitNote('tool_parameters', 0)];
    assert.deepEqual(record.wireSchemaDiagnostics, diagnostics);
    assert.deepEqual(warnings, [
      {
        event: 'model.wire_schema.inline_skipped',
        taskId,
        profileId,
        diagnostics,
      },
    ]);
  }
});

test('unhandled reference scopes are left intact rather than partially pruned', () => {
  for (const child of [
    { $ref: 'https://fixture.invalid/schema' },
    { $ref: '#/$defs/Missing' },
    { $ref: '#/$defs/Row/properties/id' },
    { $id: 'another-document', $ref: '#' },
    { $dynamicRef: '#nested' },
  ]) {
    const schema = deepFreeze({
      properties: { first: { $ref: '#/$defs/Row' }, child },
      $defs: { Row: { properties: { id: { type: 'string' } } }, Unused: {} },
    });
    assert.deepEqual(wireSchema(build(schema)), schema);
  }
});

test('a cycle cut never narrows a negative or overlapping wire decision', () => {
  const ajv = new Ajv({ strict: false });
  const ref = { $ref: '#/$defs/Node' };
  const node = (child) => ({
    type: 'object',
    properties: { child },
    required: ['child'],
  });
  for (const [keyword, child] of [
    ['not', { not: ref }],
    ['overlapping oneOf', { oneOf: [{ type: 'null' }, ref] }],
    ['if', { if: ref, then: { type: 'object' }, else: { type: 'null' } }],
  ]) {
    const schema = deepFreeze({
      type: 'object',
      required: ['entry'],
      properties: { entry: ref },
      $defs: { Node: node(child), Unused: {} },
    });
    const payload = { entry: { child: null } };
    assert.equal(ajv.compile(schema)(payload), true, keyword);
    const wire = wireSchema(build(schema));
    assert.deepEqual(wire, schema, `${keyword}: do not project this document`);
    assert.equal(ajv.compile(wire)(payload), true, keyword);
  }

  // Entry visits and relaxes Node first. The following NOT must see that
  // change through its retained reference too, not just when cutting a ref
  // directly inside its subtree.
  const reused = {
    type: 'object',
    properties: { entry: ref, guard: { not: ref } },
    required: ['entry', 'guard'],
    $defs: { Node: node({ anyOf: [{ type: 'null' }, ref] }) },
  };
  const payload = { entry: { child: null }, guard: { child: 42 } };
  assert.equal(ajv.compile(reused)(payload), true);
  assert.deepEqual(wireSchema(build(reused)), reused);
});

test('response validation still follows canonical recursion past the wire cutoff', async () => {
  const canonical = deepFreeze({
    type: 'object',
    properties: { entry: { $ref: '#/$defs/Chain' } },
    required: ['entry'],
    $defs: {
      Chain: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          next: { anyOf: [{ type: 'null' }, { $ref: '#/$defs/Chain' }] },
        },
        required: ['count', 'next'],
      },
    },
  });
  const valid = { entry: { count: 1, next: { count: 2, next: null } } };
  const invalid = { entry: { count: 1, next: { count: '2', next: null } } };
  const run = harness('json_schema', [
    JSON.stringify(invalid),
    JSON.stringify(valid),
  ]);
  const record = await decide(run.gateway, canonical);
  assert.equal(
    run.sent(),
    2,
    'wire could allow the first, local validation needs a repair',
  );
  assert.equal(record.requestResult, 'repaired');
  assert.equal(record.repairCount, 1);
  assert.deepEqual(record.data, valid);
  for (const body of run.bodies) {
    const wire = wireSchema(body);
    assertInlined(wire);
    assert.equal(new Ajv({ strict: false }).compile(wire)(invalid), true);
    assert.deepEqual(wire.properties.entry.properties.next.anyOf, [
      { type: 'null' },
      {},
    ]);
  }
  assert.deepEqual(canonical.$defs.Chain.properties.next.anyOf[1], {
    $ref: '#/$defs/Chain',
  });
});
