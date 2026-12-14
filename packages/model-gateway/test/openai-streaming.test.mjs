import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { test } from 'node:test';
import { validateContract } from '@localqa/contracts';
import {
  FIXTURE,
  OPENAI_DIAGNOSTIC_SAMPLE_CHARS,
  OPENAI_RESPONSE_CHAR_LIMIT,
  OPENAI_STREAM_ENV,
  createGateway,
  createOpenAIAdapter as rawCreateOpenAIAdapter,
  messageFromText,
  resolveOpenAIStreamEnabled,
} from '../dist/index.js';
import { probeProviderCapability } from '../dist/capability-probe.js';
import { estimateTokens } from '../dist/usage.js';
import { createProbeImage } from '../dist/probe-image.js';

const encoder = new TextEncoder();
const PROFILE_ID = '91919191-9191-4919-8919-919191919191';
const TASK_ID = '92929292-9292-4929-8929-929292929292';
const API_KEY = 'sk-stream-secret-key-0123456789abcdef';

// SSE-specific cases opt in; the adapter's compatibility default is tested
// independently below and remains the legacy non-streaming request.
const createOpenAIAdapter = (fetchImpl, options) =>
  rawCreateOpenAIAdapter(fetchImpl, { stream: true, ...options });

const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['done', 'toolCalls'],
  properties: {
    done: { type: 'boolean' },
    note: { type: ['string', 'null'] },
    toolCalls: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'args'],
        properties: {
          name: { type: 'string' },
          args: { type: 'object' },
        },
      },
    },
  },
};

function makeProfile(extra = {}) {
  return {
    id: PROFILE_ID,
    version: 1,
    name: 'SSE OpenAI Fixture',
    endpoint: 'https://aigw.fixture.test/v1',
    configuredModelId: 'kimi-for-coding',
    kind: 'openai_compatible',
    dataBoundary: 'external',
    status: 'ready',
    responseFormat: 'json_schema',
    capabilities: {
      structuredOutput: true,
      nativeTools: true,
      imageInput: true,
    },
    encryptedApiKey: 'encrypted-slot',
    approvedFallbackIds: [],
    ...extra,
  };
}

function makeDecisionInput(extra = {}) {
  return {
    taskId: TASK_ID,
    profileId: PROFILE_ID,
    contextVersion: 1,
    role: 'planner',
    promptVersion: 'stream-test',
    purpose: 'decide',
    messages: [messageFromText('user', '请输出下一步测试决策 JSON')],
    approvedImageIds: [],
    toolSchemas: [],
    outputSchema: DECISION_SCHEMA,
    timeoutMs: 2000,
    maxOutputTokens: 1024,
    ...extra,
  };
}

function sseResponseFromBytes(
  byteChunks,
  {
    status = 200,
    contentType = 'text/event-stream; charset=utf-8',
    onCancel,
  } = {},
) {
  let index = 0;
  const headers = contentType === null ? {} : { 'content-type': contentType };
  return new Response(
    new globalThis.ReadableStream({
      pull(controller) {
        if (index >= byteChunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(byteChunks[index++]);
      },
      cancel(reason) {
        onCancel?.(reason);
      },
    }),
    { status, headers },
  );
}

function sseResponseFromStrings(stringChunks, options = {}) {
  return sseResponseFromBytes(
    stringChunks.map((part) => encoder.encode(part)),
    options,
  );
}

test('1. content splits across chunks including split UTF-8 multibyte bytes, split data: lines, CRLF boundaries, and reasoning deltas', async () => {
  const noteText = '规划测试用例：验证登录态超时与权限拦截🔍';
  const fullContent = JSON.stringify({
    done: true,
    note: noteText,
    toolCalls: [],
  });
  const reasoningText = '推理'.repeat(2200);

  const part1 = fullContent.slice(0, 17);
  const part2 = fullContent.slice(17, 31);
  const part3 = fullContent.slice(31);

  const sseWire = [
    `: keep-alive\r\n\r\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-utf8-1',
      object: 'chat.completion.chunk',
      created: 1710000001,
      model: 'kimi-for-coding-2026',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: '' },
          finish_reason: null,
        },
      ],
    })}\r\n\r\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-utf8-1',
      choices: [
        {
          index: 0,
          delta: {
            content: null,
            reasoning_content: reasoningText,
          },
          finish_reason: null,
        },
      ],
    })}\r\n\r\n`,
    `data:${JSON.stringify({
      id: 'chatcmpl-utf8-1',
      choices: [{ index: 0, delta: { content: part1 }, finish_reason: null }],
    })}\r\n\r\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-utf8-1',
      choices: [{ index: 0, delta: { content: part2 }, finish_reason: null }],
    })}\r\n\r\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-utf8-1',
      choices: [{ index: 0, delta: { content: part3 }, finish_reason: 'stop' }],
    })}\r\n\r\n`,
    `data: [DONE]\r\n\r\n`,
  ].join('');

  const fullBytes = encoder.encode(sseWire);
  // Deliberately slice at odd byte offsets (7 bytes per chunk) so UTF-8 3/4-byte
  // sequences, `data:` prefixes, and `\r\n` pairs are cut across Uint8Array chunks.
  const byteSlices = [];
  for (let offset = 0; offset < fullBytes.length; offset += 7) {
    byteSlices.push(fullBytes.subarray(offset, offset + 7));
  }

  let capturedBody = null;
  const adapter = createOpenAIAdapter(async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return sseResponseFromBytes(byteSlices);
  });

  const direct = await adapter.send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding', messages: [] },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );

  assert.equal(capturedBody.stream, true);
  assert.deepEqual(capturedBody.stream_options, { include_usage: true });
  assert.equal(direct.errorCode, null);
  assert.equal(direct.httpStatus, 200);
  assert.equal(direct.reportedModelId, 'kimi-for-coding-2026');

  const reconstructed = JSON.parse(direct.raw);
  assert.equal(reconstructed.id, 'chatcmpl-utf8-1');
  assert.equal(reconstructed.object, 'chat.completion');
  assert.equal(reconstructed.model, 'kimi-for-coding-2026');
  assert.equal(reconstructed.choices.length, 1);
  assert.equal(reconstructed.choices[0].index, 0);
  assert.equal(reconstructed.choices[0].finish_reason, 'stop');
  assert.equal(reconstructed.choices[0].message.role, 'assistant');
  assert.equal(reconstructed.choices[0].message.content, fullContent);
  assert.equal(
    reconstructed.choices[0].message.reasoning_content,
    reasoningText,
  );

  const gateway = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () => sseResponseFromBytes(byteSlices)),
  });
  const record = await gateway.generateDecision(makeDecisionInput());
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.errorCode, null);
  assert.equal(record.reportedModelId, 'kimi-for-coding-2026');
  assert.deepEqual(record.data, {
    done: true,
    note: noteText,
    toolCalls: [],
  });
  const legacy = await decisionGateway(
    async () =>
      Response.json({
        id: 'chatcmpl-utf8-1',
        object: 'chat.completion',
        created: 1710000001,
        model: 'kimi-for-coding-2026',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: fullContent,
              reasoning_content: reasoningText,
            },
            finish_reason: 'stop',
          },
        ],
      }),
    { stream: false },
  ).generateDecision(makeDecisionInput());
  assert.equal(
    record.outputTokens,
    legacy.outputTokens,
    'estimated usage matches the pre-stream adapter',
  );
  assert.equal(record.reportedModelId, legacy.reportedModelId);
});

