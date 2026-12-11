import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAnthropicAdapter,
  createGateway,
  createOpenAIAdapter,
  redactMessages,
  redactText,
} from '../dist/index.js';
import { isSensitiveKey } from '../dist/redact.js';

const id = 'f3111111-1111-4111-8111-111111111111';
const taskId = 'f3222222-2222-4222-8222-222222222222';
const profile = {
  id,
  version: 1,
  name: 'private local fixture',
  endpoint: 'https://fixture-model.invalid',
  configuredModelId: 'MiniMax-M3',
  kind: 'anthropic_messages',
  dataBoundary: 'external',
  capabilities: {
    structuredOutput: false,
    nativeTools: false,
    imageInput: false,
  },
  responseFormat: 'json_object',
  // An untested compatibility profile may advertise json_object before
  // capabilityProbe has promoted it to ready. Real T26 uses this route.
  status: 'untested',
  encryptedApiKey: 'dummy-test-secret',
  approvedFallbackIds: [],
};
const decision = {
  taskId,
  profileId: id,
  contextVersion: 1,
  role: 'executor',
  promptVersion: 't30',
  purpose: 'decide',
  approvedImageIds: [],
  messages: [
    {
      role: 'user',
      content: [{ type: 'text', text: 'Return strict fixture schema' }],
    },
  ],
  toolSchemas: [],
  maxInputTokens: 12000,
  maxOutputTokens: 400,
  timeoutMs: 5000,
  outputSchema: {
    type: 'object',
    required: ['done', 'toolCalls'],
    additionalProperties: false,
    properties: {
      done: { type: 'boolean' },
      toolCalls: { type: 'array' },
    },
  },
};
function envelope(text, stopReason = 'end_turn') {
  return new Response(
    JSON.stringify({
      type: 'message',
      model: 'MiniMax-M3',
      stop_reason: stopReason,
      content: [{ type: 'text', text }],
      usage: { input_tokens: 57, output_tokens: 40 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}
function fixture(responses) {
  let calls = 0;
  const sent = [];
  const adapter = createAnthropicAdapter(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    const response = responses[Math.min(calls, responses.length - 1)];
    calls++;
    return response();
  });
  return {
    gateway: createGateway({
      profiles: [profile],
      decryptKey: () => 'never-echo-test-key',
      adapter,
    }),
    calls: () => calls,
    sent,
  };
}

function observationsIn(body, property) {
  return body.messages.flatMap(({ content }) =>
    content
      .filter(({ text }) => text?.startsWith(`{"${property}":`))
      .map(({ text }) => text),
  );
}

const credentialSnippet = JSON.stringify({
  credentials: { username: 'fixture-bundle-user', code: 'fixture-bundle-code' },
  status: '公共片段',
});
const maskedUrl = 'https://page.fixture.test/refunds?access_token=[redacted]';
const snapshot = {
  snapshotId: 'f3333333-3333-4333-8333-333333333333',
  displayUrl: 'https://page.fixture.test/refunds',
  nodes: [
    { nodeId: 'status', text: `状态：${credentialSnippet}；保留此后缀。` },
    { nodeId: 'link', text: maskedUrl, name: '打开退款明细' },
    { nodeId: 'button', text: '精确查询', role: 'button' },
  ],
};
const maskedSnapshot = {
  ...snapshot,
  nodes: [
    {
      ...snapshot.nodes[0],
      text: '状态：{"credentials":"[redacted]","status":"公共片段"}；保留此后缀。',
    },
    ...snapshot.nodes.slice(1),
  ],
};
const textPart = (text) => ({ type: 'text', text });

for (const kind of ['openai_compatible', 'anthropic_messages']) {
  for (const role of ['planner', 'executor']) {
    test(`redaction keeps the HTTP envelope and nested ${role} JSON intact (${kind})`, async () => {
      const planner = role === 'planner';
      // Same boundaries as Worker: one JSON text part for Planner context
      // (including double-encoded sources), and a separate tool observation
      // part after DISPATCHED for Executor.
      const observation = (page) =>
        planner
          ? {
              observations: [page],
              sources: [{ kind: 'inferred', text: JSON.stringify(page) }],
              remainingCases: 8,
            }
          : {
              observation: page,
              assignedCase: { title: '检查退款', requiresLogin: false },
              instruction: '保留最后一条指令',
            };
      const messages = [
        { role: 'system', content: [textPart('只返回决策 JSON')] },
        ...(planner
          ? []
          : [{ role: 'user', content: [textPart('按退款用例继续')] }]),
        {
          role: planner ? 'user' : 'tool',
          content: [
            ...(planner ? [] : [textPart('DISPATCHED {"executed":true}')]),
            textPart(JSON.stringify(observation(snapshot))),
          ],
        },
      ];
      const expected = observation(maskedSnapshot);
      const property = planner ? 'observations' : 'observation';
      const calls = [];
      const adapter = (
        kind === 'openai_compatible'
          ? createOpenAIAdapter
          : createAnthropicAdapter
      )(async (_url, init) => {
        const body = JSON.parse(init.body);
        const [prompt] = observationsIn(body, property);
        let valid = true;
        try {
          JSON.parse(prompt);
        } catch {
          valid = false;
        }
        calls.push({ wire: init.body, body, valid });
        // Offline service that returns a schema-valid answer only when it
        // can use the structured task. Syntax damage is not an HTTP error.
        const answer = valid
          ? '{"done":true,"toolCalls":[]}'
          : 'unusable observation';
        return kind === 'openai_compatible'
          ? new Response(
              JSON.stringify({ choices: [{ message: { content: answer } }] }),
            )
          : envelope(answer);
      });
      const record = await createGateway({
        profiles: [{ ...profile, kind }],
        decryptKey: () => 'fixture-gateway-header-key',
        adapter,
      }).generateDecision({
        ...decision,
        messages,
        purpose: planner ? 'plan' : 'decide',
        role,
      });
      assert.deepEqual(
        calls.map(({ valid }) => valid),
        [true],
        `HTTP JSON parsed but the inner prompt did not (result=${record.requestResult}/${record.errorCode})`,
      );
      const [{ wire, body }] = calls;
      assert.equal(record.requestResult, 'ok');
      assert.equal(record.repairCount, 0);
      assert.deepEqual(observationsIn(body, property).map(JSON.parse), [
        expected,
      ]);
      const diagnostic = JSON.parse(record.outboundRedacted);
      assert.deepEqual(observationsIn(diagnostic, property).map(JSON.parse), [
        expected,
      ]);
      assert.doesNotMatch(
        wire,
        /fixture-bundle-(?:user|code)|fixture-gateway-header-key/u,
      );
      assert.doesNotMatch(
        record.outboundRedacted,
        /fixture-bundle-(?:user|code)|fixture-gateway-header-key/u,
      );
      if (!planner) assert.match(wire, /DISPATCHED/u);
    });
  }
}

test('structured redaction preserves encoded JSON and sibling fields around an already masked URL', () => {
  const input = {
    before: '前缀',
    escaped: JSON.stringify({
      credentials: {
        username: 'fixture-inner-user',
        code: 'fixture-inner-code',
      },
      url: maskedUrl.replace('[redacted]', '%5Bredacted%5D'),
      after: '未丢失',
    }),
    after: '外层最后字段',
  };
  const result = JSON.parse(redactText(JSON.stringify(input)));
  assert.deepEqual(
    { ...result, escaped: JSON.parse(result.escaped) },
    {
      before: '前缀',
      escaped: { credentials: '[redacted]', url: maskedUrl, after: '未丢失' },
      after: '外层最后字段',
    },
  );
});

test('a parsed document never returns overwritten raw values from duplicate keys', () => {
  const duplicate = `{"notes":"password=fixture-hidden-value","notes":"保留","credentials":{"username":"fixture-hidden-user"},"credentials":"[redacted]"}`;
  for (const source of [duplicate, `观察：${duplicate}。`]) {
    const clean = redactText(source);
    assert.doesNotMatch(clean, /fixture-hidden/u);
    const body = clean.startsWith('观察：') ? clean.slice(3, -1) : clean;
    assert.deepEqual(JSON.parse(body), {
      notes: '保留',
      credentials: '[redacted]',
    });
  }
});

test('duplicate escaped keys also fall back safely; public byte content is not rebuilt', () => {
  const source = String.raw`{ "marker": "prefix", "o\u0077ner": "A", "owner": "B", "notes": "A\u0042" }`;
  assert.equal(redactText(source), source);
  const unsafe = String.raw`{"creden\u0074ials":{"username":"fixture-escaped-private"},"name":"A","name":"B"}`;
  const output = redactText(JSON.stringify({ source: unsafe, status: 'kept' }));
  assert.doesNotMatch(output, /fixture-escaped-private/u);
  assert.equal(JSON.parse(output).status, 'kept');
});

test('structured redaction keeps public numeric tokens exact when another field changes', () => {
  const source =
    '{"orderId":9007199254740993,"delta":1.0e+3,"pin":881234,"raw":77881234567890123}';
  assert.equal(
    redactText(source, ['77881234567890123']),
    '{"orderId":9007199254740993,"delta":1.0e+3,"pin":"[redacted]","raw":"[redacted]"}',
  );
});

test('assignment scans keep their boundaries and restart for each decoded leaf', () => {
  const word = 'R'.repeat(12_000);
  const known = 'fixture-known-value';
  const original = [
    `${word}token=public_literal; page_token=kept; 页面password=fixture-first; done=ok`,
    '._x . a_p i . k_e y=fixture-alias; tab=kept',
    String.raw`prefix "public\u0044ata": token=fixture-after-public; "api\u002ekey":"fixture-escaped"; status: kept`,
    'https://fixture.test/?api.key=fixture-query;page=2&filter=kept#access_token=[redacted]',
    'Cookie: sid=fixture-cookie; theme=dark\nAuthorization: api.key: fixture-peer',
    `Basic abcdef012345 eyJabcdefghi.abcdefghi.abcdefghi ${known}`,
    'password=fixture-next-leaf',
  ];
  const expected = [
    `${word}token=public_literal; page_token=kept; 页面password=[redacted]; done=ok`,
    '._x . a_p i . k_e y=[redacted]; tab=kept',
    String.raw`prefix "public\u0044ata": token=[redacted]; "api\u002ekey":"[redacted]"; status: kept`,
    'https://fixture.test/?api.key=[redacted];page=2&filter=kept#access_token=[redacted]',
    'Cookie: [redacted]; theme=dark\nAuthorization: api.key: [redacted]',
    'Basic [redacted] [redacted] [redacted]',
    'password=[redacted]',
  ];
  const encode = (entries) => JSON.stringify({ entries, status: 'kept' });
  const messages = [{ role: 'tool', content: [textPart(encode(original))] }];
  for (let iteration = 0; iteration < 2; iteration++) {
    const result = redactMessages(messages, [], [known]);
    assert.equal(result.messages[0].content[0].text, encode(expected));
    assert.equal(result.redactionCount, 1);
    assert.equal(redactText('未配置凭据 ' + known), '未配置凭据 ' + known);
  }
});

test('structure, free-text layers and known values stay covered together', () => {
  const known = 'fixture "known"/认证';
  const input = JSON.stringify({
    credentials: [
      { username: 'fixture-array-user', code: 'fixture-array-code' },
    ],
    keys: {
      'db-password': 'fixture-key-suffix',
      'one time code': 'fixture-otp',
    },
    prose: [
      '等待：credentials: {"username":"fixture-prose-user","code":"fixture-prose-code"}；状态保留',
      `Cookie: sid=fixture-cookie; theme=dark\nAuthorization: Bearer fixture-bearer-token`,
      `target=${encodeURIComponent(known)} 和 ${known}`,
      'password=\'fixture-quoted {"comment":"fixture-inner-tail"} fixture-tail\'；公共说明',
      'https://page.fixture.test/?access_token=fixture-query&tab=2#access_token=fixture-fragment',
    ],
    max_tokens: 400,
    sessionTimeoutMs: 42,
  });
  const sanitized = redactMessages(
    [{ role: 'user', content: [textPart(input)] }],
    [],
    [known],
  );
  assert.equal(sanitized.redactionCount, 1);
  const output = sanitized.messages[0].content[0].text;
  assert.doesNotMatch(
    output,
    /fixture-(?:array|key|otp|prose|cookie|bearer|quoted|inner|tail|query|fragment|%22known)/u,
  );
  assert.ok(!output.includes('fixture%20%22known'));
  assert.ok(!output.includes('fixture \\"known'));
  const parsed = JSON.parse(output);
  assert.deepEqual(parsed.credentials, ['[redacted]']);
  assert.equal(parsed.keys['db-password'], '[redacted]');
  assert.deepEqual(parsed.prose.slice(0, 2), [
    '等待：credentials: [redacted]；状态保留',
    'Cookie: [redacted]; theme=dark\nAuthorization: [redacted]',
  ]);
  assert.match(parsed.prose[3], /公共说明/u);
  assert.match(parsed.prose[4], /&tab=2#/u);
  assert.equal(parsed.max_tokens, 400);
  assert.equal(parsed.sessionTimeoutMs, 42);
  assert.equal(redactText(output), output);
});

test('known matches do not disable query or structural redaction', async () => {
  const query = 'https://page.fixture.test/?access_token=fixture-query&tab=2';
  const prose = '收到 {"one time code":"fixture-otp","value":123456}。';
  const clean = redactText(`${query}\n${prose}`, ['token', '123456']);
  assert.doesNotMatch(clean, /fixture-query|fixture-otp|123456/u);
  assert.match(
    clean,
    /&tab=2\n收到 \{"one time code":"\[redacted\]","value":\[redacted\]\}。/u,
  );

  // The provider may echo a fragment in an error response. Keep that
  // diagnostic safe even when the known API key overlaps the query label.
  const out = await createGateway({
    profiles: [{ ...profile, kind: 'openai_compatible' }],
    decryptKey: () => 'token',
    adapter: createOpenAIAdapter(
      async () => new Response(query, { status: 401 }),
    ),
  }).generateDecision(decision);
  assert.equal(out.providerStatus, 401);
  assert.doesNotMatch(out.rawOutput, /fixture-query/u);
  assert.match(out.rawOutput, /&tab=2/u);
});

test('a registered JSON credential bundle is removed before descending into its leaves', () => {
  const bundle =
    '{"username":"fixture-bundle-user","code":"fixture-bundle-code"}';
  const source = JSON.stringify({
    text: bundle,
    excerpt: `凭证包 ${bundle} 后缀`,
    status: '完成',
  });
  const clean = redactText(source, [bundle]);
  assert.deepEqual(JSON.parse(clean), {
    text: '[redacted]',
    // In free text an exact match gets the original plain marker. The
    // surrounding JSON document and its string value remain valid.
    excerpt: '凭证包 [redacted] 后缀',
    status: '完成',
  });
});

test('headers and query values cannot skip structured children inside a partial regex match', () => {
  const clean = redactText(
    'Cookie: metadata={"xApiKey":"fixture-cookie","theme":"dark"}; keep=2\n' +
      'https://page.fixture.test/?access_token={"xApiKey": "fixture-query"}&tab=2\n' +
      'https://page.fixture.test/?access_token=[redacted]{}{"xApiKey": "fixture-query-tail"}&tab=3',
  );
  assert.equal(
    clean,
    'Cookie: [redacted]; keep=2\n' +
      'https://page.fixture.test/?access_token=[redacted]&tab=2\n' +
      'https://page.fixture.test/?access_token=[redacted]&tab=3',
  );
});

test('request diagnostics mask images and serialized values without changing the wire body', async () => {
  const url = new URL(
    'https://page.fixture.test/?access_token=fixture-schema&tab=2',
  );
  const imageId = 'f3555555-5555-4555-8555-555555555555';
  let body;
  const out = await createGateway({
    profiles: [
      {
        ...profile,
        kind: 'openai_compatible',
        responseFormat: 'json_schema',
        capabilities: {
          structuredOutput: true,
          nativeTools: false,
          imageInput: true,
        },
      },
    ],
    decryptKey: () => 'fixture-provider-key',
    resolveArtifact: () => ({
      bytes: Buffer.from('ABCDEF'),
      mediaType: 'image/png',
    }),
    adapter: createOpenAIAdapter(async (_url, init) => {
      body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"done":true,"toolCalls":[]}' } }],
        }),
      );
    }),
  }).generateDecision({
    ...decision,
    outputSchema: { ...decision.outputSchema, examples: [url] },
    messages: [
      {
        role: 'user',
        content: [textPart('检查此图'), { type: 'image', artifactId: imageId }],
      },
    ],
    approvedImageIds: [imageId],
    sensitiveValues: ['QUJD'],
  });
  assert.equal(out.requestResult, 'ok');
  assert.equal(
    body.messages[0].content[1].image_url.url,
    'data:image/png;base64,QUJDREVG',
  );
  assert.deepEqual(body.response_format.json_schema.schema.examples, [
    url.href,
  ]);
  const diagnostic = JSON.parse(out.outboundRedacted);
  assert.equal(
    diagnostic.messages[0].content[1].image_url.url,
    'data:image;base64,[redacted]',
  );
  assert.deepEqual(diagnostic.response_format.json_schema.schema.examples, [
    'https://page.fixture.test/?access_token=[redacted]&tab=2',
  ]);
  assert.doesNotMatch(
    out.outboundRedacted,
    /QUJD|REVG|fixture-schema|fixture-provider-key/u,
  );
});

