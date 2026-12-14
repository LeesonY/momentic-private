import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ReadableStream } from 'node:stream/web';
import { test } from 'node:test';
import {
  createGateway,
  createOpenAIAdapter,
  FIXTURE,
  OPENAI_RESPONSE_CHAR_LIMIT,
  unwrapProviderOutput,
} from '../dist/index.js';
import { probeProviderCapability } from '../dist/capability-probe.js';

const endpoint = 'https://provider.test/v1/responses';
const apiKey = 'fixture-only-key';
const model = 'wire-fixture';
const profile = {
  id: FIXTURE.profileId,
  name: 'Responses',
  version: 1,
  endpoint,
  configuredModelId: model,
  kind: 'openai_compatible',
  dataBoundary: 'external',
  encryptedApiKey: 'fixture-slot',
  approvedFallbackIds: [],
  capabilities: { structuredOutput: true, nativeTools: true, imageInput: true },
  responseFormat: 'json_schema',
  status: 'ready',
  reasoningEffort: 'medium',
  maxOutputTokens: 2000,
};
const schema = {
  type: 'object',
  required: ['done'],
  additionalProperties: false,
  properties: { done: { type: 'boolean' } },
};
const messages = [
  { role: 'user', content: [{ type: 'text', text: 'Return JSON' }] },
];
const input = {
  endpoint,
  model,
  messages,
  purpose: 'decide',
  tools: [],
  maxOutputTokens: 2000,
  outputSchema: schema,
};
const request = {
  profileId: profile.id,
  taskId: FIXTURE.taskId,
  contextVersion: 1,
  role: 'executor',
  promptVersion: 'test',
  purpose: 'decide',
  toolSchemas: [],
  approvedImageIds: [],
  messages,
  outputSchema: schema,
  timeoutMs: 30_000,
};
const signal = new AbortController().signal;
const message = (text) => ({
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text }],
});
const call = (name, args) => ({
  type: 'function_call',
  name,
  call_id: 'call_1',
  status: 'completed',
  arguments: JSON.stringify(args),
});
const complete = (...output) => ({
  object: 'response',
  status: 'completed',
  model,
  output,
  usage: { input_tokens: 21, output_tokens: 7 },
});
const frame = (event) =>
  `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`;
const terminal = (response) =>
  frame({ type: `response.${response.status}`, response });
const sse = (data) =>
  new Response(data, { headers: { 'content-type': 'text/event-stream' } });
const gateway = (transport, options = {}) =>
  createGateway({
    profiles: [profile],
    decryptKey: () => apiKey,
    adapter: createOpenAIAdapter(transport, options),
    rateLimitRetry: { delaysMs: [0, 0] },
  });
async function send(response, options = {}) {
  const adapter = createOpenAIAdapter(async () => response, options);
  return adapter.send({ ...adapter.build(input), model, apiKey }, signal);
}

test('only the explicit responses path selects Responses, with existing endpoint checks', () => {
  const adapter = createOpenAIAdapter(async () =>
    assert.fail('build must not send'),
  );
  for (const url of [endpoint, endpoint + '/', endpoint + '//']) {
    const built = adapter.build({ ...input, endpoint: url });
    assert.equal(built.endpoint, endpoint);
    assert.equal(built.body.store, false);
    assert.equal(built.body.text.format.type, 'json_schema');
    assert.deepEqual(built.body.text.format.schema, schema);
    assert.equal(built.body.text.format.strict, false);
    assert.equal(built.body.max_output_tokens, 2000);
    assert.equal(built.body.reasoning, undefined);
    assert.equal(built.body.messages, undefined);
    assert.equal(built.body.max_completion_tokens, undefined);
  }
  for (const url of [
    'https://responses',
    'https://provider.test/v1',
    'https://provider.test/responses',
    'https://provider.test/v2/responses',
    'https://provider.test/proxy/v1/responses',
    'https://provider.test//v1/responses',
    'https://provider.test/v1/responses/extra',
    'https://provider.test/not-responses',
    'https://provider.test/v1/chat/completions',
  ]) {
    const built = adapter.build({ ...input, endpoint: url });
    assert.equal(
      built.endpoint,
      url.endsWith('/chat/completions') ? url : url + '/chat/completions',
    );
    assert.ok(built.body.messages);
    assert.equal(built.body.input, undefined);
  }
  for (const url of [
    'http://external.test/v1/responses',
    endpoint + '?foo=x',
    endpoint + '#fragment',
  ])
    assert.throws(() => adapter.build({ ...input, endpoint: url }), {
      code: 'MODEL_NOT_CONFIGURED',
    });
  assert.throws(
    () =>
      adapter.build({
        ...input,
        messages: [
          { role: 'user', content: [{ type: 'image', artifactId: 'missing' }] },
        ],
      }),
    { code: 'MODEL_NOT_CONFIGURED' },
  );
});

