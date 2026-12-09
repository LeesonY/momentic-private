import assert from 'node:assert/strict';
import { ReadableStream } from 'node:stream/web';
import { test } from 'node:test';
import { createGateway, createOpenAIAdapter } from '../dist/index.js';
const profile = {
  id: 'b3111111-1111-4111-8111-111111111111',
  version: 1,
  name: 'Retry fixture',
  endpoint: 'https://provider.fixture.test/v1',
  configuredModelId: 'fixture',
  kind: 'openai_compatible',
  dataBoundary: 'external',
  capabilities: {
    structuredOutput: true,
    nativeTools: false,
    imageInput: false,
  },
  responseFormat: 'json_object',
  status: 'ready',
  encryptedApiKey: 'fixture',
  approvedFallbackIds: [],
};
const input = {
  taskId: 'b3111111-1111-4111-8111-111111111112',
  profileId: profile.id,
  role: 'executor',
  purpose: 'decide',
  contextVersion: 1,
  promptVersion: 'fixture',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Return done JSON' }] },
  ],
  outputSchema: {
    type: 'object',
    properties: { done: { type: 'boolean' } },
    required: ['done'],
    additionalProperties: false,
  },
  approvedImageIds: [],
  toolSchemas: [],
  timeoutMs: 1000,
};
// Retries need 10 s of the shared deadline left after the back-off.
const retryInput = { ...input, timeoutMs: 30_000 };
const response = (status) =>
  status === 200
    ? new Response(
        JSON.stringify({
          choices: [
            { message: { content: '{"done":true}' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        }),
        { status },
      )
    : new Response(
        JSON.stringify({ error: { code: 'sticky_key_busy', message: 'busy' } }),
        { status },
      );
function fixture(statuses, retry = { delaysMs: [0, 0] }) {
  let calls = 0;
  const fetchImpl = async () => {
    const status = statuses[Math.min(calls++, statuses.length - 1)];
    if (
      status === 'reset' ||
      status === 'refused' ||
      status === 'tls' ||
      status === 'timeout' ||
      status === 'connect-timeout' ||
      status === 'undici-reset' ||
      status === 'undici-after-bytes' ||
      status === 'tls-timeout' ||
      status === 'body-timeout' ||
      status === 'headers-timeout' ||
      status === 'abort-timeout'
    ) {
      const code =
        status === 'reset'
          ? 'ECONNRESET'
          : status === 'refused'
            ? 'ECONNREFUSED'
            : status === 'tls'
              ? 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING'
              : status === 'timeout'
                ? 'ETIMEDOUT'
                : status === 'connect-timeout'
                  ? 'UND_ERR_CONNECT_TIMEOUT'
                  : status === 'tls-timeout'
                    ? 'ERR_TLS_HANDSHAKE_TIMEOUT'
                    : status === 'body-timeout'
                      ? 'UND_ERR_BODY_TIMEOUT'
                      : status === 'headers-timeout'
                        ? 'UND_ERR_HEADERS_TIMEOUT'
                        : status === 'abort-timeout'
                          ? 'ECONNABORTED'
                          : 'UND_ERR_SOCKET';
      const cause = Object.assign(new Error('connection failure'), {
        code,
        ...(status === 'undici-reset' || status === 'undici-after-bytes'
          ? {
              socket: {
                bytesRead: status === 'undici-reset' ? 0 : 20,
              },
            }
          : {}),
      });
      throw Object.assign(new TypeError('fetch failed'), { cause });
    }
    return response(status);
  };
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'fixture-key',
    rateLimitRetry: retry,
    adapter: createOpenAIAdapter(fetchImpl),
  });
  return { gateway, calls: () => calls };
}
test('429 retry succeeds and counts every provider attempt', async () => {
  const f = fixture([429, 200]);
  const record = await f.gateway.generateDecision(retryInput);
  assert.equal(record.requestResult, 'ok');
  assert.equal(f.calls(), 2);
  assert.equal(record.providerCalls, 2);
  assert.equal(record.requests, 2);
  assert.equal(record.usageSource, 'mixed');
});
test('502, 503 and 504 retry within the shared delay budget and preserve usage per provider attempt', async () => {
  for (const status of [502, 503, 504]) {
    const f = fixture([status, 200]);
    const record = await f.gateway.generateDecision(retryInput);
    assert.equal(record.requestResult, 'ok', `${status}`);
    assert.equal(f.calls(), 2, `${status}`);
    assert.equal(record.providerCalls, 2, `${status}`);
    assert.equal(record.requests, 2, `${status}`);
    assert.equal(record.usageSource, 'mixed', `${status}`);
  }
});

test('allowlisted connection failures and pre-response timeouts retry; model timeouts do not', async () => {
  for (const failure of [
    'reset',
    'refused',
    'tls',
    'undici-reset',
    'connect-timeout',
    'tls-timeout',
    'timeout',
  ]) {
    const f = fixture([failure, 200]);
    const record = await f.gateway.generateDecision(retryInput);
    assert.equal(record.requestResult, 'ok', failure);
    assert.equal(f.calls(), 2, failure);
    assert.equal(record.providerCalls, 2, failure);
    assert.equal(record.requests, 2, failure);
    assert.equal(record.usageSource, 'mixed', failure);
    assert.equal(
      record.outputTokens,
      null,
      'failed attempt output usage is unknown',
    );
  }
  for (const timeoutKind of [
    'abort-timeout',
    'body-timeout',
    'headers-timeout',
  ]) {
    const timeout = fixture([timeoutKind, 200]);
    assert.equal(
      (await timeout.gateway.generateDecision(retryInput)).errorCode,
      'MODEL_TIMEOUT',
      timeoutKind,
    );
    assert.equal(timeout.calls(), 1, `${timeoutKind} is not retried`);
  }
  const partial = fixture(['undici-after-bytes', 200]);
  assert.equal(
    (await partial.gateway.generateDecision(retryInput)).errorCode,
    'SERVICE_UNAVAILABLE',
  );
  assert.equal(
    partial.calls(),
    1,
    'socket errors after response bytes are not retried',
  );
});

test('524 and non-429 4xx responses never retry', async () => {
  for (const status of [400, 401, 524]) {
    const f = fixture([status, 200]);
    const record = await f.gateway.generateDecision(retryInput);
    assert.equal(f.calls(), 1, `${status}`);
    assert.equal(
      record.errorCode,
      status === 401
        ? 'MODEL_NOT_CONFIGURED'
        : status === 400
          ? 'VALIDATION_ERROR'
          : 'SERVICE_UNAVAILABLE',
    );
  }
});

test('a 5xx after the upstream timeout window is terminal even when local deadline remains', async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  let calls = 0;
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'fixture-key',
    rateLimitRetry: { delaysMs: [0, 0] },
    adapter: createOpenAIAdapter(async () => {
      calls++;
      now += 100_000;
      return response(503);
    }),
  });
  try {
    const record = await gateway.generateDecision({
      ...input,
      timeoutMs: 120_000,
    });
    assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
    assert.equal(calls, 1);
  } finally {
    Date.now = originalNow;
  }
});