test('2. tool_calls accumulate strictly by index across interleaved fragments (id, name, arguments) and preserve optional assistant note', async () => {
  const clickArgs = JSON.stringify({
    target: {
      snapshotId: FIXTURE.snapshotId,
      pageId: FIXTURE.pageId,
      nodeId: 'btn-submit',
    },
  });
  const observeArgs = JSON.stringify({
    pageId: FIXTURE.pageId,
  });

  const chunks = [
    `data: ${JSON.stringify({
      id: 'chatcmpl-tools-1',
      model: 'kimi-for-coding',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                index: 0,
                id: 'call_',
                type: 'function',
                function: { name: 'cl', arguments: clickArgs.slice(0, 15) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    // Single element in array, but index is 1 (not array position 0!)
    `data: ${JSON.stringify({
      id: 'chatcmpl-tools-1',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 1,
                id: 'call_obs_2',
                type: 'function',
                function: { name: 'obs', arguments: observeArgs.slice(0, 10) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    // Finish fragments in reverse index order [1, 0], plus test duplicate id tolerance on index 1
    `data: ${JSON.stringify({
      id: 'chatcmpl-tools-1',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 1,
                id: 'call_obs_2',
                function: { name: 'erve', arguments: observeArgs.slice(10) },
              },
              {
                index: 0,
                id: 'click_1',
                function: { name: 'ick', arguments: clickArgs.slice(15) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    })}\n\n`,
    `data: [DONE]\n\n`,
  ];

  const adapter = createOpenAIAdapter(async () =>
    sseResponseFromStrings(chunks),
  );
  const direct = await adapter.send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );

  const parsed = JSON.parse(direct.raw);
  assert.equal(parsed.choices[0].finish_reason, 'tool_calls');
  assert.equal(parsed.choices[0].message.content, null);
  assert.deepEqual(parsed.choices[0].message.tool_calls, [
    {
      id: 'call_click_1',
      type: 'function',
      function: { name: 'click', arguments: clickArgs },
    },
    {
      id: 'call_obs_2',
      type: 'function',
      function: { name: 'observe', arguments: observeArgs },
    },
  ]);

  const gateway = createGateway({
    profiles: [makeProfile({ responseFormat: 'native_tools' })],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () => sseResponseFromStrings(chunks)),
  });
  const record = await gateway.generateDecision(
    makeDecisionInput({
      role: 'executor',
      toolSchemas: [
        { name: 'click', parameters: { type: 'object' } },
        { name: 'observe', parameters: { type: 'object' } },
      ],
    }),
  );
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.data.done, false);
  assert.equal(record.data.toolCalls.length, 2);
  assert.equal(
    validateContract('ToolCall', record.data.toolCalls[0]).success,
    true,
  );
  assert.equal(
    validateContract('ToolCall', record.data.toolCalls[1]).success,
    true,
  );

  // Also verify streamed assistant text alongside native tool_calls is retained as `note`
  const withNoteChunks = [
    `data: ${JSON.stringify({
      model: 'kimi-for-coding',
      choices: [{ index: 0, delta: { role: 'assistant', content: '先观察' } }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            content: '当前页面状态',
            tool_calls: [
              {
                index: 0,
                id: 'call_note_1',
                type: 'function',
                function: { name: 'observe', arguments: observeArgs },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    })}\n\n`,
    `data: [DONE]\n\n`,
  ];
  const noteGateway = createGateway({
    profiles: [makeProfile({ responseFormat: 'native_tools' })],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () =>
      sseResponseFromStrings(withNoteChunks),
    ),
  });
  const noteRecord = await noteGateway.generateDecision(
    makeDecisionInput({
      role: 'executor',
      toolSchemas: [{ name: 'observe', parameters: { type: 'object' } }],
    }),
  );
  assert.equal(noteRecord.requestResult, 'ok');
  assert.equal(noteRecord.data.note, '先观察当前页面状态');
});

test('3. standalone usage tail chunk (choices: [] + usage) extracts reported tokens and falls back to estimated when absent', async () => {
  const withUsage = [
    `data: ${JSON.stringify({
      id: 'chatcmpl-usage-1',
      model: 'kimi-k2-coding',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: '{"done":true,"toolCalls":[]}' },
          finish_reason: 'stop',
        },
      ],
      usage: null,
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-usage-1',
      model: 'kimi-k2-coding',
      choices: [],
      usage: {
        prompt_tokens: 1420,
        completion_tokens: 385,
        total_tokens: 1805,
      },
    })}\n\n`,
    `data: [DONE]\n\n`,
  ];

  const gwReported = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () => sseResponseFromStrings(withUsage)),
  });
  const reported = await gwReported.generateDecision(makeDecisionInput());
  assert.equal(reported.requestResult, 'ok');
  assert.equal(reported.reportedModelId, 'kimi-k2-coding');
  assert.equal(reported.usageSource, 'reported');
  assert.equal(reported.inputTokens, 1420);
  assert.equal(reported.outputTokens, 385);

  const withoutUsage = [
    `data: ${JSON.stringify({
      id: 'chatcmpl-usage-none',
      model: 'kimi-k2-coding',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: '{"done":true,"toolCalls":[]}' },
          finish_reason: 'stop',
        },
      ],
    })}\n\n`,
    `data: [DONE]\n\n`,
  ];
  const gwEstimated = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () =>
      sseResponseFromStrings(withoutUsage),
    ),
  });
  const estimated = await gwEstimated.generateDecision(makeDecisionInput());
  assert.equal(estimated.requestResult, 'ok');
  assert.equal(estimated.usageSource, 'estimated');
  assert.ok(estimated.inputTokens > 0);
  assert.ok(estimated.outputTokens > 0);
});