test('stateless JSON round trip preserves local schema repair, usage and image redaction', async () => {
  const sent = [];
  const image = 'data:image/png;base64,ZmFrZQ==';
  const gw = createGateway({
    profiles: [profile],
    decryptKey: () => apiKey,
    resolveArtifact: async () => ({ url: image }),
    adapter: createOpenAIAdapter(
      async (url, init) => {
        sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return Response.json(
          complete(
            { type: 'reasoning', encrypted_content: 'ignore-this-state' },
            { ...message('working'), phase: 'commentary' },
            message(sent.length === 1 ? '{"done":"true"}' : '{"done":true}'),
          ),
        );
      },
      { stream: false },
    ),
  });
  const record = await gw.generateDecision({
    ...request,
    approvedImageIds: [FIXTURE.imageId],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'return JSON' }] },
      ...messages,
      {
        role: 'tool',
        content: [{ type: 'image', artifactId: FIXTURE.imageId }],
      },
    ],
  });
  assert.equal(record.requestResult, 'repaired');
  assert.deepEqual(record.data, { done: true });
  assert.equal(record.reportedModelId, model);
  assert.equal(record.inputTokens, 42);
  assert.equal(record.outputTokens, 14);
  assert.equal(record.repairCount, 1);
  assert.equal(sent.length, 2);
  for (const { url, headers, body } of sent) {
    assert.equal(url, endpoint);
    assert.equal(headers.authorization, `Bearer ${apiKey}`);
    assert.equal(body.model, model);
    assert.deepEqual(body.reasoning, { effort: 'medium' });
    assert.equal(body.store, false);
    assert.equal(body.stream, undefined);
    assert.equal(body.input[0].role, 'system');
    assert.equal(body.input[1].content[0].type, 'input_text');
    assert.equal(body.input[2].role, 'user');
    assert.deepEqual(body.input[2].content[0], {
      type: 'input_image',
      image_url: image,
      detail: 'auto',
    });
  }
  for (const hidden of [apiKey, image, 'ignore-this-state'])
    assert.ok(!JSON.stringify(record).includes(hidden));
});

test('fragmented SSE uses completed output once, with no stream_options or reasoning text', async () => {
  const text = '{"done":true}';
  const wire =
    frame({ type: 'response.created', response: { status: 'in_progress' } }) +
    frame({ type: 'response.output_text.delta', delta: '不完整' }) +
    terminal(complete(message(text)));
  const bytes = Buffer.from(wire);
  let cancelled = false;
  let payload;
  const result = await gateway(
    async (_url, init) => {
      payload = JSON.parse(init.body);
      return sse(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 3)
              controller.enqueue(bytes.subarray(i, i + 3));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    },
    { stream: true },
  ).generateDecision(request);
  assert.equal(result.requestResult, 'ok');
  assert.deepEqual(result.data, { done: true });
  assert.equal(result.requests, 1);
  assert.equal(result.outputTokens, 7);
  assert.equal(cancelled, true);
  assert.equal(payload.stream, true);
  assert.equal(payload.stream_options, undefined);
});

test('flat function tools and completed calls use existing tool and note normalization', async () => {
  const tool = {
    name: 'observe',
    parameters: { type: 'object', properties: {} },
  };
  const adapter = createOpenAIAdapter(async () =>
    Response.json(complete(message('检查当前页'), call('observe', {}))),
  );
  const built = adapter.build({
    ...input,
    responseFormat: 'native_tools',
    tools: [tool],
  });
  assert.deepEqual(built.body.tools, [
    { type: 'function', ...tool, strict: false },
  ]);
  assert.equal(built.body.text, undefined);
  const result = await adapter.send({ ...built, apiKey, model }, signal);
  assert.deepEqual(JSON.parse(unwrapProviderOutput(result.raw)), {
    done: false,
    note: '检查当前页',
    toolCalls: [{ name: 'observe', args: {} }],
  });
  const json = adapter.build({
    ...input,
    responseFormat: 'json_object',
    tools: [tool],
  });
  assert.deepEqual(json.body.text.format, { type: 'json_object' });
  assert.equal(json.body.tools, undefined);
});