test('T30 invalid JSON receives two bounded repairs and records only safe shape metadata', async () => {
  const h = fixture([
    () => envelope('not-json'),
    () => envelope('still-not-json'),
    () => envelope('{broken'),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.requestResult, 'malformed');
  assert.equal(out.errorCode, 'VALIDATION_ERROR');
  assert.equal(out.validationFailureKind, 'invalid_json');
  assert.equal(out.providerCalls, 3);
  assert.deepEqual(out.outputShapeTrace, [
    'other_text',
    'other_text',
    'json_object_unclosed',
  ]);
  assert.equal(out.repairCount, 2);
  assert.equal(out.outputShapeDiagnostics?.length, 3);
  assert.equal(out.outputShapeDiagnostics?.[0]?.lengthBucket, '1-64');
  assert.equal(out.outputShapeDiagnostics?.[0]?.containsCodeFence, false);
  assert.equal(out.outputShapeDiagnostics?.[0]?.hasOpeningBrace, false);
  assert.equal(out.outputShapeDiagnostics?.[0]?.hasClosingBrace, false);
  assert.equal(out.outputShapeDiagnostics?.[0]?.finishReason, 'unknown');
  assert.equal(out.outputShapeDiagnostics?.[0]?.contentChannel, 'unknown');
  assert.equal(out.outputShapeDiagnostics?.[0]?.toolCallCount, 'unknown');
  assert.equal(out.usageSource, 'reported');
  assert.equal(out.inputTokens, 171);
  assert.equal(out.outputTokens, 120);
  assert.equal(h.calls(), 3);
  assert.equal(
    JSON.stringify(out.validationFailureKind).includes('not-json'),
    false,
  );
});

test('OpenAI malformed-output diagnostics include only safe shape buckets and completion metadata', async () => {
  const openAiProfile = {
    ...profile,
    kind: 'openai_compatible',
    configuredModelId: 'fixture-openai',
    capabilities: {
      ...profile.capabilities,
      structuredOutput: true,
    },
  };
  const gateway = createGateway({
    profiles: [openAiProfile],
    decryptKey: () => 'fixture-openai-key',
    adapter: createOpenAIAdapter(
      async () =>
        new Response(
          JSON.stringify({
            model: 'fixture-openai',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'I cannot return the required JSON.',
                  tool_calls: [],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  });
  const out = await gateway.generateDecision({
    ...decision,
    profileId: openAiProfile.id,
  });
  assert.equal(out.requestResult, 'malformed');
  assert.deepEqual(out.outputShapeTrace, [
    'other_text',
    'other_text',
    'other_text',
  ]);
  assert.deepEqual(out.outputShapeDiagnostics, [
    {
      lengthBucket: '1-64',
      containsCodeFence: false,
      hasOpeningBrace: false,
      hasClosingBrace: false,
      finishReason: 'stop',
      contentChannel: 'nonempty',
      toolCallCount: 'none',
    },
    {
      lengthBucket: '1-64',
      containsCodeFence: false,
      hasOpeningBrace: false,
      hasClosingBrace: false,
      finishReason: 'stop',
      contentChannel: 'nonempty',
      toolCallCount: 'none',
    },
    {
      lengthBucket: '1-64',
      containsCodeFence: false,
      hasOpeningBrace: false,
      hasClosingBrace: false,
      finishReason: 'stop',
      contentChannel: 'nonempty',
      toolCallCount: 'none',
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(out.outputShapeDiagnostics),
    /I cannot return|required JSON/u,
  );
});

test('OpenAI malformed envelope field types are reported as unknown, not absent', async () => {
  const openAiProfile = {
    ...profile,
    kind: 'openai_compatible',
    configuredModelId: 'fixture-openai',
    capabilities: {
      ...profile.capabilities,
      structuredOutput: true,
    },
  };
  const gateway = createGateway({
    profiles: [openAiProfile],
    decryptKey: () => 'fixture-openai-key',
    adapter: createOpenAIAdapter(
      async () =>
        new Response(
          JSON.stringify({
            model: 'fixture-openai',
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: 5, tool_calls: {} },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  });
  const out = await gateway.generateDecision({
    ...decision,
    profileId: openAiProfile.id,
  });
  assert.equal(out.requestResult, 'malformed');
  assert.equal(out.outputShapeDiagnostics?.[0]?.contentChannel, 'unknown');
  assert.equal(out.outputShapeDiagnostics?.[0]?.toolCallCount, 'unknown');
});

test('OpenAI finish_reason=length fails closed as truncated without format repair', async () => {
  let calls = 0;
  const openAiProfile = {
    ...profile,
    kind: 'openai_compatible',
    configuredModelId: 'fixture-openai',
    capabilities: {
      ...profile.capabilities,
      structuredOutput: true,
    },
  };
  const gateway = createGateway({
    profiles: [openAiProfile],
    decryptKey: () => 'fixture-openai-key',
    adapter: createOpenAIAdapter(async () => {
      calls++;
      return new Response(
        JSON.stringify({
          model: 'fixture-openai',
          choices: [
            calls === 1
              ? {
                  finish_reason: 'length',
                  message: { role: 'assistant', content: '{"done":false' },
                }
              : { finish_reason: 'length' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  });
  const out = await gateway.generateDecision({
    ...decision,
    profileId: openAiProfile.id,
  });
  assert.equal(out.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(out.requestResult, 'malformed');
  assert.equal(out.repairCount, 0);
  assert.equal(out.providerCalls, 1);
  assert.equal(calls, 1);
  assert.equal(out.outputShapeDiagnostics?.[0]?.finishReason, 'length');
  const noMessage = await gateway.generateDecision({
    ...decision,
    profileId: openAiProfile.id,
  });
  assert.equal(noMessage.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(noMessage.repairCount, 0);
  assert.equal(noMessage.providerCalls, 1);
  assert.equal(noMessage.outputShapeDiagnostics?.[0]?.finishReason, 'length');
  assert.equal(
    noMessage.outputShapeDiagnostics?.[0]?.contentChannel,
    'unknown',
  );
  assert.equal(noMessage.outputShapeDiagnostics?.[0]?.toolCallCount, 'unknown');
});

test('T30 Schema mismatch remains bounded after two decision repairs', async () => {
  const h = fixture([
    () => envelope('{"done":"yes","toolCalls":[]}'),
    () => envelope('{"done":12,"toolCalls":[]}'),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.validationFailureKind, 'schema_mismatch');
  assert.equal(out.requestResult, 'malformed');
  assert.deepEqual(out.outputShapeTrace, [
    'json_object_balanced_invalid',
    'json_object_balanced_invalid',
    'json_object_balanced_invalid',
  ]);
  assert.equal(out.repairCount, 2);
  assert.equal(out.providerCalls, 3);
});

test('T30 canonical tool target check fails locally with no extra provider retry', async () => {
  const h = fixture([
    () =>
      envelope(
        JSON.stringify({
          done: false,
          toolCalls: [
            {
              name: 'click',
              args: {
                target: {
                  snapshotId: 'untrusted',
                  pageId: 'untrusted',
                  nodeId: 'n1',
                },
              },
            },
          ],
        }),
      ),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.validationFailureKind, 'tool_contract_mismatch');
  assert.equal(out.repairCount, 0);
  assert.equal(out.providerCalls, 1);
  assert.equal(h.calls(), 1);
});

test('T30 successful format repair retains successful result and both provider usage entries', async () => {
  const h = fixture([
    () => envelope('not-json'),
    () => envelope('{"done":true,"toolCalls":[]}'),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.requestResult, 'repaired');
  assert.equal(out.errorCode, null);
  assert.equal(out.validationFailureKind, undefined);
  assert.deepEqual(out.data, { done: true, toolCalls: [] });
  assert.equal(out.repairCount, 1);
  assert.equal(out.providerCalls, 2);
});

test('T30 one exact fenced JSON document satisfies the same schema with no paid repair call', async () => {
  const h = fixture([
    () => envelope('```json\n{"done":true,"toolCalls":[]}\n```'),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.requestResult, 'repaired');
  assert.deepEqual(out.data, { done: true, toolCalls: [] });
  assert.equal(out.providerCalls, 1);
  assert.equal(out.repairCount, 0);
});

test('T30 prose or multiple fenced documents cannot be extracted into executable model actions', async () => {
  for (const untrusted of [
    'Here is the answer: {"done":true,"toolCalls":[]}',
    '```json\n{"done":true,"toolCalls":[]}\n```\n```json\n{"done":true,"toolCalls":[]}\n```',
    '```python\n{"done":true,"toolCalls":[]}\n```',
    '```json\n{"done":true,"toolCalls":[]}\n```\nstray ```',
  ]) {
    const h = fixture([() => envelope(untrusted)]);
    const out = await h.gateway.generateDecision(decision);
    assert.equal(out.requestResult, 'malformed');
    assert.equal(out.validationFailureKind, 'invalid_json');
    assert.equal(out.providerCalls, 3);
    assert.equal(out.repairCount, 2);
    assert.equal(out.data, null);
  }
});

test('T30 one unique fenced JSON object inside prose recovers only after strict schema validation', async () => {
  const h = fixture([
    () =>
      envelope(
        'Answer follows:\n```json\n{"done":true,"toolCalls":[]}\n```\nNo other code block.',
      ),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.requestResult, 'repaired');
  assert.equal(out.errorCode, null);
  assert.deepEqual(out.data, { done: true, toolCalls: [] });
  assert.equal(out.providerCalls, 1);
  assert.equal(out.repairCount, 0);
  assert.equal(out.outputShapeDiagnostics?.[0]?.containsCodeFence, true);
});

test('T31 one-time JSON repair uses strict grammar when original response is an unclosed object', async () => {
  const h = fixture([
    () => envelope('{"done":false,"toolCalls":['),
    () => envelope('{"done":true,"toolCalls":[]}'),
  ]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.requestResult, 'repaired');
  assert.equal(out.providerCalls, 2);
  assert.equal(out.repairCount, 1);
  assert.equal(h.sent.length, 2);
  const parts = h.sent[1].messages.flatMap((message) => message.content);
  const strictRepair = parts.some(
    (part) =>
      part.type === 'text' &&
      part.text.includes('JSON.parse') &&
      part.text.includes('双引号') &&
      part.text.includes('toolCalls') &&
      part.text.includes('不能臆造目标'),
  );
  assert.equal(strictRepair, true);
  assert.equal(out.outputShapeTrace, undefined);
});

test('T31 malformed and schema mismatched replies receive different bounded repair grammar', async () => {
  const h = fixture([
    () => envelope('{"done":"yes","toolCalls":[]}'),
    () => envelope('{"done":true,"toolCalls":[]}'),
  ]);
  const result = await h.gateway.generateDecision(decision);
  assert.equal(result.requestResult, 'repaired');
  assert.equal(h.sent.length, 2);
  const texts = h.sent[1].messages
    .flatMap((message) => message.content)
    .filter((part) => part.type === 'text')
    .map((part) => part.text);
  assert.equal(
    texts.some((part) => part.includes('字段类型及必填字段')),
    true,
  );
  assert.equal(
    texts.some((part) => part.includes('不能改写测试期望')),
    false,
  );
});

test('T30 max_tokens is a completed upstream response and must not trigger another paid model request', async () => {
  const h = fixture([() => envelope('{"done":false', 'max_tokens')]);
  const out = await h.gateway.generateDecision(decision);
  assert.equal(out.requestResult, 'malformed');
  assert.equal(out.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(out.providerCalls, 1);
  assert.equal(out.repairCount, 0);
  assert.equal(out.usageSource, 'reported');
  assert.equal(out.inputTokens, 57);
  assert.equal(out.outputTokens, 40);
  assert.equal(out.rawOutput, '');
  assert.equal(h.calls(), 1);
});

test('T30 finite timeout aborts one request and never auto-retries an unknown-settlement call', async () => {
  let received = 0;
  const adapter = createAnthropicAdapter(async (_url, init) => {
    received++;
    return await new Promise((_resolve, reject) => {
      if (init.signal.aborted)
        return reject(
          Object.assign(new Error('aborted'), { name: 'AbortError' }),
        );
      init.signal.addEventListener(
        'abort',
        () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
  });
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'dummy-local-only',
    adapter,
  });
  const out = await gateway.generateDecision({ ...decision, timeoutMs: 30 });
  assert.equal(out.requestResult, 'timeout');
  assert.equal(out.errorCode, 'MODEL_TIMEOUT');
  assert.equal(out.providerCalls, 1);
  assert.equal(out.repairCount, 0);
  assert.equal(received, 1);
});

const reviewKinds = ['openai_compatible', 'anthropic_messages'];
const reviewCompletion = { done: true, toolCalls: [] };
const reviewInstruction = '保留最后一条指令';
const reviewPage = {
  snapshotId: snapshot.snapshotId,
  pageId: 'f3444444-4444-4444-8444-444444444444',
  url: snapshot.displayUrl,
  title: '检查退款',
  status: 200,
  truncated: false,
  nodes: [
    { nodeId: 'status', role: 'status', name: '格式提示', text: '公开提示' },
  ],
};

function reviewMessages(payload) {
  return [{ role: 'user', content: [textPart(JSON.stringify(payload))] }];
}

// Run the real Gateway and adapter with an offline fetch double. Capture the
// actual serialized HTTP body independently of the Gateway's diagnostic copy.
async function reviewCall(
  kind,
  input = {},
  { apiKey = 'fixture-gateway-header-key', respond } = {},
) {
  const sent = [];
  const createAdapter =
    kind === 'openai_compatible' ? createOpenAIAdapter : createAnthropicAdapter;
  const adapter = createAdapter(async (_url, init) => {
    sent.push(init.body);
    if (respond) return respond();
    const answer = JSON.stringify(reviewCompletion);
    return kind === 'anthropic_messages'
      ? envelope(answer)
      : new Response(
          JSON.stringify({ choices: [{ message: { content: answer } }] }),
        );
  });
  const record = await createGateway({
    profiles: [{ ...profile, kind }],
    decryptKey: () => apiKey,
    adapter,
  }).generateDecision({ ...decision, ...input });
  assert.equal(sent.length, 1);
  assert.equal(record.providerCalls, 1);
  assert.equal(record.repairCount, 0);
  return { wire: sent[0], record };
}

function reviewPrompts({ wire, record }, property = 'observation') {
  const parse = (body, source) => {
    const prompts = observationsIn(JSON.parse(body), property);
    assert.equal(prompts.length, 1, `${source}: expected one JSON text part`);
    return JSON.parse(prompts[0]);
  };
  return {
    wire: parse(wire, 'wire'),
    diagnostic: parse(record.outboundRedacted, 'diagnostic'),
  };
}

function assertReviewRefusal(record) {
  assert.equal(record.requestResult, 'not_configured');
  assert.equal(record.errorCode, 'MODEL_NOT_CONFIGURED');
  assert.equal(record.providerStatus, 401);
  assert.equal(record.data, null);
}

test('Gateway v3 dotted API-key alias is masked in all six review cases', async (t) => {
  const source =
    '{"password":"unset","api.key":"fixture-dotted-key","publicStatus":"kept"}';
  const safe =
    '{"password":"[redacted]","api.key":"[redacted]","publicStatus":"kept"}';
  const prefix = 'upstream reply: ';
  for (const kind of reviewKinds) {
    for (const [name, before, after] of [
      ['401 with prose', prefix + source, prefix + safe],
      ['pure JSON 401 control', source, safe],
    ]) {
      await t.test(`${kind}: ${name}`, async () => {
        const { record } = await reviewCall(
          kind,
          {},
          {
            respond: () => new Response(before, { status: 401 }),
          },
        );
        assertReviewRefusal(record);
        assert.equal(record.rawOutput, after);
      });
    }
    await t.test(`${kind}: observation string`, async () => {
      const call = await reviewCall(kind, {
        messages: reviewMessages({
          observation: { ...reviewPage, text: prefix + source },
          instruction: reviewInstruction,
        }),
      });
      assert.equal(call.record.requestResult, 'ok');
      assert.deepEqual(
        [call.wire, call.record.outboundRedacted].map((body) =>
          body.includes('fixture-dotted-key'),
        ),
        [false, false],
        'neither wire nor diagnostic may contain the original value',
      );
      const expected = {
        observation: { ...reviewPage, text: prefix + safe },
        instruction: reviewInstruction,
      };
      assert.deepEqual(reviewPrompts(call), {
        wire: expected,
        diagnostic: expected,
      });
    });
  }
});

test('text and structured key matching share normalized aliases without masking public keys', () => {
  const aliases = [
    'APi.KeY',
    'x__aPi.KeY',
    'auth__access-Token',
    'c.s.r.f-TOKEN',
    'client.SECRET',
    '  private-.KEY_  ',
    'x.CaRd.nUmBeR',
    'one time.code',
    'Proxy.verification_Code',
    'refreshToken',
    'otp',
    'db-password',
  ];
  const publicKeys = [
    'tokenCount',
    'max_tokens',
    'sessionTimeoutMs',
    'api.key.count',
    'api.keyDisplay',
    'extra.api.key',
  ];
  const source = Object.fromEntries([
    ...aliases.map((key) => [key, 'fixture-private-alias']),
    ...publicKeys.map((key) => [key, 'public-value']),
  ]);
  const safe = Object.fromEntries([
    ...aliases.map((key) => [key, '[redacted]']),
    ...publicKeys.map((key) => [key, 'public-value']),
  ]);
  assert.deepEqual(JSON.parse(redactText(JSON.stringify(source))), safe);
  assert.equal(
    redactText(`prefix ${JSON.stringify(source)} suffix`),
    `prefix ${JSON.stringify(safe)} suffix`,
  );
  assert.equal(
    redactText('upstream x.Api-Key=fixture-private-alias; keep'),
    'upstream x.Api-Key=[redacted]; keep',
  );
  assert.equal(
    redactText(
      'url https://fixture.invalid/?API.KEY=fixture-private-alias&public=kept',
    ),
    'url https://fixture.invalid/?API.KEY=[redacted]&public=kept',
  );
});

test('normalized text labels keep v2 boundaries and do not hide adjacent values', async (t) => {
  const fixtures = [
    [
      'next line starts another label',
      'api.key:\npassword: fixture-next-value',
      'api.key:\npassword: [redacted]',
    ],
    [
      'next line starts another normalized label',
      'api.key:\r\n  x.api.key: fixture-next-value',
      'api.key:\r\n  x.api.key: [redacted]',
    ],
    [
      'actual continuation value',
      'api.key:\n  fixture-continuation\nstatus: kept',
      'api.key:\n  [redacted]\nstatus: kept',
    ],
    [
      'legacy spaced suffix',
      'upstream {"mfa.verification code":"fixture-value","mfa.one time code":"fixture-other"}',
      'upstream {"mfa.verification code":"[redacted]","mfa.one time code":"[redacted]"}',
    ],
    [
      'leading key punctuation after a word',
      'command --api.key=fixture-cli-value; status=kept',
      'command --api.key=[redacted]; status=kept',
    ],
    [
      'public quoted field ending in a key-like phrase',
      'upstream {"supports API key":true,"api.key":"fixture-dotted"}',
      'upstream {"supports API key":true,"api.key":"[redacted]"}',
    ],
    [
      'new query alias preserves a semicolon sibling',
      '?access.token=fixture-query;status=kept&tab=2',
      '?access.token=[redacted];status=kept&tab=2',
    ],
  ];
  for (const [name, before, after] of fixtures)
    await t.test(name, () => assert.equal(redactText(before), after));
});

test('Gateway v4 does not swallow the next label in observation or 401 prose', async (t) => {
  for (const kind of reviewKinds) {
    for (const [line, gap] of [
      ['same line', ' '],
      ['separate lines', '\n'],
    ]) {
      const text = `upstream reply: api.key:${gap}xApiKey: fixture-next-value; status: kept`;
      const safe = `upstream reply: api.key:${gap}xApiKey: [redacted]; status: kept`;
      await t.test(`${kind}: ${line} observation`, async () => {
        const call = await reviewCall(kind, {
          messages: reviewMessages({
            observation: { ...reviewPage, text },
            instruction: reviewInstruction,
          }),
        });
        assert.equal(call.record.requestResult, 'ok');
        const expected = {
          observation: { ...reviewPage, text: safe },
          instruction: reviewInstruction,
        };
        assert.deepEqual(reviewPrompts(call), {
          wire: expected,
          diagnostic: expected,
        });
      });
      await t.test(`${kind}: ${line} 401`, async () => {
        const { record } = await reviewCall(
          kind,
          {},
          {
            respond: () => new Response(text, { status: 401 }),
          },
        );
        assertReviewRefusal(record);
        assert.equal(record.rawOutput, safe);
      });
    }
  }
});

test('Gateway v4 distinguishes adjacent aliases from actual quoted or bare values', () => {
  for (const [alias, label] of [
    ['X.AP_i-Key', 'X.AP_i-Key'],
    ['refreshToken', 'refreshToken'],
    ['db-password', 'db-password'],
    ['One Time.Code', 'One Time.Code'],
    ['db-password', '"db-password"'],
    ["service's password", `"service's password"`],
    ['access.token', String.raw`\"access.token\"`],
  ]) {
    assert.ok(isSensitiveKey(alias), alias);
    for (const first of [':', '=']) {
      for (const second of [':', '=']) {
        for (const gap of ['', ' ']) {
          const quotedKey = label.endsWith('"');
          const escaped = label.endsWith('\\"');
          const prefix = `api.key${first}${gap}${label}${second}${gap}`;
          const marker = escaped
            ? String.raw`\"[redacted]\"`
            : quotedKey
              ? '"[redacted]"'
              : '[redacted]';
          for (const value of [
            'fixture-credential',
            '"fixture credential words"',
            "'fixture credential words'",
          ])
            assert.equal(
              redactText(`${prefix}${value}; status: kept`),
              `${prefix}${marker}; status: kept`,
            );
        }
      }
    }
  }
  for (const [before, after] of [
    [
      'api.key:otp=access.token: fixture-credential; status: kept',
      'api.key:otp=access.token: [redacted]; status: kept',
    ],
    [
      'api.key: fixture-first password: fixture-second; status: kept',
      'api.key: [redacted] password: [redacted]; status: kept',
    ],
    [
      'api.key: "xApiKey: fixture credential words"; status: kept',
      'api.key: [redacted]; status: kept',
    ],
    [
      "api.key='password=fixture credential words'; status: kept",
      'api.key=[redacted]; status: kept',
    ],
    [
      'api.key:\n  "xApiKey: fixture credential words"; status: kept',
      'api.key:\n  [redacted]; status: kept',
    ],
    [
      String.raw`api.key: \"xApiKey: fixture credential words\"; status: kept`,
      'api.key: [redacted]; status: kept',
    ],
    [
      'Authorization: xApiKey: fixture-next-value; status: kept',
      'Authorization: xApiKey: [redacted]; status: kept',
    ],
    [
      'Authorization: xApiKey="fixture credential words"; status: kept',
      'Authorization: xApiKey=[redacted]; status: kept',
    ],
    [
      'Cookie: xApiKey: fixture-next-value; status: kept',
      'Cookie: xApiKey: [redacted]; status: kept',
    ],
    [
      'Cookie: sid=fixture-cookie-value; theme=dark',
      'Cookie: [redacted]; theme=dark',
    ],
    [
      'Authorization: xApiKey: fixture multiword header value; status: kept',
      'Authorization: [redacted]; status: kept',
    ],
  ]) {
    assert.equal(redactText(before), after);
    assert.equal(redactText(after), after);
  }
});

test('Gateway v5 masks escaped JSON keys in prefixed 401 and observation text', async (t) => {
  const secret = 'fixture-dotted-value';
  const expectedFields = {
    password: '[redacted]',
    'api.key': '[redacted]',
    publicStatus: 'kept',
  };
  for (const kind of reviewKinds) {
    for (const [name, key, prefix] of [
      ['escaped key with prose', String.raw`api\u002ekey`, 'upstream reply: '],
      ['literal key with prose', 'api.key', 'upstream reply: '],
      ['escaped key in a complete document', String.raw`api\u002ekey`, ''],
    ]) {
      const text = `${prefix}{"password":"unset","${key}":"${secret}","publicStatus":"kept"}`;
      const check = (safe) => {
        assert.doesNotMatch(safe, /fixture-dotted-value/u);
        assert.ok(safe.startsWith(prefix));
        assert.deepEqual(JSON.parse(safe.slice(prefix.length)), expectedFields);
      };
      await t.test(`${kind}: ${name} / 401`, async () => {
        const { record } = await reviewCall(
          kind,
          {},
          {
            respond: () => new Response(text, { status: 401 }),
          },
        );
        assertReviewRefusal(record);
        check(record.rawOutput);
      });
      await t.test(`${kind}: ${name} / observation`, async () => {
        const call = await reviewCall(kind, {
          messages: reviewMessages({
            observation: { ...reviewPage, text },
            instruction: reviewInstruction,
          }),
        });
        assert.equal(call.record.requestResult, 'ok');
        assert.deepEqual(
          [call.wire, call.record.outboundRedacted].map((body) =>
            body.includes(secret),
          ),
          [false, false],
          'neither wire nor diagnostic may contain the original value',
        );
        for (const prompt of Object.values(reviewPrompts(call))) {
          const { text: safe, ...page } = prompt.observation;
          assert.deepEqual(page, reviewPage);
          assert.equal(prompt.instruction, reviewInstruction);
          check(safe);
        }
      });
    }
  }
});

test('Gateway v5 decodes only quoted key tokens and preserves their source spelling', () => {
  for (const key of [
    String.raw`api\u002ekey`,
    String.raw`\u0078\u002eAPI-KEY`,
    String.raw`one\ttime\u0020code`,
    String.raw`service\"password`,
    String.raw`service\\password`,
    String.raw`service\/password`,
  ]) {
    assert.ok(isSensitiveKey(JSON.parse(`"${key}"`)), key);
    const prefix = `Reply { "api\\u002ekeyCount": "A\\u0042", "${key}" : `;
    const suffix = ' , "publicStatus": "kept" } tail';
    const before = `${prefix}"fixture value with spaces"${suffix}`;
    const after = `${prefix}"[redacted]"${suffix}`;
    assert.equal(redactText(before), after);
    assert.equal(redactText(after), after);
  }
  for (const text of [
    String.raw`Enter the literal text { "title":"a\"b", "label":"A\u0042" }`,
    String.raw`Reply "api\u00ZZkey":"public"; status: kept`,
    String.raw`Reply "api\\u002ekey":"public"; status: kept`,
  ])
    assert.equal(redactText(text), text);
  const cases = [
    [
      String.raw`api.key: "api\u002ekey": fixture-next; status: kept`,
      String.raw`api.key: "api\u002ekey": "[redacted]"; status: kept`,
    ],
    [
      String.raw`"api\u002ekey": xApiKey: "fixture next words"; status: kept`,
      String.raw`"api\u002ekey": xApiKey: [redacted]; status: kept`,
    ],
    [
      String.raw`Reply: "api\u002ekey": db/password: "fixture next words"; status: kept`,
      String.raw`Reply: "api\u002ekey": db/password: [redacted]; status: kept`,
    ],
    [
      String.raw`Reply: "api\u002ekey"=db\password="fixture next words"; status: kept`,
      String.raw`Reply: "api\u002ekey"=db\password=[redacted]; status: kept`,
    ],
    [
      String.raw`Reply: "api\u002ekey": https://fixture.invalid/password:synthetic; status: kept`,
      String.raw`Reply: "api\u002ekey": "[redacted]"; status: kept`,
    ],
  ];
  for (const [input, expected] of cases)
    assert.equal(redactText(input), expected);
});

test('duplicate-key text fallback cannot return an unsafe decoded field', async (t) => {
  const payloads = [
    [
      'dotted alias',
      '{"v":1,"v":2,"api.key":"fixture-duplicate-dotted"}',
      [],
      '{"v":1,"v":2,"api.key":"[redacted]"}',
    ],
    [
      'dotted alias also registered',
      '{"v":1,"v":2,"api.key":"fixture-duplicate-dotted"}',
      ['api.key'],
    ],
    [
      'nested encoded dotted alias',
      `{ "v":1,"v":2,"nested":${JSON.stringify(JSON.stringify({ 'x.api.key': 'fixture-duplicate-encoded' }))} }`,
      [],
      String.raw`{ "v":1,"v":2,"nested":"{\"x.api.key\":\"[redacted]\"}" }`,
    ],
    [
      'doubly encoded API key',
      `{"v":1,"v":2,"source":${JSON.stringify(JSON.stringify({ leaf: JSON.stringify({ xApiKey: 'fixture-duplicate-deep' }) }))}}`,
      [],
    ],
    [
      'known string split by a Unicode escape',
      String.raw`{"v":1,"v":2,"notes":"fixture-registered-key & fixture-registere\u0064-key"}`,
      ['fixture-registered-key'],
    ],
  ];
  for (const kind of reviewKinds) {
    // A dotted key the text rules can now safely mask leaves the duplicate
    // document intact; ambiguous cases still fail closed as a leaf marker.
    for (const [
      name,
      leaf,
      sensitiveValues,
      expected = '"[redacted]"',
    ] of payloads) {
      await t.test(`${kind}: ${name}`, async () => {
        const call = await reviewCall(kind, {
          messages: reviewMessages({
            observation: { leaf },
            instruction: reviewInstruction,
          }),
          sensitiveValues,
        });
        for (const prompt of Object.values(reviewPrompts(call))) {
          assert.equal(prompt.observation.leaf, expected);
          assert.equal(prompt.instruction, reviewInstruction);
        }
        const { record } = await reviewCall(
          kind,
          {},
          {
            ...(sensitiveValues[0] ? { apiKey: sensitiveValues[0] } : {}),
            respond: () => new Response(leaf, { status: 401 }),
          },
        );
        assertReviewRefusal(record);
        assert.equal(record.rawOutput, expected);
      });
    }
  }
});

test('a bracket inside a quoted cookie value does not remove its public suffix', async (t) => {
  const text = 'Cookie: "sessionId=fixture{chunk"; theme=dark\nSTATUS: kept';
  const expected = 'Cookie: [redacted]; theme=dark\nSTATUS: kept';
  for (const kind of reviewKinds)
    await t.test(kind, async () => {
      const call = await reviewCall(kind, {
        messages: reviewMessages({ observation: { text } }),
      });
      for (const prompt of Object.values(reviewPrompts(call)))
        assert.equal(prompt.observation.text, expected);
    });
});

test('Gateway v2 review #1 masks a malformed console credentials container', async (t) => {
  // Synthetic recorder `[log]` output from the review, at the same boundary
  // as the Worker's initial Executor JSON text (observation.console), without
  // starting a browser or importing the Worker.
  const samples = [
    [
      'malformed credentials',
      '[log] credentials: {entry:{"code":"fixture-log-code"}} 保留',
      true,
    ],
    [
      'valid credentials',
      '[log] credentials: {"entry":{"code":"fixture-log-code"}} 保留',
      true,
    ],
    [
      'public assignment',
      '[log] publicData: {entry:{"code":"fixture-log-code"}} 保留',
      false,
    ],
  ];
  for (const kind of reviewKinds) {
    for (const [name, line, sensitive] of samples) {
      await t.test(`${kind}: ${name}`, async () => {
        const payload = {
          observation: { ...reviewPage, console: [line] },
          instruction: reviewInstruction,
        };
        const call = await reviewCall(kind, {
          messages: reviewMessages(payload),
        });
        assert.equal(call.record.requestResult, 'ok');
        const prompts = reviewPrompts(call);
        if (sensitive) {
          assert.doesNotMatch(call.wire, /fixture-log-code/u, 'wire');
          assert.doesNotMatch(
            call.record.outboundRedacted,
            /fixture-log-code/u,
            'diagnostic',
          );
        }
        for (const [source, prompt] of Object.entries(prompts)) {
          const { console: lines, ...page } = prompt.observation;
          assert.deepEqual(page, reviewPage, source);
          assert.equal(prompt.instruction, reviewInstruction, source);
          assert.equal(lines.length, 1, source);
          if (sensitive) {
            // The baseline leaves trailing braces but does not leak the value.
            assert.match(
              lines[0],
              /^\[log\] credentials: \[redacted\](?:\}\})? 保留$/u,
              source,
            );
          } else {
            assert.equal(lines[0], line, source);
          }
        }
      });
    }
  }
});

test('Gateway v2 review #2 masks original registered spans and native JSON subtrees', async (t) => {
  // Match the exact originals, not a pre-normalized copy of the inner JSON.
  const known = 'fixture-A9! {"plain": "fixture-known-child"}';
  const bundle =
    '{"username":"fixture-bundle-user","code":"fixture-bundle-code"}';
  for (const kind of reviewKinds) {
    await t.test(`${kind}: prose-JSON span and 401 echo`, async () => {
      const span = `echo ${known} afterwards`;
      const payload = { observation: { span, exactLeaf: known } };
      const call = await reviewCall(
        kind,
        { messages: reviewMessages(payload), sensitiveValues: [known] },
        {
          apiKey: known,
          respond: () =>
            new Response(`upstream echoed ${known} afterwards`, {
              status: 401,
            }),
        },
      );
      assertReviewRefusal(call.record);
      const expected = {
        observation: {
          span: 'echo [redacted] afterwards',
          exactLeaf: '[redacted]',
        },
      };
      assert.deepEqual(
        { ...reviewPrompts(call), rawOutput: call.record.rawOutput },
        {
          wire: expected,
          diagnostic: expected,
          rawOutput: 'upstream echoed [redacted] afterwards',
        },
      );
    });
    await t.test(`${kind}: native registered subtree`, async () => {
      const payload = {
        fixturePayload: true,
        payload: JSON.parse(bundle),
        status: 'ok',
      };
      const call = await reviewCall(kind, {
        messages: reviewMessages(payload),
        sensitiveValues: [bundle],
      });
      assert.equal(call.record.requestResult, 'ok');
      const expected = { ...payload, payload: '[redacted]' };
      assert.deepEqual(reviewPrompts(call, 'fixturePayload'), {
        wire: expected,
        diagnostic: expected,
      });
    });
  }
});

test('Gateway v2 review #3 masks xApiKey in malformed and valid 401 diagnostics', async (t) => {
  for (const kind of reviewKinds) {
    for (const password of ['unset', '"unset"']) {
      await t.test(
        `${kind}: ${password === 'unset' ? 'malformed' : 'valid'}`,
        async () => {
          const body = `upstream reply: {"password": ${password}, "xApiKey": "fixture-proxy-key", "publicStatus": "kept"}`;
          const { record } = await reviewCall(
            kind,
            {},
            {
              respond: () => new Response(body, { status: 401 }),
            },
          );
          assertReviewRefusal(record);
          assert.doesNotMatch(record.rawOutput, /unset|fixture-proxy-key/u);
          assert.match(record.rawOutput, /"password":\s*"\[redacted\]"/u);
          assert.match(record.rawOutput, /"xApiKey":\s*"\[redacted\]"/u);
          assert.match(record.rawOutput, /"publicStatus":\s*"kept"/u);
        },
      );
    }
  }
});

test('Gateway v2 review #4 preserves the exact escaped business literal in an assigned case', async (t) => {
  const literal = String.raw`输入以下原文 { "qty": 2, "label": "A\u0042", "range": [ 1, 2 ] }，查看格式提示`;
  const payload = {
    observation: reviewPage,
    assignedCase: { title: '检查退款', outline: [literal] },
    instruction: reviewInstruction,
  };
  for (const kind of reviewKinds) {
    await t.test(kind, async () => {
      const call = await reviewCall(kind, {
        messages: reviewMessages(payload),
      });
      assert.equal(call.record.requestResult, 'ok');
      assert.deepEqual(reviewPrompts(call), {
        wire: payload,
        diagnostic: payload,
      });
    });
  }
});

test('Gateway v2 review #5 honors defined successful adapter log samples and falls back to the envelope', async (t) => {
  const raw = JSON.stringify({
    choices: [{ message: { content: JSON.stringify(reviewCompletion) } }],
    note: 'fixture-adapter-private-note',
  });
  for (const [name, logSample] of [
    ['explicit empty sample', ''],
    ['custom safe summary', 'fixture adapter-safe summary'],
    ['undefined sample', undefined],
  ]) {
    await t.test(name, async () => {
      let calls = 0;
      const record = await createGateway({
        profiles: [{ ...profile, kind: 'openai_compatible' }],
        decryptKey: () => 'fixture-gateway-header-key',
        adapter: {
          kind: 'openai_compatible',
          version: 'fixture-diagnostic-adapter',
          build: ({ endpoint }) => ({ endpoint, body: {} }),
          async send() {
            calls++;
            return {
              raw,
              logSample,
              httpStatus: 200,
              reportedModelId: 'fixture-reported',
              usage: { inputTokens: 11, outputTokens: 7 },
              errorCode: null,
            };
          },
        },
      }).generateDecision(decision);
      assert.equal(calls, 1);
      assert.equal(record.requestResult, 'ok');
      assert.equal(record.providerCalls, 1);
      assert.equal(record.repairCount, 0);
      assert.equal(record.usageSource, 'reported');
      assert.equal(record.inputTokens, 11);
      assert.equal(record.outputTokens, 7);
      assert.deepEqual(record.data, reviewCompletion);
      assert.equal(record.rawOutput, logSample ?? raw);
    });
  }
});

test('Gateway v2 review #6 preserves public bracket-heavy node text', async (t) => {
  const script = `公开脚本：${'if(a){'.repeat(12)}return 42;${'}'.repeat(12)}；保存`;
  const payload = {
    observation: {
      ...reviewPage,
      nodes: [{ ...reviewPage.nodes[0], text: script }],
    },
    instruction: reviewInstruction,
  };
  for (const kind of reviewKinds) {
    await t.test(kind, async () => {
      const call = await reviewCall(kind, {
        messages: reviewMessages(payload),
      });
      assert.equal(call.record.requestResult, 'ok');
      assert.deepEqual(reviewPrompts(call), {
        wire: payload,
        diagnostic: payload,
      });
    });
  }
});