test('4. [DONE] stops immediately, ignores comments/metadata and trailing garbage, cancels stream, and supports multiline data events', async () => {
  let cancelled = false;
  let pulledAfterDone = 0;
  let step = 0;

  const response = new Response(
    new globalThis.ReadableStream(
      {
        pull(controller) {
          step += 1;
          if (step === 1) {
            controller.enqueue(
              encoder.encode(
                ': keep-alive\nid: evt-1\nretry: 5000\nevent: completion\n',
              ),
            );
            return;
          }
          if (step === 2) {
            // Multi-line `data:` within one SSE event
            controller.enqueue(
              encoder.encode(
                'data: {\n' +
                  'data:   "id": "chatcmpl-done",\n' +
                  'data:   "model": "kimi-for-coding",\n' +
                  'data:   "choices": [{"index": 0, "delta": {"content": "{\\"done\\":true,\\"toolCalls\\":[]}"}, "finish_reason": "stop"}]\n' +
                  'data: }\n\n' +
                  'data: [DONE]\n\n' +
                  'NOT_JSON_AFTER_DONE_MUST_BE_IGNORED\n\n',
              ),
            );
            return;
          }
          pulledAfterDone += 1;
          controller.enqueue(encoder.encode('MORE_GARBAGE_NEVER_PULLED\n'));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const adapter = createOpenAIAdapter(async () => response);
  const res = await adapter.send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );

  assert.equal(res.errorCode, null);
  assert.equal(cancelled, true);
  assert.equal(pulledAfterDone, 0);
  assert.deepEqual(JSON.parse(JSON.parse(res.raw).choices[0].message.content), {
    done: true,
    toolCalls: [],
  });

  // Also verify headerless SSE stream (contentType omitted) is sniffed and parsed
  const headerless = sseResponseFromStrings(
    [
      `data: ${JSON.stringify({
        model: 'kimi-for-coding',
        choices: [
          {
            index: 0,
            delta: { content: '{"done":true,"toolCalls":[]}' },
            finish_reason: 'stop',
          },
        ],
      })}\n\ndata: [DONE]`,
    ],
    { contentType: null },
  );
  const sniffed = await createOpenAIAdapter(async () => headerless).send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );
  assert.equal(sniffed.errorCode, null);
  assert.equal(sniffed.reportedModelId, 'kimi-for-coding');
});

test('5. malformed SSE lines, embedded upstream error frames, empty streams, and mid-stream drops fail closed with redacted diagnostics', async () => {
  const cases = [
    {
      name: 'malformed JSON in data line',
      chunks: [
        `data: {"choices":[{"index":0,"delta":{"content":"{\\"done\\":"}}]}\n\n`,
        `data: {broken_json_echoing_${API_KEY}\n\n`,
        `data: [DONE]\n\n`,
      ],
      expectedAdapterError: 'VALIDATION_ERROR',
      expectedGatewayResult: 'malformed',
      expectedGatewayCode: 'VALIDATION_ERROR',
      expectSampleMatch: /broken_json_echoing_\[redacted\]/,
    },
    {
      name: 'bare non-SSE corrupted line',
      chunks: [`upstream_proxy_crashed_token_${API_KEY}\n\n`],
      expectedAdapterError: 'VALIDATION_ERROR',
      expectedGatewayResult: 'malformed',
      expectedGatewayCode: 'VALIDATION_ERROR',
      expectSampleMatch: /upstream_proxy_crashed_token_\[redacted\]/,
    },
    {
      name: 'unexpected JSON shape in data line',
      chunks: [`data: {"unrelated":"object"}\n\ndata: [DONE]\n\n`],
      expectedAdapterError: 'VALIDATION_ERROR',
      expectedGatewayResult: 'malformed',
      expectedGatewayCode: 'VALIDATION_ERROR',
      expectSampleMatch: /unrelated/,
    },
    {
      name: 'embedded upstream error object in SSE data',
      chunks: [
        `data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n`,
        `data: {"error":{"message":"upstream 502 with ${API_KEY}","status":502}}\n\n`,
      ],
      expectedAdapterError: 'SERVICE_UNAVAILABLE',
      expectedGatewayResult: 'unavailable',
      expectedGatewayCode: 'SERVICE_UNAVAILABLE',
      expectSampleMatch: /upstream 502/,
    },
    {
      name: 'SSE event: error frame with 429 status',
      chunks: [
        `event: error\ndata: {"error":{"message":"rate limit ${API_KEY}","status":429}}\n\n`,
      ],
      expectedAdapterError: 'RATE_LIMITED',
      expectedGatewayResult: 'rate_limited',
      expectedGatewayCode: 'RATE_LIMITED',
      expectSampleMatch: /rate limit/,
    },
    {
      name: 'empty SSE stream with only comments and [DONE]',
      chunks: [`: keep-alive\n\ndata: [DONE]\n\n`],
      expectedAdapterError: 'VALIDATION_ERROR',
      expectedGatewayResult: 'malformed',
      expectedGatewayCode: 'VALIDATION_ERROR',
      expectSampleMatch: /keep-alive/,
    },
    {
      name: 'premature EOF without [DONE] or finish_reason',
      chunks: [
        `data: {"choices":[{"index":0,"delta":{"content":"{\\"done\\":true,\\"toolCalls\\":[]}"},"finish_reason":null}]}\n\n`,
      ],
      expectedAdapterError: 'VALIDATION_ERROR',
      expectedGatewayResult: 'malformed',
      expectedGatewayCode: 'VALIDATION_ERROR',
      expectSampleMatch: /choices/,
    },
  ];

  for (const item of cases) {
    const adapter = createOpenAIAdapter(async () =>
      sseResponseFromStrings(item.chunks),
    );
    const direct = await adapter.send(
      {
        model: 'kimi-for-coding',
        endpoint: 'https://aigw.fixture.test/v1/chat/completions',
        body: { model: 'kimi-for-coding' },
        apiKey: API_KEY,
      },
      new AbortController().signal,
    );
    assert.equal(direct.errorCode, item.expectedAdapterError, item.name);
    assert.equal(direct.raw, '', item.name);
    assert.equal(direct.logSample.includes(API_KEY), false, item.name);
    assert.match(direct.logSample, item.expectSampleMatch, item.name);

    let calls = 0;
    const gateway = createGateway({
      profiles: [makeProfile()],
      decryptKey: () => API_KEY,
      adapter: createOpenAIAdapter(async () => {
        calls += 1;
        return sseResponseFromStrings(item.chunks);
      }),
    });
    const record = await gateway.generateDecision(makeDecisionInput());
    assert.equal(calls, 1, `${item.name}: must not issue paid repair retry`);
    assert.equal(record.providerCalls, 1, item.name);
    assert.equal(record.repairCount, 0, item.name);
    assert.equal(record.requestResult, item.expectedGatewayResult, item.name);
    assert.equal(record.errorCode, item.expectedGatewayCode, item.name);
    assert.equal(record.data, null, item.name);
    assert.equal(JSON.stringify(record).includes(API_KEY), false, item.name);
    assert.match(record.rawOutput, item.expectSampleMatch, item.name);
  }
});

test('2xx upstream error envelopes preserve wire status and retry only before generated content', async () => {
  const errorFrame = `event: error\ndata: ${JSON.stringify({
    error: { message: 'upstream failed', status: 502 },
  })}\n\n`;
  const okContent = JSON.stringify({ done: true, note: null, toolCalls: [] });
  const okFrame = [
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: 'assistant' } }],
    })}\n\n`,
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: { content: okContent },
          finish_reason: 'stop',
        },
      ],
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  let directResponse;
  const directAdapter = createOpenAIAdapter(async () => {
    directResponse ??= sseResponseFromStrings([errorFrame]);
    return directResponse;
  });
  const direct = await directAdapter.send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );
  assert.equal(direct.httpStatus, 200, 'wire status stays distinct');
  assert.equal(
    direct.providerStatus,
    502,
    'embedded upstream status is retained',
  );
  assert.equal(direct.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(direct.failureSource, 'upstream_error');
  assert.equal(direct.receivedContent, false);

  const statuslessRateAdapter = createOpenAIAdapter(async () =>
    sseResponseFromStrings([
      `event: error\ndata: ${JSON.stringify({
        error: { code: 'rate_limit_exceeded', message: 'busy' },
      })}\n\n`,
    ]),
  );
  const statuslessRate = await statuslessRateAdapter.send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );
  assert.equal(statuslessRate.errorCode, 'RATE_LIMITED');
  assert.equal(statuslessRate.httpStatus, 200);
  assert.equal(statuslessRate.providerStatus, undefined);

  let calls = 0;
  const retryGateway = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    rateLimitRetry: { delaysMs: [0] },
    adapter: createOpenAIAdapter(async () =>
      sseResponseFromStrings([calls++ === 0 ? errorFrame : okFrame]),
    ),
  });
  const retried = await retryGateway.generateDecision({
    ...makeDecisionInput(),
    timeoutMs: 30_000,
  });
  assert.equal(calls, 2);
  assert.equal(retried.requestResult, 'ok');
  assert.deepEqual(retried.data, { done: true, note: null, toolCalls: [] });

  let partialCalls = 0;
  const partialGateway = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    rateLimitRetry: { delaysMs: [0] },
    adapter: createOpenAIAdapter(async () => {
      partialCalls += 1;
      return sseResponseFromStrings([
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: 'partial' } }],
        })}\n\n`,
        errorFrame,
      ]);
    }),
  });
  const partial = await partialGateway.generateDecision({
    ...makeDecisionInput(),
    timeoutMs: 30_000,
  });
  assert.equal(partialCalls, 1, 'a started generated answer is never replayed');
  assert.equal(partial.errorCode, 'SERVICE_UNAVAILABLE');

  let jsonCalls = 0;
  const jsonAdapter = createOpenAIAdapter(
    async () => {
      jsonCalls += 1;
      return jsonCalls === 1
        ? Response.json({ error: { message: 'overloaded', status: 502 } })
        : Response.json({
            choices: [
              {
                message: {
                  content: '{"done":true,"note":null,"toolCalls":[]}',
                },
                finish_reason: 'stop',
              },
            ],
          });
    },
    { stream: false },
  );
  const jsonGateway = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    rateLimitRetry: { delaysMs: [0] },
    adapter: jsonAdapter,
  });
  const jsonRetry = await jsonGateway.generateDecision({
    ...makeDecisionInput(),
    timeoutMs: 30_000,
  });
  assert.equal(jsonCalls, 2);
  assert.equal(jsonRetry.requestResult, 'ok');
});