for (const stream of [true, false])
  test(`all three Responses probes use the same wire, stream=${stream}`, async () => {
    const fixture = {
      code: '00010428',
      dataUrl: 'data:image/png;base64,ZmFrZQ==',
    };
    const sent = [];
    const transport = async (url, init) => {
      const body = JSON.parse(init.body);
      sent.push({ url, body });
      const parts = body.input[0].content;
      const token = /token 必须是 "([0-9a-f]+)"/.exec(parts[0].text)?.[1];
      const output =
        parts.length === 2
          ? message(JSON.stringify({ code: fixture.code }))
          : body.tools
            ? call(body.tools[0].name, { token })
            : message(
                '{"structuredOutput":true,"nativeTools":false,"imageInput":false}',
              );
      return stream
        ? sse(terminal(complete(output)))
        : Response.json(complete(output));
    };
    const adapter = createOpenAIAdapter(transport, { stream });
    adapter.probeCapability = (probe, s) =>
      probeProviderCapability(
        transport,
        adapter.kind,
        probe,
        s,
        () => fixture,
        { stream },
      );
    const gw = createGateway({
      profiles: [{ ...profile, status: 'untested' }],
      decryptKey: () => apiKey,
      adapter,
    });
    const record = await gw.capabilityProbe(profile.id, 2000);
    assert.equal(record.data?.status, 'ready');
    assert.equal(record.requests, 3);
    assert.equal(record.inputTokens, 63);
    assert.equal(record.outputTokens, 21);
    assert.deepEqual(record.data.capabilities, profile.capabilities);
    assert.equal(sent.length, 3);
    for (const [index, { url, body }] of sent.entries()) {
      assert.equal(url, endpoint);
      assert.equal(body.store, false);
      assert.equal(body.stream === true, stream || index === 1);
      assert.equal(body.reasoning.effort, 'medium');
      assert.equal(body.max_output_tokens, 2000);
    }
    assert.ok(
      sent.every(({ body }) => body.text?.format?.type === 'json_schema'),
    );
    assert.equal(sent[1].body.tools[0].name, 'localqa_probe_echo');
    assert.deepEqual(sent[1].body.tool_choice, {
      type: 'function',
      name: 'localqa_probe_echo',
    });
    assert.equal(sent[0].body.tool_choice, undefined);
    assert.equal(sent[2].body.tool_choice, undefined);
    assert.equal(sent[2].body.tools[0].name, 'localqa_probe_echo');
    assert.equal(sent[2].body.input[0].content[1].image_url, fixture.dataUrl);
    assert.ok(!JSON.stringify(sent).includes(fixture.code));
  });

test('probe defaults to external HTTPS and respects the context limit before sending', async () => {
  let calls = 0;
  const adapter = createOpenAIAdapter(async () => {
    calls++;
    return Response.json(complete(message('{}')));
  });
  const probe = {
    endpoint,
    model,
    apiKey,
    capability: 'nativeTools',
    maxOutputTokens: 512,
  };
  for (const [params, code] of [
    [
      { endpoint: 'http://unapproved.test/v1/responses' },
      'MODEL_NOT_CONFIGURED',
    ],
    [{ maxInputTokens: 1 }, 'BUDGET_EXCEEDED'],
  ]) {
    const r = await adapter.probeCapability({ ...probe, ...params }, signal);
    assert.equal(r.providerCalls, 0);
    assert.equal(r.errorCode, code);
  }
  assert.equal(calls, 0);
  const r = await adapter.probeCapability(probe, signal);
  assert.equal(r.providerCalls, 1);
  assert.equal(r.supported, false);
  assert.equal(calls, 1);
});