test('ETIMEDOUT while reading a response body remains MODEL_TIMEOUT and is not retried', async () => {
  let calls = 0;
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'fixture-key',
    rateLimitRetry: { delaysMs: [0, 0] },
    adapter: createOpenAIAdapter(async () => {
      calls++;
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(
              Object.assign(new Error('read timed out'), { code: 'ETIMEDOUT' }),
            );
          },
        }),
        { status: 200 },
      );
    }),
  });
  const record = await gateway.generateDecision(retryInput);
  assert.equal(record.errorCode, 'MODEL_TIMEOUT');
  assert.equal(calls, 1);
  assert.equal(record.providerCalls, 1);
});

test('a streaming response that has started is never replayed after a mid-stream failure', async () => {
  let calls = 0;
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'fixture-key',
    rateLimitRetry: { delaysMs: [0, 0] },
    adapter: createOpenAIAdapter(
      async () => {
        calls++;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"id":"stream","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
              ),
            );
            controller.error(
              Object.assign(new Error('connection reset'), {
                code: 'ECONNRESET',
              }),
            );
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      { stream: true },
    ),
  });
  const record = await gateway.generateDecision(retryInput);
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(calls, 1);
  assert.equal(record.providerCalls, 1);
});

test('error response bodies do not inflate provider output usage', async () => {
  const f = fixture([503]);
  const record = await f.gateway.generateDecision(retryInput);
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(record.requests, 3);
  assert.equal(record.outputTokens, null);
  assert.equal(record.usageSource, 'estimated');
});

test('insufficient remaining deadline prevents a transient retry without waiting or timing out', async () => {
  const f = fixture([503, 200], { delaysMs: [2000, 4000] });
  const record = await f.gateway.generateDecision({
    ...input,
    timeoutMs: 1500,
  });
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(f.calls(), 1);
});