test('6. OPENAI_RESPONSE_CHAR_LIMIT enforces semantic & raw SSE caps early, redacts trailing secret prefixes, and allows high-chunk valid streams', async () => {
  const secretPrefix = API_KEY.slice(0, 18);

  // 6a. Semantic content over limit cancels stream early without reading all chunks
  let semanticPulled = 0;
  let semanticCancelled = false;
  const semanticStream = () =>
    new Response(
      new globalThis.ReadableStream({
        pull(controller) {
          semanticPulled += 1;
          if (semanticPulled > 200) {
            throw new Error('stream should have cancelled once over limit');
          }
          const text =
            semanticPulled === 2
              ? `${'a'.repeat(980)}${API_KEY}`
              : 'b'.repeat(1000);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: { content: text } }],
              })}\n\n`,
            ),
          );
        },
        cancel() {
          semanticCancelled = true;
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

  const gwOver = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () => semanticStream()),
  });
  const overRecord = await gwOver.generateDecision(makeDecisionInput());
  assert.equal(semanticCancelled, true);
  assert.ok(semanticPulled <= 70, `pulled ${semanticPulled} chunks`);
  assert.equal(overRecord.requestResult, 'malformed');
  assert.equal(overRecord.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(overRecord.providerCalls, 1);
  assert.equal(overRecord.repairCount, 0);
  assert.equal(overRecord.data, null);
  assert.equal(overRecord.rawOutput.includes(API_KEY), false);
  assert.equal(overRecord.rawOutput.includes(secretPrefix), false);

  // 6b. Exact reconstructed JSON boundary: 65,536 passes, 65,537 is truncation.
  const skeleton = JSON.stringify({
    id: 'chatcmpl-bound',
    object: 'chat.completion',
    model: 'kimi-for-coding',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: '' },
        finish_reason: 'stop',
      },
    ],
  });
  const exactContentLen = OPENAI_RESPONSE_CHAR_LIMIT - skeleton.length;
  for (const [deltaLen, expectError] of [
    [0, null],
    [1, 'MODEL_OUTPUT_TRUNCATED'],
  ]) {
    const content = 'x'.repeat(exactContentLen + deltaLen);
    const res = await createOpenAIAdapter(async () =>
      sseResponseFromStrings([
        `data: ${JSON.stringify({
          id: 'chatcmpl-bound',
          model: 'kimi-for-coding',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
      ]),
    ).send(
      {
        model: 'kimi-for-coding',
        endpoint: 'https://aigw.fixture.test/v1/chat/completions',
        body: { model: 'kimi-for-coding' },
        apiKey: API_KEY,
      },
      new AbortController().signal,
    );
    assert.equal(res.errorCode, expectError);
    if (expectError === null) {
      assert.equal(res.raw.length, OPENAI_RESPONSE_CHAR_LIMIT);
    } else {
      assert.equal(res.raw, '');
    }
  }

  // 6c. Malicious comment/raw flood with secret crossing sample cap & half-secret at 65,536 cap
  const crossSample = `${': '}${'p'.repeat(
    OPENAI_DIAGNOSTIC_SAMPLE_CHARS - 2 - secretPrefix.length,
  )}${API_KEY}\n`;
  const padNeeded =
    OPENAI_RESPONSE_CHAR_LIMIT - crossSample.length - secretPrefix.length;
  const cutAtLimit = `${crossSample}: ${'q'.repeat(padNeeded - 2)}${API_KEY}${'z'.repeat(5000)}\n`;
  assert.equal(
    cutAtLimit.slice(0, OPENAI_RESPONSE_CHAR_LIMIT).endsWith(secretPrefix),
    true,
  );
  const floodRes = await createOpenAIAdapter(async () =>
    sseResponseFromStrings([cutAtLimit]),
  ).send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );
  assert.equal(floodRes.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(floodRes.raw, '');
  assert.equal(floodRes.logSample.includes(API_KEY), false);
  assert.equal(floodRes.logSample.includes(secretPrefix), false);

  // 6d. High-chunk-count legitimate stream: raw SSE wire > 65,536 chars due to chunk envelopes,
  // while reconstructed completion JSON is ~2,500 chars <= 65,536 -> must SUCCEED!
  const notePieces = Array.from({ length: 800 }, () => '测');
  const fullJson = JSON.stringify({
    done: true,
    note: notePieces.join(''),
    toolCalls: [],
  });
  const manyChunks = [];
  for (let i = 0; i < fullJson.length; i += 2) {
    manyChunks.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl-many-chunks-0000000000000000',
        object: 'chat.completion.chunk',
        created: 1710000000,
        model: 'kimi-for-coding',
        choices: [
          {
            index: 0,
            delta: { content: fullJson.slice(i, i + 2) },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }
  manyChunks.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-many-chunks-0000000000000000',
      model: 'kimi-for-coding',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 520 },
    })}\n\ndata: [DONE]\n\n`,
  );
  const totalWireChars = manyChunks.reduce((sum, item) => sum + item.length, 0);
  assert.ok(
    totalWireChars > OPENAI_RESPONSE_CHAR_LIMIT,
    `expected raw SSE wire (${totalWireChars}) > ${OPENAI_RESPONSE_CHAR_LIMIT}`,
  );
  const manyGw = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () =>
      sseResponseFromStrings(manyChunks),
    ),
  });
  const manyRecord = await manyGw.generateDecision(makeDecisionInput());
  assert.equal(manyRecord.requestResult, 'ok');
  assert.equal(manyRecord.errorCode, null);
  assert.equal(manyRecord.data.note.length, 800);
  assert.equal(manyRecord.outputTokens, 520);
});

test('7. non-2xx HTTP statuses read complete error bodies and map error codes while redacting secrets', async () => {
  for (const [status, expectedCode, expectedResult, contentType] of [
    [400, 'VALIDATION_ERROR', 'malformed', 'application/json'],
    [401, 'MODEL_NOT_CONFIGURED', 'not_configured', 'application/json'],
    [402, 'MODEL_BILLING_REQUIRED', 'not_configured', 'application/json'],
    [429, 'RATE_LIMITED', 'rate_limited', 'application/json'],
    [502, 'SERVICE_UNAVAILABLE', 'unavailable', 'text/html'],
    [503, 'SERVICE_UNAVAILABLE', 'unavailable', 'text/event-stream'],
  ]) {
    const errorPayload = JSON.stringify({
      error: { message: `upstream rejected key ${API_KEY} with ${status}` },
    });
    const gateway = createGateway({
      profiles: [makeProfile()],
      decryptKey: () => API_KEY,
      adapter: createOpenAIAdapter(
        async () =>
          new Response(errorPayload, {
            status,
            headers: { 'content-type': contentType },
          }),
      ),
    });
    const record = await gateway.generateDecision(makeDecisionInput());
    assert.equal(record.errorCode, expectedCode);
    assert.equal(record.requestResult, expectedResult);
    assert.equal(record.providerStatus, status);
    assert.equal(record.providerCalls, 1);
    assert.equal(record.rawOutput.includes(API_KEY), false);
    assert.match(record.rawOutput, /upstream rejected key \[redacted\]/);
  }
});

test('8. JSON fallback works transparently when provider ignores stream: true and returns application/json', async () => {
  let wireBody = null;
  const gateway = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async (_url, init) => {
      wireBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-json-fallback',
          object: 'chat.completion',
          model: 'kimi-non-stream',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '{"done":true,"note":"JSON直接返回","toolCalls":[]}',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 33, completion_tokens: 14 },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        },
      );
    }),
  });

  const record = await gateway.generateDecision(makeDecisionInput());
  assert.equal(wireBody.stream, true);
  assert.deepEqual(wireBody.stream_options, { include_usage: true });
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.reportedModelId, 'kimi-non-stream');
  assert.equal(record.usageSource, 'reported');
  assert.equal(record.inputTokens, 33);
  assert.equal(record.outputTokens, 14);
  assert.equal(record.data.note, 'JSON直接返回');
});

test('9. mid-stream AbortSignal cancellation interrupts reading immediately and throws MODEL_TIMEOUT', async () => {
  let streamCancelled = false;
  let firstChunkDelivered = null;
  const firstChunkPromise = new Promise((resolve) => {
    firstChunkDelivered = resolve;
  });

  const stalledAdapter = createOpenAIAdapter(async () => {
    let sentFirst = false;
    return new Response(
      new globalThis.ReadableStream({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [
                    { index: 0, delta: { role: 'assistant', content: '{"do' } },
                  ],
                })}\n\n`,
              ),
            );
            firstChunkDelivered();
            return new Promise(() => {
              // Stalls indefinitely; fake fetch intentionally ignores init.signal
              // to prove our SSE reader itself observes AbortSignal and cancels!
            });
          }
          return undefined;
        },
        cancel() {
          streamCancelled = true;
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  });

  const controller = new AbortController();
  const sendPromise = stalledAdapter.send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    controller.signal,
  );

  await firstChunkPromise;
  controller.abort();

  await assert.rejects(
    () => sendPromise,
    (err) => err instanceof Error && err.code === 'MODEL_TIMEOUT',
  );
  assert.equal(streamCancelled, true);

  // Also verify end-to-end Gateway timeoutMs aborts stalled mid-stream SSE
  let gwCancelled = false;
  const gw = createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(async () => {
      let emitted = false;
      return new Response(
        new globalThis.ReadableStream({
          pull(streamCtrl) {
            if (!emitted) {
              emitted = true;
              streamCtrl.enqueue(
                encoder.encode(
                  'data: {"choices":[{"index":0,"delta":{"content":"{"}}]}\n\n',
                ),
              );
              return new Promise(() => {});
            }
            return undefined;
          },
          cancel() {
            gwCancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }),
  });
  const timedOut = await gw.generateDecision(
    makeDecisionInput({ timeoutMs: 45 }),
  );
  assert.equal(timedOut.requestResult, 'timeout');
  assert.equal(timedOut.errorCode, 'MODEL_TIMEOUT');
  assert.equal(timedOut.providerCalls, 1);
  assert.equal(timedOut.repairCount, 0);
  assert.equal(gwCancelled, true);
});