test('no fallback or output repair after provider refusals, missing models or billing errors', async () => {
  for (const [status, code] of [
    [400, 'VALIDATION_ERROR'],
    [403, 'MODEL_NOT_CONFIGURED'],
    [404, 'VALIDATION_ERROR'],
    [402, 'MODEL_BILLING_REQUIRED'],
  ]) {
    const urls = [];
    const result = await gateway(async (url, init) => {
      urls.push(url);
      assert.equal(init.redirect, 'error');
      return Response.json(
        {
          error: { message: apiKey },
          input: 'ECHO_INPUT',
          output: [{ encrypted_content: 'ECHO_STATE' }],
        },
        { status },
      );
    }).generateDecision(request);
    assert.doesNotMatch(JSON.stringify(result), /ECHO_INPUT|ECHO_STATE/);
    assert.deepEqual(urls, [endpoint]);
    assert.equal(result.providerStatus, status);
    assert.equal(result.errorCode, code);
    assert.equal(result.data, null);
    assert.equal(result.repairCount, 0);
    assert.ok(!JSON.stringify(result).includes(apiKey));
  }
});

test('incomplete, refused, oversized and malformed replies never publish decisions', async () => {
  const ok = complete(message('{"done":true}'));
  const partial = {
    ...ok,
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
  };
  for (const response of [
    Response.json(partial),
    sse(terminal(partial)),
    Response.json(complete(message('x'.repeat(OPENAI_RESPONSE_CHAR_LIMIT)))),
  ]) {
    const result = await send(response);
    assert.equal(result.raw, '');
    assert.equal(result.errorCode, 'MODEL_OUTPUT_TRUNCATED');
  }
  for (const response of [
    Response.json({ done: true }),
    Response.json({ ...ok, status: 'in_progress' }),
    Response.json(
      complete({
        ...message(''),
        content: [{ type: 'refusal', refusal: 'no' }],
      }),
    ),
    Response.json(complete(call('click', {}), call('click', {}))),
    Response.json(complete({ ...call('click', {}), status: 'in_progress' })),
    sse(
      frame({ type: 'response.output_text.delta', delta: '{"done":true}' }) +
        'data: [DONE]\n\n',
    ),
    sse(frame({ type: 'response.completed', response: partial })),
    sse('event: response.completed\ndata: invalid\n\n'),
  ]) {
    const r = await send(response);
    assert.equal(r.raw, '');
    assert.equal(r.errorCode, 'VALIDATION_ERROR');
  }
});