test('persistent 429 stops after two retries', async () => {
  const f = fixture([429]);
  const record = await f.gateway.generateDecision(retryInput);
  assert.equal(record.errorCode, 'RATE_LIMITED');
  assert.equal(f.calls(), 3);
  assert.equal(record.requests, 3);
});
test('authentication rejection is not retried', async () => {
  const f = fixture([401, 200]);
  assert.equal(
    (await f.gateway.generateDecision(retryInput)).errorCode,
    'MODEL_NOT_CONFIGURED',
  );
  assert.equal(f.calls(), 1);
});
test('cancellation during backoff prevents another provider request', async () => {
  const controller = new AbortController();
  const f = fixture([429, 200], {
    delaysMs: [500, 500],
    signal: controller.signal,
  });
  const pending = f.gateway.generateDecision(retryInput);
  setTimeout(() => controller.abort(), 10);
  const record = await pending;
  assert.equal(record.errorCode, 'USER_CANCELLED');
  assert.equal(record.requestResult, 'unavailable');
  assert.equal(f.calls(), 1);
});

test('caller cancellation aborts an in-flight direct gateway send', async () => {
  const controller = new AbortController();
  let calls = 0;
  let notifyStarted;
  const started = new Promise((resolve) => {
    notifyStarted = resolve;
  });
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'fixture-key',
    rateLimitRetry: { delaysMs: [0, 0], signal: controller.signal },
    adapter: createOpenAIAdapter((_url, init) => {
      calls++;
      notifyStarted();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    }),
  });
  const pending = gateway.generateDecision(retryInput);
  await started;
  controller.abort();
  const record = await pending;
  assert.equal(record.errorCode, 'USER_CANCELLED');
  assert.equal(calls, 1);
});

test('format repair shares the original deadline rather than resetting it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let readyFirst,
    readySecond,
    calls = 0;
  const first = new Promise((resolve) => {
    readyFirst = resolve;
  });
  const second = new Promise((resolve) => {
    readySecond = resolve;
  });
  const gateway = createGateway({
    profiles: [profile],
    decryptKey: () => 'fixture-key',
    adapter: createOpenAIAdapter(
      (_url, init) =>
        new Promise((resolve, reject) => {
          const call = ++calls;
          init.signal.addEventListener(
            'abort',
            () =>
              reject(
                Object.assign(new Error('aborted'), { name: 'AbortError' }),
              ),
            { once: true },
          );
          setTimeout(
            () =>
              resolve(
                call === 1
                  ? new Response(
                      JSON.stringify({
                        choices: [
                          {
                            finish_reason: 'stop',
                            message: { content: 'invalid JSON' },
                          },
                        ],
                      }),
                      { status: 200 },
                    )
                  : response(200),
              ),
            700,
          );
          if (call === 1) readyFirst();
          else readySecond();
        }),
    ),
  });
  const pending = gateway.generateDecision(input);
  await first;
  t.mock.timers.tick(700);
  await second;
  t.mock.timers.tick(300);
  const record = await pending;
  assert.equal(record.errorCode, 'MODEL_TIMEOUT');
  assert.equal(record.repairCount, 1);
  assert.equal(calls, 2);
});

test('a retry needs 10 s of the shared deadline left after its back-off; otherwise the last failure is returned as is', async () => {
  for (const first of [503, 'reset']) {
    const f = fixture([first, 200], { delaysMs: [2000, 4000] });
    const started = Date.now();
    const record = await f.gateway.generateDecision({
      ...input,
      timeoutMs: 11_500,
    });
    // Returned as the outage it is (P10 counts it, the task can be deferred),
    // not converted into MODEL_TIMEOUT by a retry that cannot finish.
    assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE', String(first));
    assert.equal(record.requestResult, 'unavailable', String(first));
    assert.equal(f.calls(), 1, `${first}: no retry into a short deadline`);
    assert.ok(Date.now() - started < 1000, 'no back-off wait either');
  }
  // The first retry fits; the second back-off would leave under 10 s.
  const second = fixture([503, 503, 200], { delaysMs: [0, 4000] });
  const record = await second.gateway.generateDecision({
    ...input,
    timeoutMs: 12_000,
  });
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(second.calls(), 2);
  // With 10 s left after the back-off the same failure is retried.
  const enough = fixture([503, 200], { delaysMs: [0, 0] });
  const ok = await enough.gateway.generateDecision({
    ...input,
    timeoutMs: 10_500,
  });
  assert.equal(ok.requestResult, 'ok');
  assert.equal(enough.calls(), 2);
});