test('10. stream switch options/env work without mutating input.body, and capabilityProbe works end-to-end', async () => {
  assert.equal(resolveOpenAIStreamEnabled(undefined, {}), false);
  assert.equal(
    resolveOpenAIStreamEnabled(undefined, { [OPENAI_STREAM_ENV]: '1' }),
    true,
  );
  assert.equal(
    resolveOpenAIStreamEnabled(undefined, { [OPENAI_STREAM_ENV]: 'true' }),
    true,
  );
  for (const offValue of ['0', 'false', 'FALSE', 'off', 'no', '  0  ']) {
    assert.equal(
      resolveOpenAIStreamEnabled(undefined, { [OPENAI_STREAM_ENV]: offValue }),
      false,
    );
  }
  assert.equal(
    resolveOpenAIStreamEnabled(
      { stream: true },
      { [OPENAI_STREAM_ENV]: 'false' },
    ),
    true,
  );
  assert.equal(
    resolveOpenAIStreamEnabled(
      { stream: false },
      { [OPENAI_STREAM_ENV]: 'true' },
    ),
    false,
  );

  // Immutability check on input.body + options: { stream: false } + env toggle
  const frozenBody = Object.freeze({
    model: 'kimi-for-coding',
    messages: [],
  });
  const seenBodies = [];
  const prevEnv = process.env[OPENAI_STREAM_ENV];
  try {
    delete process.env[OPENAI_STREAM_ENV];
    const defaultAdapter = rawCreateOpenAIAdapter(async (_url, init) => {
      const body = JSON.parse(init.body);
      seenBodies.push(body);
      return body.stream
        ? sseResponseFromStrings([
            `data: {"choices":[{"index":0,"delta":{"content":"{}"}}]}\n\ndata: [DONE]\n\n`,
          ])
        : Response.json({ choices: [{ message: { content: '{}' } }] });
    });
    await defaultAdapter.send(
      {
        model: 'kimi-for-coding',
        endpoint: 'https://aigw.fixture.test/v1/chat/completions',
        body: frozenBody,
        apiKey: API_KEY,
      },
      new AbortController().signal,
    );
    assert.equal('stream' in seenBodies[0], false);
    assert.equal('stream_options' in seenBodies[0], false);

    process.env[OPENAI_STREAM_ENV] = '1';
    await defaultAdapter.send(
      {
        model: 'kimi-for-coding',
        endpoint: 'https://aigw.fixture.test/v1/chat/completions',
        body: frozenBody,
        apiKey: API_KEY,
      },
      new AbortController().signal,
    );
    assert.equal(seenBodies[1].stream, true);
    assert.deepEqual(seenBodies[1].stream_options, { include_usage: true });

    process.env[OPENAI_STREAM_ENV] = '0';
    await defaultAdapter.send(
      {
        model: 'kimi-for-coding',
        endpoint: 'https://aigw.fixture.test/v1/chat/completions',
        body: frozenBody,
        apiKey: API_KEY,
      },
      new AbortController().signal,
    );
    assert.equal('stream' in seenBodies[2], false);
    assert.equal('stream_options' in seenBodies[2], false);

    delete process.env[OPENAI_STREAM_ENV];
    const explicitOff = rawCreateOpenAIAdapter(
      async (_url, init) => {
        seenBodies.push(JSON.parse(init.body));
        return new Response('{"choices":[{"message":{"content":"{}"}}]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      { stream: false },
    );
    await explicitOff.send(
      {
        model: 'kimi-for-coding',
        endpoint: 'https://aigw.fixture.test/v1/chat/completions',
        body: frozenBody,
        apiKey: API_KEY,
      },
      new AbortController().signal,
    );
    assert.equal('stream' in seenBodies[3], false);

    // capabilityProbe phase one explicitly tests the opt-in streaming path.
    process.env[OPENAI_STREAM_ENV] = '1';
  } finally {
    if (prevEnv === undefined) delete process.env[OPENAI_STREAM_ENV];
    else process.env[OPENAI_STREAM_ENV] = prevEnv;
  }

  // End-to-end capabilityProbe: stage 1 uses adapter.send (SSE), stages 2 & 3 use non-streaming probeProviderCapability
  const probeBodies = [];
  let expectedImage = null;
  const probeTransport = async (_url, init) => {
    const body = JSON.parse(init.body);
    probeBodies.push(body);
    if (body.stream === true) {
      return sseResponseFromStrings([
        `data: ${JSON.stringify({
          model: 'kimi-for-coding',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content:
                  '{"structuredOutput":true,"nativeTools":false,"imageInput":false}',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 12 },
        })}\n\ndata: [DONE]\n\n`,
      ]);
    }
    if (body.tools) {
      const token = /参数 token 必须是 "([a-f0-9]+)"/.exec(
        body.messages[0].content[0].text,
      )[1];
      return new Response(
        JSON.stringify({
          model: 'kimi-for-coding',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                tool_calls: [
                  {
                    id: 'probe-tc-1',
                    type: 'function',
                    function: {
                      name: 'localqa_probe_echo',
                      arguments: JSON.stringify({ token }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 18, completion_tokens: 9 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        model: 'kimi-for-coding',
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify({ code: expectedImage.code }) },
          },
        ],
        usage: { prompt_tokens: 25, completion_tokens: 6 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const probeAdapter = createOpenAIAdapter(probeTransport);
  probeAdapter.probeCapability = (input, signal) =>
    probeProviderCapability(
      probeTransport,
      'openai_compatible',
      input,
      signal,
      () => {
        expectedImage = createProbeImage();
        return expectedImage;
      },
    );

  const probeGw = createGateway({
    profiles: [makeProfile({ status: 'untested' })],
    decryptKey: () => API_KEY,
    adapter: probeAdapter,
  });
  const probeRecord = await probeGw.capabilityProbe(PROFILE_ID, 2000);
  assert.equal(probeRecord.requestResult, 'ok');
  assert.equal(probeRecord.data.status, 'ready');
  assert.deepEqual(probeRecord.data.capabilities, {
    structuredOutput: true,
    nativeTools: true,
    imageInput: true,
  });
  assert.equal(probeBodies.length, 3);
  assert.equal(probeBodies[0].stream, true);
  assert.equal('stream' in probeBodies[1], false);
  assert.equal('stream' in probeBodies[2], false);
  assert.equal(probeRecord.inputTokens, 58);
  assert.equal(probeRecord.outputTokens, 27);
});

const streamSendInput = {
  model: 'kimi-for-coding',
  endpoint: 'https://aigw.fixture.test/v1/chat/completions',
  body: { model: 'kimi-for-coding' },
  apiKey: API_KEY,
};

const sseChunk = (choices, extra = {}) =>
  `data: ${JSON.stringify({ choices, ...extra })}\n\n`;

const completeDecision = '{"done":true,"toolCalls":[]}';
const completedChunk = sseChunk([
  { index: 0, delta: { content: completeDecision }, finish_reason: 'stop' },
]);

function decisionGateway(fetchImpl, options) {
  return createGateway({
    profiles: [makeProfile()],
    decryptKey: () => API_KEY,
    adapter: createOpenAIAdapter(fetchImpl, options),
  });
}

const partialTool = {
  tool_calls: [
    { function: { name: 'observe', arguments: '{"pageId":"TOOL_FRAGMENT' } },
  ],
};
const cutInArguments = (text) =>
  text.split('TOOL_FRAGMENT')[0] + 'TOOL_FRAGMENT';
const partialChatJson = (reason) =>
  JSON.stringify({
    choices: [{ message: partialTool, finish_reason: reason }],
  });
const cutJson = cutInArguments(partialChatJson('tool_calls'));
const chatJson = (body) =>
  new Response(body, { headers: { 'content-type': 'application/json' } });

async function checkToolRefusal(stream, respond, code) {
  let calls = 0;
  const fallback = makeProfile({ id: FIXTURE.fallbackProfileId });
  const gateway = createGateway({
    profiles: [makeProfile({ approvedFallbackIds: [fallback.id] }), fallback],
    decryptKey: () => API_KEY,
    rateLimitRetry: { delaysMs: [0] },
    adapter: createOpenAIAdapter(
      async (_url, init) => {
        calls++;
        assert.equal(JSON.parse(init.body).stream, stream ? true : undefined);
        return respond();
      },
      { stream },
    ),
  });
  const record = await gateway.generateDecision(
    makeDecisionInput({ fallbackProfileId: fallback.id, timeoutMs: 30_000 }),
  );
  assert.equal(calls, 1);
  assert.equal(record.providerCalls, 1);
  assert.equal(record.repairCount, 0);
  assert.equal(record.fallbackUsed, false);
  assert.equal(record.data, null);
  assert.equal(record.errorCode, code);
  assert.equal(record.receivedContent, true);
  assert.doesNotMatch(JSON.stringify(record), /TOOL_FRAGMENT/);
}

test('Chat tool fragments cannot be published by length, [DONE] or EOF', async () => {
  const delta = sseChunk([{ delta: partialTool }]);
  const cut = cutInArguments(delta);
  const padding = 'x'.repeat(OPENAI_RESPONSE_CHAR_LIMIT);
  for (const [wire, code] of [
    [
      delta + sseChunk([{ delta: {}, finish_reason: 'length' }]),
      'MODEL_OUTPUT_TRUNCATED',
    ],
    [delta + 'data: [DONE]\n\n', 'VALIDATION_ERROR'],
    [delta + 'data: {"error":{"status":502}}\n\n', 'SERVICE_UNAVAILABLE'],
    [delta, 'VALIDATION_ERROR'],
    [cut, 'VALIDATION_ERROR'],
    [cut + '\n', 'VALIDATION_ERROR'],
    [cut + '\n\n', 'VALIDATION_ERROR'],
    [delta.replace('TOOL_FRAGMENT', '$&' + padding), 'MODEL_OUTPUT_TRUNCATED'],
    [cut + padding + padding, 'MODEL_OUTPUT_TRUNCATED'],
  ]) {
    await checkToolRefusal(true, () => sseResponseFromStrings([wire]), code);
  }
});

for (const stream of [true, false]) {
  test(`Chat tool JSON refuses broken arguments, EOF and size limits (stream=${stream})`, async () => {
    for (const [body, code] of [
      [cutJson, 'VALIDATION_ERROR'],
      [cutJson.replace('tool_calls', 'tool\\u005fcalls'), 'VALIDATION_ERROR'],
      [partialChatJson('tool_calls'), 'VALIDATION_ERROR'],
      [partialChatJson('length'), 'MODEL_OUTPUT_TRUNCATED'],
      [
        cutJson + 'x'.repeat(OPENAI_RESPONSE_CHAR_LIMIT),
        'MODEL_OUTPUT_TRUNCATED',
      ],
    ]) {
      await checkToolRefusal(stream, () => chatJson(body), code);
    }
  });

  test(`Chat tool JSON abort cancels a stalled body (stream=${stream})`, async () => {
    const abort = new AbortController();
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(cutJson));
        setImmediate(() => abort.abort());
      },
      cancel() {
        cancelled = true;
      },
    });
    const adapter = createOpenAIAdapter(async () => chatJson(body), { stream });
    await assert.rejects(adapter.send(streamSendInput, abort.signal), {
      code: 'MODEL_TIMEOUT',
      receivedContent: true,
    });
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  test(`Chat tool JSON read timeout blocks approved fallback (stream=${stream})`, async () => {
    const respond = () =>
      chatJson(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(cutJson));
          },
          pull() {
            throw Object.assign(new Error('read timeout'), {
              code: 'UND_ERR_BODY_TIMEOUT',
            });
          },
        }),
      );
    await checkToolRefusal(stream, respond, 'MODEL_TIMEOUT');
  });
}

test('Chat admission estimate covers stream fields and refuses a body that only exceeds context after streaming projection', async () => {
  const normalized = {
    endpoint: 'https://aigw.fixture.test/v1',
    model: 'kimi-for-coding',
    purpose: 'decide',
    messages: makeDecisionInput().messages,
    maxOutputTokens: 1024,
    responseFormat: 'json_schema',
    tools: [],
    outputSchema: DECISION_SCHEMA,
  };
  const plain = rawCreateOpenAIAdapter(async () => Response.json({}), {
    stream: false,
  }).build(normalized);
  const plainTokens = estimateTokens(JSON.stringify(plain.body));
  assert.equal(plain.estimatedInputTokens, plainTokens);

  let wire;
  const streaming = rawCreateOpenAIAdapter(
    async (_url, init) => {
      wire = JSON.parse(init.body);
      return Response.json({
        choices: [
          { message: { content: completeDecision }, finish_reason: 'stop' },
        ],
      });
    },
    { stream: true },
  );
  const built = streaming.build(normalized);
  assert.equal(Object.hasOwn(built.body, 'stream'), false);
  assert.ok(built.estimatedInputTokens > plainTokens);
  await streaming.send(
    { ...built, model: normalized.model, apiKey: API_KEY },
    new AbortController().signal,
  );
  assert.equal(wire.stream, true);
  assert.deepEqual(wire.stream_options, { include_usage: true });
  assert.equal(
    built.estimatedInputTokens,
    estimateTokens(JSON.stringify(wire)),
  );

  let sent = 0;
  const gateway = decisionGateway(
    async () => {
      sent++;
      return Response.json({
        choices: [
          { message: { content: completeDecision }, finish_reason: 'stop' },
        ],
      });
    },
    { stream: true },
  );
  const denied = await gateway.generateDecision(
    makeDecisionInput({ maxInputTokens: plainTokens }),
  );
  assert.equal(denied.requestResult, 'budget_exceeded');
  assert.equal(denied.errorCode, 'BUDGET_EXCEEDED');
  assert.equal(denied.providerCalls, 0);
  assert.equal(sent, 0);
});
const legacyTool = { function_call: partialTool.tool_calls[0].function };
for (const stream of [true, false]) {
  test(`Chat checks tool markers before clipping a JSON chunk (stream=${stream})`, async () => {
    for (const contentType of ['application/json', 'text/plain']) {
      await checkToolRefusal(
        stream,
        () =>
          sseResponseFromStrings(
            [' '.repeat(OPENAI_RESPONSE_CHAR_LIMIT), cutJson],
            { contentType },
          ),
        'MODEL_OUTPUT_TRUNCATED',
      );
    }
  });

  test(`Chat single JSON deltas and legacy function arguments cannot be replayed (stream=${stream})`, async () => {
    for (const key of ['message', 'delta']) {
      const choice = { [key]: legacyTool, finish_reason: 'length' };
      const text = JSON.stringify({ choices: [choice] });
      await checkToolRefusal(
        stream,
        () => chatJson(text),
        'MODEL_OUTPUT_TRUNCATED',
      );
      await checkToolRefusal(
        stream,
        () => chatJson(cutInArguments(text)),
        'VALIDATION_ERROR',
      );
    }
    await checkToolRefusal(
      stream,
      () =>
        Response.json({
          object: 'chat.completion.chunk',
          choices: [{ delta: partialTool, finish_reason: null }],
        }),
      'VALIDATION_ERROR',
    );
  });

  test(`Chat preserves embedded errors alongside tool output (stream=${stream})`, async () => {
    const completeTool = {
      tool_calls: [
        {
          function: {
            name: 'observe',
            arguments: '{"pageId":"TOOL_FRAGMENT"}',
          },
        },
      ],
    };
    for (const message of [completeTool, partialTool]) {
      const payload = {
        choices: [{ message, finish_reason: null }],
        error: { code: 'server_error', status: 502 },
      };
      await checkToolRefusal(
        stream,
        () => Response.json(payload),
        'SERVICE_UNAVAILABLE',
      );
      const adapter = createOpenAIAdapter(async () => Response.json(payload), {
        stream,
      });
      const result = await adapter.send(
        streamSendInput,
        new AbortController().signal,
      );
      assert.equal(result.providerStatus, 502);
      assert.equal(result.failureSource, 'upstream_error');
      assert.equal(result.raw, '');
      assert.doesNotMatch(JSON.stringify(result), /TOOL_FRAGMENT/);
    }
  });
}

test('Chat SSE rejects unsupported tool channels even at EOF or [DONE]', async () => {
  for (const choice of [{ delta: legacyTool }, { message: partialTool }]) {
    for (const end of ['', 'data: [DONE]\n\n'])
      await checkToolRefusal(
        true,
        () => sseResponseFromStrings([sseChunk([choice]), end]),
        'VALIDATION_ERROR',
      );
  }
});

test('Chat text truncated inside content still gets a format repair', async () => {
  let calls = 0;
  const gateway = decisionGateway(
    async () => {
      if (++calls === 1)
        return chatJson(
          '{"choices":[{"message":{"tool_calls":[],"content":"{\\"tool_calls\\":[',
        );
      return Response.json({
        choices: [{ message: { content: completeDecision } }],
      });
    },
    { stream: false },
  );
  const record = await gateway.generateDecision(makeDecisionInput());
  assert.equal(record.requestResult, 'repaired');
  assert.equal(record.repairCount, 1);
  assert.equal(calls, 2);
});

test('6e. non-streaming OpenAI JSON body over the output cap is MODEL_OUTPUT_TRUNCATED', async () => {
  const body = JSON.stringify({
    choices: [
      {
        message: {
          role: 'assistant',
          content: 'x'.repeat(OPENAI_RESPONSE_CHAR_LIMIT + 1),
        },
      },
    ],
  });
  const response = Response.json(JSON.parse(body));
  const result = await rawCreateOpenAIAdapter(async () => response, {
    stream: false,
  }).send(
    {
      model: 'kimi-for-coding',
      endpoint: 'https://aigw.fixture.test/v1/chat/completions',
      body: { model: 'kimi-for-coding' },
      apiKey: API_KEY,
    },
    new AbortController().signal,
  );
  assert.equal(result.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(result.raw, '');
  assert.equal(result.usage, null);
});

test('11. without [DONE], a secondary finish cannot publish the unfinished primary decision', async () => {
  const stream = (finishReason) =>
    sseResponseFromStrings([
      sseChunk([
        {
          index: 1,
          delta: { content: completeDecision },
          finish_reason: 'stop',
        },
        {
          index: 0,
          delta: { content: completeDecision },
          finish_reason: finishReason,
        },
      ]),
      sseChunk([], { usage: { prompt_tokens: 7, completion_tokens: 4 } }),
    ]);
  const bad = await decisionGateway(async () => stream(null)).generateDecision(
    makeDecisionInput(),
  );
  assert.equal(bad.requestResult, 'malformed');
  assert.equal(bad.errorCode, 'VALIDATION_ERROR');
  assert.equal(bad.data, null);
  assert.equal(bad.repairCount, 0);
  assert.equal(bad.providerCalls, 1);
  assert.equal(bad.usageSource, 'reported');
  const good = await decisionGateway(async () =>
    stream('stop'),
  ).generateDecision(makeDecisionInput());
  assert.equal(good.requestResult, 'ok');
  assert.deepEqual(good.data, JSON.parse(completeDecision));
});

test('12. SSE event attributes after data still classify the frame as an error', async () => {
  const error = JSON.stringify({
    status: 429,
    message: 'fixture rate limited',
  });
  for (const lines of [
    `event: error\ndata: ${error}\n\n`,
    `data: ${error}\nevent: error\n\n`,
    'data: {\ndata: "status":429,\ndata: "message":"fixture rate limited"\ndata: }\nevent: error\n\n',
  ]) {
    const record = await decisionGateway(async () =>
      sseResponseFromStrings([completedChunk, lines, 'data: [DONE]\n\n']),
    ).generateDecision(makeDecisionInput());
    assert.equal(record.requestResult, 'rate_limited');
    assert.equal(record.errorCode, 'RATE_LIMITED');
    assert.equal(record.providerStatus, 429);
    assert.equal(record.providerCalls, 1);
    assert.equal(record.repairCount, 0);
    assert.equal(record.data, null);
    assert.match(record.rawOutput, /fixture rate limited/u);
  }
  const rejected = await decisionGateway(async () =>
    sseResponseFromStrings([
      completedChunk,
      'event: error\ndata: {"status":400,"message":"fixture schema rejection"}\n\n',
    ]),
  ).generateDecision(makeDecisionInput());
  assert.equal(rejected.requestResult, 'malformed');
  assert.equal(rejected.errorCode, 'VALIDATION_ERROR');
  assert.equal(rejected.providerStatus, 400);
  assert.equal(rejected.providerCalls, 1);
  assert.equal(rejected.repairCount, 0);
  assert.match(rejected.rawOutput, /fixture schema rejection/u);
});

test('13. SSE with no content and an explicit null matches the non-streaming repair path', async () => {
  const bodies = [];
  async function run(stream) {
    const sent = [];
    const record = await decisionGateway(
      async (_url, init) => {
        sent.push(JSON.parse(init.body));
        const first = sent.length === 1;
        const content = first ? null : completeDecision;
        if (stream)
          return sseResponseFromStrings([
            sseChunk(
              [
                {
                  index: 0,
                  delta: { role: 'assistant', content },
                  finish_reason: 'stop',
                },
              ],
              { model: 'matched-shape-fixture' },
            ),
            'data: [DONE]\n\n',
          ]);
        return Response.json({
          object: 'chat.completion',
          model: 'matched-shape-fixture',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
        });
      },
      { stream },
    ).generateDecision(makeDecisionInput());
    bodies.push(sent);
    return record;
  }
  const json = await run(false);
  const stream = await run(true);
  for (const result of [json, stream]) {
    assert.equal(result.requestResult, 'repaired');
    assert.equal(result.repairCount, 1);
    assert.equal(result.providerCalls, 2);
  }
  for (const key of [
    'data',
    'rawOutput',
    'reportedModelId',
    'usageSource',
    'inputTokens',
    'outputTokens',
    'requests',
  ]) {
    assert.deepEqual(stream[key], json[key], key);
  }
  assert.deepEqual(
    bodies[0][1].messages,
    bodies[1][1].messages,
    'same repair guidance',
  );
  assert.deepEqual(
    JSON.parse(stream.rawOutput.split('\n')[0]).choices[0].message.content,
    null,
  );
});

test('14. [DONE] wins independently of chunking, including a CR delimiter and a large ignored tail', async () => {
  // A chunk can end with CR and the socket need not close or send LF.
  const terminal = `${completedChunk}data: [DONE]\r`;
  let pulls = 0;
  let cancelled = 0;
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (++pulls === 1) controller.enqueue(encoder.encode(terminal));
          // Deliberately never send anything after the terminal CR.
        },
        cancel() {
          cancelled++;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150);
  try {
    const outcome = await createOpenAIAdapter(async () => response).send(
      streamSendInput,
      controller.signal,
    );
    assert.equal(outcome.errorCode, null);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(pulls, 1);
  assert.equal(cancelled, 1);
  assert.equal(response.body.locked, false);
  const bigTail = '\n' + 'x'.repeat(8 * 1024 * 1024 + 1);
  for (const chunks of [[terminal, bigTail], [terminal + bigTail]]) {
    const res = await createOpenAIAdapter(async () =>
      sseResponseFromStrings(chunks),
    ).send(streamSendInput, AbortSignal.timeout(1500));
    assert.equal(res.errorCode, null);
    assert.equal(
      JSON.parse(res.raw).choices[0].message.content,
      completeDecision,
    );
  }
});

test('15. reader cleanup cannot pin a [DONE] response or an aborted read', async () => {
  for (const completes of [true, false]) {
    let cancelCount = 0;
    const response = new Response(
      new ReadableStream({
        start(controller) {
          if (completes)
            controller.enqueue(
              encoder.encode(`${completedChunk}data: [DONE]\n\n`),
            );
        },
        cancel() {
          cancelCount++;
          return new Promise(() => {});
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
    const controller = new AbortController();
    const adapter = createOpenAIAdapter(async () => response);
    const result = adapter.send(streamSendInput, controller.signal).then(
      (data) => ({ error: data.errorCode }),
      (error) => ({ error: error.code }),
    );
    if (!completes) setImmediate(() => controller.abort());
    let guard;
    try {
      const outcome = await Promise.race([
        result,
        new Promise((resolve) => {
          guard = setTimeout(() => resolve({ error: 'LOCAL_TEST_GUARD' }), 150);
        }),
      ]);
      assert.deepEqual(outcome, { error: completes ? null : 'MODEL_TIMEOUT' });
    } finally {
      clearTimeout(guard);
      controller.abort();
    }
    assert.equal(cancelCount, 1);
    assert.equal(response.body.locked, false);
  }
});

test('16. generic and JSON media types use bounded fallback and cannot turn an aborted read into EOF', async () => {
  for (const contentType of [
    'application/json; profile="https://type.invalid/text/event-stream"',
    'application/vnd.fixture+json; charset=utf-8',
    'text/plain',
    null,
  ]) {
    const jsonWire = JSON.stringify({
      choices: [{ message: { content: completeDecision } }],
    });
    const headers = contentType === null ? {} : { 'content-type': contentType };
    const record = await decisionGateway(
      async () => new Response(encoder.encode(jsonWire), { headers }),
    ).generateDecision(makeDecisionInput());
    assert.equal(record.requestResult, 'ok', contentType);
    // A transport may close on abort instead of rejecting its read. Full
    // JSON pending EOF must still be discarded rather than parsed as success.
    const abort = new AbortController();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(jsonWire));
          abort.signal.addEventListener('abort', () => controller.close(), {
            once: true,
          });
        },
      }),
      { headers },
    );
    const pending = createOpenAIAdapter(async () => response).send(
      streamSendInput,
      abort.signal,
    );
    setImmediate(() => abort.abort());
    await assert.rejects(pending, { code: 'MODEL_TIMEOUT' });
    assert.equal(response.body.locked, false);
  }
});

test('17. a complete usage block survives a partial trailer or local size refusal', async () => {
  const usage = { prompt_tokens: 31, completion_tokens: 420 };
  const reported = sseChunk([], { usage, model: 'reported-model' });
  for (const limit of [false, true]) {
    const terminal = limit
      ? `: ${'h'.repeat(OPENAI_RESPONSE_CHAR_LIMIT)}\n`
      : 'data: [DONE]\n\n';
    const record = await decisionGateway(async () =>
      sseResponseFromStrings([
        completedChunk,
        reported,
        sseChunk([], { usage: { prompt_tokens: -1 } }),
        terminal,
      ]),
    ).generateDecision(makeDecisionInput());
    assert.equal(record.errorCode, limit ? 'MODEL_OUTPUT_TRUNCATED' : null);
    assert.equal(record.usageSource, 'reported');
    assert.equal(record.inputTokens, 31);
    assert.equal(record.outputTokens, 420);
    assert.equal(record.reportedModelId, 'reported-model');
  }
});

test('18. fragmented headerless streams use the SSE bound once classified and give abort timers a turn', async () => {
  const prelude = '\n'.repeat(OPENAI_RESPONSE_CHAR_LIMIT + 1);
  const end = `${completedChunk}data: [DONE]\n\n`;
  for (const chunks of [[prelude, end], [prelude + end]]) {
    const response = sseResponseFromStrings(chunks, { contentType: null });
    const result = await createOpenAIAdapter(async () => response).send(
      streamSendInput,
      new AbortController().signal,
    );
    assert.equal(result.errorCode, null);
    assert.equal(
      JSON.parse(result.raw).choices[0].message.content,
      completeDecision,
    );
    assert.equal(response.body.locked, false);
  }
  const abort = new AbortController();
  let pulls = 0;
  let cancelled = 0;
  let timer;
  const frame = encoder.encode('data: {"choices":[]}\n\n');
  const terminal = encoder.encode(end);
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (++pulls === 1) timer = setTimeout(() => abort.abort(), 0);
          if (pulls <= 6000) controller.enqueue(frame);
          else {
            controller.enqueue(terminal);
            controller.close();
          }
        },
        cancel() {
          cancelled++;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  try {
    await assert.rejects(
      createOpenAIAdapter(async () => response).send(
        streamSendInput,
        abort.signal,
      ),
      { code: 'MODEL_TIMEOUT' },
    );
  } finally {
    clearTimeout(timer);
  }
  assert.ok(pulls <= 6000);
  assert.equal(cancelled, 1);
  assert.equal(response.body.locked, false);

  // A single coalesced transport read must not monopolize the event loop so
  // a total-deadline AbortSignal can fire while the parser scans its frames.
  const manyFrames = 'data: {"choices":[]}\n\n'.repeat(100_000) + end;
  const coalescedAbort = new AbortController();
  let coalescedPulls = 0;
  let coalescedCancel = 0;
  let parseTimer;
  const coalescedResponse = new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (coalescedPulls++ === 0) {
            controller.enqueue(encoder.encode(manyFrames));
            parseTimer = setTimeout(() => coalescedAbort.abort(), 1);
          }
        },
        cancel() {
          coalescedCancel++;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  try {
    await assert.rejects(
      createOpenAIAdapter(async () => coalescedResponse).send(
        streamSendInput,
        coalescedAbort.signal,
      ),
      { code: 'MODEL_TIMEOUT' },
    );
  } finally {
    clearTimeout(parseTimer);
  }
  assert.equal(coalescedCancel, 1);
  assert.equal(coalescedResponse.body.locked, false);
});

test('19. escaped output and structural entries hit the SSE cap before another network read', async () => {
  const escaped = sseChunk([{ delta: { content: '\0'.repeat(5700) } }]).repeat(
    2,
  );
  const emptyTools = Array.from({ length: 30 }, (_, batch) =>
    sseChunk([
      {
        delta: {
          tool_calls: Array.from({ length: 50 }, (_, i) => ({
            index: batch * 50 + i,
          })),
        },
      },
    ]),
  ).join('');
  for (const payload of [escaped, emptyTools]) {
    let pulls = 0;
    let cancelled = 0;
    const response = new Response(
      new ReadableStream(
        {
          pull(controller) {
            if (++pulls === 1) controller.enqueue(encoder.encode(payload));
          },
          cancel() {
            cancelled++;
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { 'content-type': 'text/event-stream' } },
    );
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 150);
    try {
      const result = await createOpenAIAdapter(async () => response).send(
        streamSendInput,
        abort.signal,
      );
      assert.equal(result.errorCode, 'MODEL_OUTPUT_TRUNCATED');
      assert.equal(result.raw, '');
      assert.equal(pulls, 1);
      assert.equal(cancelled, 1);
      assert.equal(response.body.locked, false);
    } finally {
      clearTimeout(timer);
    }
  }
});

test('20. environment streaming leaves unprobed native-tools and image combinations non-streaming', async () => {
  const previous = process.env[OPENAI_STREAM_ENV];
  process.env[OPENAI_STREAM_ENV] = '1';
  try {
    for (const input of [
      {
        responseFormat: 'native_tools',
        tools: [{ name: 'observe', parameters: { type: 'object' } }],
      },
      {
        responseFormat: 'json_schema',
        tools: [],
        imageUrls: {
          '88888888-8888-4888-8888-888888888888':
            'https://fixture.invalid/approved.png',
        },
      },
    ]) {
      let body;
      const adapter = rawCreateOpenAIAdapter(async (_url, init) => {
        body = JSON.parse(init.body);
        return Response.json({
          choices: [{ message: { content: completeDecision } }],
        });
      });
      const normalized = {
        endpoint: 'https://aigw.fixture.test/v1',
        model: 'kimi-for-coding',
        purpose: 'decide',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'offline' }] },
        ],
        maxOutputTokens: 100,
        outputSchema: DECISION_SCHEMA,
        tools: input.tools,
        responseFormat: input.responseFormat,
        imageUrls: input.imageUrls,
      };
      const built = adapter.build(normalized);
      await adapter.send(
        {
          model: normalized.model,
          endpoint: built.endpoint,
          body: built.body,
          apiKey: API_KEY,
        },
        new AbortController().signal,
      );
      assert.equal(Object.hasOwn(body, 'stream'), false);
      assert.equal(Object.hasOwn(body, 'stream_options'), false);
    }
  } finally {
    if (previous === undefined) delete process.env[OPENAI_STREAM_ENV];
    else process.env[OPENAI_STREAM_ENV] = previous;
  }
});

test('21. the default preserves providers that reject streaming request fields', async () => {
  const previous = process.env[OPENAI_STREAM_ENV];
  try {
    delete process.env[OPENAI_STREAM_ENV];
    let count = 0;
    const adapter = rawCreateOpenAIAdapter(async (_url, init) => {
      count++;
      const body = JSON.parse(init.body);
      assert.equal(Object.hasOwn(body, 'stream'), false);
      assert.equal(Object.hasOwn(body, 'stream_options'), false);
      return Response.json({
        choices: [{ message: { content: completeDecision } }],
      });
    });
    const record = await createGateway({
      profiles: [makeProfile()],
      decryptKey: () => API_KEY,
      adapter,
    }).generateDecision(makeDecisionInput());
    assert.equal(count, 1);
    assert.equal(record.requestResult, 'ok');
    assert.deepEqual(record.data, JSON.parse(completeDecision));
  } finally {
    if (previous === undefined) delete process.env[OPENAI_STREAM_ENV];
    else process.env[OPENAI_STREAM_ENV] = previous;
  }
});