test('failed Responses events retain usage, never replay after partial arguments or leak provider data', async () => {
  const failed = {
    ...complete(),
    status: 'failed',
    error: { code: 'server_error', message: apiKey },
  };
  const result = await gateway(
    async () =>
      sse(
        frame({
          type: 'response.function_call_arguments.delta',
          delta: '{"id":',
        }) + terminal(failed),
      ),
    { stream: true },
  ).generateDecision(request);
  assert.equal(result.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(result.providerCalls, 1);
  assert.equal(result.receivedContent, true);
  assert.equal(result.outputTokens, 7);
  assert.equal(result.providerFailureSource, 'upstream_error');
  assert.ok(!JSON.stringify(result).includes(apiKey));
  for (const [code, expected] of [
    ['context_length_exceeded', 'VALIDATION_ERROR'],
    ['model_not_found', 'MODEL_NOT_CONFIGURED'],
    ['insufficient_quota', 'MODEL_BILLING_REQUIRED'],
    ['rate_limit_exceeded', 'RATE_LIMITED'],
  ]) {
    const r = await send(sse(frame({ type: 'error', code, message: apiKey })));
    assert.equal(r.errorCode, expected);
    assert.equal(r.raw, '');
    assert.ok(!r.logSample.includes(apiKey));
  }
});

test('Responses requires a terminated event and matching response identity before publishing a tool', async () => {
  const created = frame({
    type: 'response.created',
    response: { id: 'resp_1', status: 'in_progress' },
  });
  const output = complete(call('observe', {}));
  const wire = terminal({ ...output, id: 'resp_1' });
  for (const end of [
    wire.trimEnd(),
    wire.trimEnd() + '\n',
    wire.trimEnd() + '\ndata: [DONE]\n\n',
    terminal({ ...output, id: 'resp_2' }),
    terminal(output),
  ]) {
    const r = await send(sse(created + end));
    assert.equal(r.errorCode, 'VALIDATION_ERROR');
    assert.equal(r.raw, '');
  }
  const ok = await send(sse(created + wire));
  assert.equal(ok.errorCode, null);
  assert.equal(
    JSON.parse(unwrapProviderOutput(ok.raw)).toolCalls[0].name,
    'observe',
  );
});

test('named delta framing is bounded by the raw stream cap, independent of output size', async () => {
  const wire = frame({ type: 'response.output_text.delta', delta: 'x' }).repeat(
    2200,
  );
  const r = await send(
    sse(wire + terminal(complete(message('x'.repeat(2200))))),
  );
  assert.equal(r.errorCode, null);
  assert.equal(r.usage.outputTokens, 7);
  assert.equal(unwrapProviderOutput(r.raw).length, 2200);
});

test('partial responses cannot trigger an approved fallback, including a body timeout', async () => {
  const fallback = {
    ...profile,
    id: FIXTURE.fallbackProfileId,
    configuredModelId: 'fallback',
  };
  const partial = frame({
    type: 'response.function_call_arguments.delta',
    delta: '{"id":',
  });
  for (const scenario of ['timeout', 'rate_limited', 'before_content']) {
    let sent = 0;
    const gw = createGateway({
      profiles: [{ ...profile, approvedFallbackIds: [fallback.id] }, fallback],
      decryptKey: () => apiKey,
      adapter: createOpenAIAdapter(
        async () => {
          if (++sent > 1)
            return Response.json(complete(message('{"done":true}')));
          if (scenario === 'timeout')
            return sse(
              new ReadableStream({
                start(c) {
                  c.enqueue(Buffer.from(partial));
                },
                pull() {
                  throw Object.assign(new Error('timeout'), {
                    code: 'UND_ERR_BODY_TIMEOUT',
                  });
                },
              }),
            );
          return sse(
            (scenario === 'before_content' ? '' : partial) +
              terminal({
                ...complete(),
                status: 'failed',
                error: { code: 'rate_limit_exceeded' },
              }),
          );
        },
        { stream: true },
      ),
    });
    const r = await gw.generateDecision({
      ...request,
      fallbackProfileId: fallback.id,
    });
    assert.equal(r.fallbackUsed, scenario === 'before_content');
    assert.equal(sent, scenario === 'before_content' ? 2 : 1);
    assert.equal(r.requests, sent);
    assert.equal(r.providerCalls, sent);
    if (scenario === 'before_content') {
      assert.equal(r.inputTokens, 42);
      assert.equal(r.outputTokens, 14);
      assert.equal(r.requestResult, 'ok');
    } else {
      assert.equal(r.receivedContent, true);
      assert.equal(r.data, null);
      assert.equal(
        r.errorCode,
        scenario === 'timeout' ? 'MODEL_TIMEOUT' : 'RATE_LIMITED',
      );
    }
  }
});

test('complete masks caller-supplied values on the wire and in diagnostics, and rejects invalid model IDs', async () => {
  const hidden = ['DEMO_VALUE_DEVICE_7', 'DEMO_VALUE_SECOND_8'];
  const body = {
    taskId: request.taskId,
    contextVersion: 1,
    purpose: 'decide',
    profileId: profile.id,
    outputSchema: schema,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'check ' + hidden.join(' ') }],
      },
    ],
    sensitiveValues: [hidden[0]],
  };
  for (const id of [model, 'x'.repeat(201), 'bad\nmodel']) {
    let sent;
    const r = await gateway(async (_url, init) => {
      sent = init.body;
      return Response.json({
        ...complete(message('{"done":true}')),
        model: id,
      });
    }).complete(body, { ...request, sensitiveValues: [hidden[1]] });
    assert.ok(sent);
    assert.doesNotMatch(sent + r.outboundRedacted, /DEMO_VALUE/);
    assert.equal(r.errorCode, id === model ? null : 'VALIDATION_ERROR');
    assert.equal(r.reportedModelId, id === model ? model : null);
  }
});

test('a composed capability refusal, changing reported model, or malformed initial result never yields ready', async () => {
  for (const scenario of [
    'tool',
    'image',
    'model_change',
    'bad_json',
    'bad_arguments',
    'timeout',
  ]) {
    let n = 0;
    const transport = async (_url, init) => {
      const body = JSON.parse(init.body);
      n++;
      if (n === 1)
        return Response.json({
          ...complete(
            message(
              scenario === 'bad_json'
                ? 'not json'
                : '{"structuredOutput":true,"nativeTools":false,"imageInput":false}',
            ),
          ),
          model: scenario === 'model_change' ? undefined : model,
        });
      if (n === 2 && scenario === 'timeout')
        throw Object.assign(new Error('deadline'), { code: 'MODEL_TIMEOUT' });
      const reject =
        body.text?.format?.type === 'json_schema' &&
        ((scenario === 'tool' && body.tools) ||
          (scenario === 'image' &&
            body.input[0].content[1]?.type === 'input_image'));
      if (reject)
        return new Response('unsupported combination', { status: 400 });
      const token = /token 必须是 "([0-9a-f]+)"/.exec(
        body.input[0].content[0].text,
      )?.[1];
      if (scenario === 'bad_arguments')
        return Response.json(
          complete({ ...call('localqa_probe_echo', {}), arguments: '{' }),
        );
      const item = token
        ? call(body.tools[0].name, { token })
        : message('{"code":"01354892"}');
      return Response.json({
        ...complete(item),
        model: n === 3 && scenario === 'model_change' ? 'another-model' : model,
      });
    };
    const adapter = createOpenAIAdapter(transport);
    adapter.probeCapability = (probe, s) =>
      probeProviderCapability(transport, adapter.kind, probe, s, () => ({
        code: '01354892',
        dataUrl: 'data:image/png;base64,ZmFrZQ==',
      }));
    const r = await createGateway({
      profiles: [profile],
      decryptKey: () => apiKey,
      adapter,
    }).capabilityProbe(profile.id, 3000);
    if (scenario === 'model_change') {
      assert.equal(r.data?.status, 'degraded');
      assert.equal(n, 3);
      assert.equal(r.data.capabilities.imageInput, false);
    } else {
      assert.equal(
        r.errorCode,
        scenario === 'timeout' ? 'MODEL_TIMEOUT' : 'VALIDATION_ERROR',
        scenario,
      );
      assert.equal(r.data, null);
      assert.equal(
        n,
        scenario === 'bad_json' ? 1 : scenario === 'image' ? 3 : 2,
      );
    }
  }
});

test('status-less Chat errors retain their historical classification on both JSON and SSE', async () => {
  for (const [code, expected] of [
    ['invalid_json_schema', 'VALIDATION_ERROR'],
    ['invalid_prompt', 'VALIDATION_ERROR'],
    ['invalid_image_format', 'VALIDATION_ERROR'],
    ['invalid_base64_image', 'VALIDATION_ERROR'],
    ['image_too_large', 'VALIDATION_ERROR'],
    ['invalid_api_key', 'MODEL_NOT_CONFIGURED'],
    ['insufficient_quota', 'MODEL_BILLING_REQUIRED'],
  ]) {
    for (const stream of [false, true]) {
      const error = { code };
      const adapter = createOpenAIAdapter(
        async () =>
          stream
            ? sse(`data: ${JSON.stringify({ error })}\n\n`)
            : Response.json({ error }),
        { stream },
      );
      for (const [url, expectedCode] of [
        ['https://provider.test/v1', 'SERVICE_UNAVAILABLE'],
        [endpoint, expected],
      ]) {
        const result = await adapter.send(
          { ...adapter.build({ ...input, endpoint: url }), model, apiKey },
          signal,
        );
        assert.equal(
          result.errorCode,
          expectedCode,
          `${url} ${code} stream=${stream}`,
        );
      }
    }
  }
});

test('timeouts on a partial tool frame or JSON body suppress further attempts', async () => {
  for (const [type, prefix] of [
    [
      'text/event-stream',
      'data: {"type":"response.function_call_arguments.delta","delta":"partial"}',
    ],
    [
      'text/event-stream',
      'data: {"type":"response.function_call_arguments.delta","delta":"partial"}\n',
    ],
    [
      'application/json',
      '{"status":"in_progress","output":[{"type":"function_call"',
    ],
  ]) {
    let calls = 0;
    const result = await gateway(async () => {
      calls++;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Buffer.from(prefix));
          },
          pull() {
            throw Object.assign(new Error('interrupted'), {
              code: 'UND_ERR_BODY_TIMEOUT',
            });
          },
        }),
        { headers: { 'content-type': type } },
      );
    }).generateDecision(request);
    assert.equal(result.errorCode, 'MODEL_TIMEOUT');
    assert.equal(result.receivedContent, true);
    assert.equal(result.data, null);
    assert.equal(calls, 1);
  }
});

test('invalid tool arguments never become an envelope result under a permissive schema', async () => {
  const body = {
    taskId: request.taskId,
    contextVersion: 1,
    purpose: 'decide',
    profileId: profile.id,
    outputSchema: { type: 'object' },
    messages,
  };
  for (const args of ['{', 'null', '[]', '42', '"text"']) {
    for (const stream of [true, false]) {
      const response = complete({ ...call('observe', {}), arguments: args });
      const record = await gateway(
        async () =>
          stream ? sse(terminal(response)) : Response.json(response),
        { stream },
      ).complete(body, request);
      assert.equal(record.data, null);
      assert.equal(record.errorCode, 'VALIDATION_ERROR');
      assert.equal(record.receivedContent, true);
      assert.equal(record.providerCalls, 1);
      assert.equal(record.rawOutput, 'Invalid Responses output');
    }
  }
});

test('rejected terminal output retains reported usage without retaining provider content', async () => {
  const good = complete(message('{"done":true}'));
  for (const [response, code] of [
    [
      sse(
        terminal({
          ...good,
          instructions: 'x'.repeat(OPENAI_RESPONSE_CHAR_LIMIT),
        }),
      ),
      'MODEL_OUTPUT_TRUNCATED',
    ],
    [Response.json({ ...good, model: 'm'.repeat(201) }), 'VALIDATION_ERROR'],
    [sse(terminal({ ...good, model: 'invalid\\nmodel' })), 'VALIDATION_ERROR'],
  ]) {
    const record = await gateway(async () => response).generateDecision(
      request,
    );
    assert.equal(record.errorCode, code);
    assert.equal(record.reportedModelId, null);
    assert.equal(record.data, null);
    assert.equal(record.usageSource, 'reported');
    assert.equal(record.inputTokens, 21);
    assert.equal(record.outputTokens, 7);
    assert.doesNotMatch(record.rawOutput, /xxxx|invalid\\nmodel/);
  }
});

test('interrupted snapshot and uncommitted tool data prevent retries, preserving timeout classification', async () => {
  const progress = frame({
    type: 'response.in_progress',
    response: {
      id: 'progress_1',
      status: 'in_progress',
      output: [{ ...call('click', {}), status: 'in_progress', arguments: '{' }],
    },
  });
  const failed = terminal({
    ...complete(),
    id: 'progress_1',
    status: 'failed',
    error: { code: 'server_error' },
  });
  const snapshot = await gateway(async () =>
    sse(progress + failed),
  ).generateDecision(request);
  assert.equal(snapshot.providerCalls, 1);
  assert.equal(snapshot.receivedContent, true);
  assert.equal(snapshot.errorCode, 'SERVICE_UNAVAILABLE');
  for (const [url, prefix] of [
    [
      endpoint,
      frame({ type: 'response.function_call_arguments.delta', delta: '{' }),
    ],
    [
      'https://provider.test/v1',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}\n',
    ],
  ]) {
    for (const marker of [
      { name: 'AbortError' },
      { code: 'MODEL_TIMEOUT' },
      { code: 'UND_ERR_BODY_TIMEOUT' },
    ]) {
      const adapter = createOpenAIAdapter(
        async () =>
          sse(
            new ReadableStream({
              start(c) {
                c.enqueue(Buffer.from(prefix));
              },
              pull() {
                throw Object.assign(new Error('interruption'), marker);
              },
            }),
          ),
        { stream: true },
      );
      await assert.rejects(
        adapter.send(
          { ...adapter.build({ ...input, endpoint: url }), model, apiKey },
          signal,
        ),
        { code: 'MODEL_TIMEOUT', receivedContent: true },
      );
    }
  }
  const controller = new AbortController();
  const adapter = createOpenAIAdapter(
    async () =>
      sse(
        new ReadableStream({
          start(c) {
            c.enqueue(
              Buffer.from(
                'data: {"type":"response.function_call_arguments.delta","delta":"' +
                  'x'.repeat(17000),
              ),
            );
            setImmediate(() => controller.abort());
          },
        }),
      ),
    { stream: true },
  );
  await assert.rejects(
    adapter.send({ ...adapter.build(input), model, apiKey }, controller.signal),
    { code: 'MODEL_TIMEOUT', receivedContent: true },
  );
});

test('stream setting is included in the exact probe input budget', async () => {
  let wireTokens;
  let count = 0;
  const adapter = createOpenAIAdapter(
    async (_url, init) => {
      count++;
      wireTokens = Math.ceil(init.body.length / 4);
      return Response.json(complete(message('{}')));
    },
    { stream: true },
  );
  const probe = {
    endpoint,
    model,
    apiKey,
    capability: 'nativeTools',
    maxOutputTokens: 512,
  };
  const first = await adapter.probeCapability(probe, signal);
  assert.equal(first.estimatedInputTokens, wireTokens);
  const blocked = await adapter.probeCapability(
    { ...probe, maxInputTokens: wireTokens - 1 },
    signal,
  );
  assert.equal(blocked.errorCode, 'BUDGET_EXCEEDED');
  assert.equal(count, 1);
});

test('opt-in connectivity CLI routes one check and never prints Responses content', () => {
  const script = new URL('../scripts/probe-live.mjs', import.meta.url).href;
  for (const scenario of [
    'blocked',
    'bad_url',
    'reject',
    'wrong_answer',
    'ok',
    'chat',
  ]) {
    const chat = scenario === 'chat';
    const url = chat
      ? 'https://provider.test/v1'
      : scenario === 'bad_url'
        ? endpoint + '?bad=1'
        : endpoint;
    const wire =
      scenario === 'reject'
        ? { error: { message: 'UNSAFE_PROVIDER_TEXT' } }
        : chat
          ? { choices: [] }
          : complete(
              message(
                JSON.stringify({
                  ok: scenario === 'ok',
                  echo: 'UNSAFE_PROVIDER_TEXT',
                }),
              ),
            );
    const code = `globalThis.fetch = async (url,init) => {
      const body = JSON.parse(init.body);
      console.error(JSON.stringify({url, chat:!!body.messages, input:!!body.input, store:body.store}));
      return Response.json(${JSON.stringify(wire)}, {status:${scenario === 'reject' ? 400 : 200}});
    }; await import(${JSON.stringify(script)});`;
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', code],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          LOCALQA_MODEL_BASE_URL: url,
          LOCALQA_MODEL_ID: model,
          LOCALQA_MODEL_API_KEY: apiKey,
          LOCALQA_MODEL_PROBE: scenario === 'blocked' ? '' : 'allow',
        },
      },
    );
    const blocked = ['blocked', 'bad_url'].includes(scenario);
    const failed = ['reject', 'wrong_answer'].includes(scenario);
    assert.equal(child.status, failed ? 1 : 0, scenario);
    assert.doesNotMatch(
      child.stdout + child.stderr,
      /UNSAFE_PROVIDER_TEXT|fixture-only-key/,
    );
    const result = JSON.parse(child.stdout);
    assert.equal(
      result.status,
      blocked ? 'blocked' : failed ? 'provider_error' : 'called',
    );
    assert.equal(result.networkCallMade, !blocked);
    if (blocked) assert.equal(child.stderr, '');
    else
      assert.deepEqual(JSON.parse(child.stderr), {
        url: chat ? url + '/chat/completions' : endpoint,
        chat,
        input: !chat,
        ...(chat ? {} : { store: false }),
      });
  }
});

test('cancelling an incomplete Responses stream releases the reader', async () => {
  let cancelled = false;
  const controller = new AbortController();
  const adapter = createOpenAIAdapter(
    async () =>
      sse(
        new ReadableStream({
          start(c) {
            c.enqueue(Buffer.from(frame({ type: 'response.created' })));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
    { stream: true },
  );
  const pending = adapter.send(
    { ...adapter.build(input), model, apiKey },
    controller.signal,
  );
  setImmediate(() => controller.abort());
  await assert.rejects(pending, { code: 'MODEL_TIMEOUT' });
  assert.equal(cancelled, true);
});
