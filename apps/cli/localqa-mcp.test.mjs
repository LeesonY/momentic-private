import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, isPrivateIpv4, runStdioServer } from './localqa-mcp.mjs';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ENV_ID = '22222222-2222-4222-8222-222222222222';
const AUTH_ID = '33333333-3333-4333-8333-333333333333';
const RUN_ID = '44444444-4444-4444-8444-444444444444';
const INPUT_ID = '55555555-5555-4555-8555-555555555555';
const FINDING_ID = '66666666-6666-4666-8666-666666666666';
const RETEST_RUN_ID = '77777777-7777-4777-8777-777777777777';
const RECURRENCE_ID = '88888888-8888-4888-8888-888888888888';
const SECRET_TOKEN = 'lqa_super_secret_token_never_leak_9876543210';

function baseEnv(overrides = {}) {
  return {
    LOCALQA_API_BASE_URL: 'https://localqa.example.test',
    LOCALQA_PROJECT_ID: PROJECT_ID,
    LOCALQA_API_TOKEN: SECRET_TOKEN,
    ...overrides,
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
  };
}

function sampleRun(overrides = {}) {
  return {
    id: RUN_ID,
    projectId: PROJECT_ID,
    creatorId: '99999999-9999-4999-8999-999999999999',
    targetUrl: 'https://app.example.test/orders',
    status: 'running',
    phase: 'execute',
    completion: 'partial',
    terminationReason: null,
    contextVersion: 3,
    version: 5,
    title: '订单提交流程验证',
    stats: {
      cases: 4,
      passed: 2,
      issues: 1,
      blocked: 0,
      findings: 1,
    },
    ...overrides,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test('initialize, notifications/initialized, ping, and tools/list follow MCP 2025-06-18', async () => {
  const server = createServer({
    env: baseEnv(),
    fetch: async () => {
      throw new Error('fetch should not be called during handshake');
    },
  });

  const initRes = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });
  assert.deepEqual(initRes, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'localqa-mcp', version: '1.0.0' },
    },
  });

  const notifRes = await server.handle({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notifRes, null);

  const pingRes = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'ping',
  });
  assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 2, result: {} });

  const listRes = await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/list',
  });
  const tools = listRes.result.tools;
  assert.equal(tools.length, 10);

  const expectedReadOnly = new Set([
    'get_session',
    'wait_session',
    'get_report',
    'list_findings',
    'get_finding',
  ]);
  const expectedMutating = new Set([
    'start_session',
    'retest_finding',
    'answer_question',
    'send_message',
    'cancel_session',
  ]);

  const seenNames = new Set();
  for (const tool of tools) {
    seenNames.add(tool.name);
    assert.ok(
      typeof tool.description === 'string' && tool.description.length > 5,
    );
    assert.match(tool.description, /[\u4e00-\u9fff]/);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    if (expectedReadOnly.has(tool.name)) {
      assert.deepEqual(tool.annotations, { readOnlyHint: true });
    } else if (expectedMutating.has(tool.name)) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      });
    } else {
      assert.fail(`Unexpected tool: ${tool.name}`);
    }
  }
  assert.equal(seenNames.size, 10);
});

test('start_session builds RunCreate request, Idempotency-Key header, allowBusinessOps guard, and clean web URL', async () => {
  const calls = [];
  const fetchMock = async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse(
      202,
      sampleRun({ status: 'queued', phase: 'preflight' }),
    );
  };

  // 1) allowBusinessOps=true without environmentId must fail before network request
  const serverNoEnv = createServer({
    env: baseEnv({
      LOCALQA_DEFAULT_TARGET_URL: 'https://app.example.test/checkout',
    }),
    fetch: fetchMock,
  });
  const errRes = await serverNoEnv.handle({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'start_session',
      arguments: {
        objective: '测试下单提交',
        allowBusinessOps: true,
      },
    },
  });
  assert.equal(errRes.result.isError, true);
  assert.match(errRes.result.content[0].text, /environmentId/);
  assert.equal(calls.length, 0);

  // 2) allowBusinessOps=true with environmentId + env defaults + /api/v1 base URL stripping
  const serverWithEnv = createServer({
    env: baseEnv({
      LOCALQA_API_BASE_URL: 'http://192.168.111.66:8390/api/v1/',
      LOCALQA_ALLOW_PRIVATE_HTTP: '1',
      LOCALQA_DEFAULT_TARGET_URL: 'https://app.example.test/checkout',
      LOCALQA_ENVIRONMENT_ID: ENV_ID,
      LOCALQA_AUTH_PROFILE_ID: AUTH_ID,
    }),
    fetch: fetchMock,
  });

  const okRes = await serverWithEnv.handle({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: {
      name: 'start_session',
      arguments: {
        objective: '验证订单创建与支付回调',
        maxCases: 6,
        allowBusinessOps: true,
      },
    },
  });
  assert.equal(okRes.result.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://192.168.111.66:8390/api/v1/runs');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET_TOKEN}`);
  assert.match(
    calls[0].init.headers['Idempotency-Key'],
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  );
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    projectId: PROJECT_ID,
    targetUrl: 'https://app.example.test/checkout',
    brief: '验证订单创建与支付回调',
    taskIntent: 'flow',
    environmentId: ENV_ID,
    authProfileId: AUTH_ID,
    budget: { maxCases: 6 },
    actionPolicy: 'approved_workflows',
  });
  const text = okRes.result.content[0].text;
  assert.ok(text.includes(RUN_ID));
  assert.ok(
    text.includes(`http://192.168.111.66:8390/#/workbench?runId=${RUN_ID}`),
  );
  assert.ok(!text.includes(SECRET_TOKEN));
});

test('start_session leaves the business-operation default to the API unless allowBusinessOps is set', async () => {
  const bodies = [];
  const server = createServer({
    env: baseEnv({
      LOCALQA_DEFAULT_TARGET_URL: 'https://app.example.test/checkout',
      LOCALQA_ENVIRONMENT_ID: ENV_ID,
    }),
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse(
        202,
        sampleRun({ status: 'queued', phase: 'preflight' }),
      );
    },
  });
  const call = (id, extra) =>
    server.handle({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'start_session',
        arguments: { objective: '浏览订单列表', ...extra },
      },
    });
  // allowBusinessOps omitted: no actionPolicy, so the API default applies
  assert.equal((await call(30, {})).result.isError, undefined);
  assert.equal('actionPolicy' in bodies[0], false);
  assert.equal(bodies[0].environmentId, ENV_ID);
  // allowBusinessOps=false forces a read-only run
  assert.equal(
    (await call(31, { allowBusinessOps: false })).result.isError,
    undefined,
  );
  assert.equal(bodies[1].actionPolicy, 'non_submitting');
});

test('API requests use abort deadlines, cap wait requests to their remaining budget, and reject redirects', async () => {
  const regularRequests = [];
  const regularDeadlines = [];
  const regularServer = createServer({
    env: baseEnv(),
    createTimeoutSignal: (timeoutMs) => {
      regularDeadlines.push(timeoutMs);
      return AbortSignal.timeout(timeoutMs);
    },
    fetch: async (url, init) => {
      regularRequests.push({ url: String(url), init });
      return jsonResponse(202, sampleRun({ status: 'cancelling' }));
    },
  });

  const cancel = await regularServer.handle({
    jsonrpc: '2.0',
    id: 'regular',
    method: 'tools/call',
    params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
  });
  assert.equal(cancel.id, 'regular');
  assert.deepEqual(regularDeadlines, [30_000]);
  assert.equal(regularRequests[0].init.signal instanceof AbortSignal, true);
  assert.equal(regularRequests[0].init.signal.aborted, false);
  assert.equal(regularRequests[0].init.redirect, 'error');

  const waitRequests = [];
  const waitDeadlines = [];
  const waitServer = createServer({
    env: baseEnv(),
    sleep: async () => {},
    createTimeoutSignal: (timeoutMs) => {
      waitDeadlines.push(timeoutMs);
      return AbortSignal.timeout(timeoutMs);
    },
    fetch: async (url, init) => {
      waitRequests.push({ url: String(url), init });
      if (new URL(url).pathname === `/api/v1/runs/${RUN_ID}`) {
        return jsonResponse(200, sampleRun());
      }
      return jsonResponse(200, { items: [] });
    },
  });
  const wait = await waitServer.handle({
    jsonrpc: '2.0',
    id: 'wait',
    method: 'tools/call',
    params: {
      name: 'wait_session',
      arguments: { runId: RUN_ID, timeoutSeconds: 1 },
    },
  });
  assert.equal(wait.id, 'wait');
  assert.ok(waitRequests.length >= 2);
  assert.equal(waitDeadlines.length, waitRequests.length);
  assert.ok(
    waitDeadlines.every((deadline) => deadline > 0 && deadline <= 1000),
  );
  assert.ok(
    waitRequests.every(({ init }) => init.signal instanceof AbortSignal),
  );
  assert.ok(waitRequests.every(({ init }) => init.redirect === 'error'));

  const longWaitDeadlines = [];
  const longWaitPaths = [];
  const longWaitServer = createServer({
    env: baseEnv(),
    createTimeoutSignal: (timeoutMs) => {
      longWaitDeadlines.push(timeoutMs);
      return AbortSignal.timeout(timeoutMs);
    },
    fetch: async (url) => {
      const path = new URL(url).pathname;
      longWaitPaths.push(path);
      return path === `/api/v1/runs/${RUN_ID}`
        ? jsonResponse(200, sampleRun({ status: 'completed' }))
        : jsonResponse(200, { items: [] });
    },
  });
  await longWaitServer.handle({
    jsonrpc: '2.0',
    id: 'long-wait',
    method: 'tools/call',
    params: {
      name: 'wait_session',
      arguments: { runId: RUN_ID, timeoutSeconds: 60 },
    },
  });
  assert.equal(longWaitDeadlines.length, 1);
  assert.deepEqual(longWaitPaths, [`/api/v1/runs/${RUN_ID}`]);
  assert.ok(longWaitDeadlines[0] > 30_000 && longWaitDeadlines[0] <= 60_000);
});

test('wait_session reports its normal timeout when a run or response-body request reaches the deadline', async () => {
  const rejectOnAbort = (signal) =>
    new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
    });

  for (const stalledStage of ['fetch', 'body']) {
    const server = createServer({
      env: baseEnv(),
      createTimeoutSignal: () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error('request deadline')), 0);
        return controller.signal;
      },
      fetch: async (_url, init) => {
        if (stalledStage === 'fetch') return rejectOnAbort(init.signal);
        return {
          ok: true,
          status: 200,
          text: () => rejectOnAbort(init.signal),
        };
      },
    });
    const result = await server.handle({
      jsonrpc: '2.0',
      id: `wait-timeout-${stalledStage}`,
      method: 'tools/call',
      params: {
        name: 'wait_session',
        arguments: { runId: RUN_ID, timeoutSeconds: 1 },
      },
    });

    assert.equal(result.result.isError, undefined, stalledStage);
    assert.match(
      result.result.content[0].text,
      /停止原因: 等待超时/,
      stalledStage,
    );
  }
});

test('stdio handles independent requests concurrently, lets cancel progress during wait, and preserves IDs', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding('utf8');
  stderr.resume();
  const waitStarted = deferred();
  const releaseWait = deferred();
  const firstCancelStarted = deferred();
  const releaseFirstCancel = deferred();
  const responseWaiters = new Map();
  const responses = [];
  let outputBuffer = '';
  let cancelRequests = 0;

  stdout.on('data', (chunk) => {
    outputBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = outputBuffer.indexOf('\n')) !== -1) {
      const line = outputBuffer.slice(0, newlineIndex);
      outputBuffer = outputBuffer.slice(newlineIndex + 1);
      const response = JSON.parse(line);
      responses.push(response);
      responseWaiters.get(response.id)?.resolve(response);
    }
  });

  const waitForResponse = (id) => {
    const waiter = deferred();
    responseWaiters.set(id, waiter);
    return waiter.promise;
  };
  const server = createServer({
    env: baseEnv(),
    sleep: async () => {},
    fetch: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (init.method === 'GET' && pathname === `/api/v1/runs/${RUN_ID}`) {
        waitStarted.resolve();
        await releaseWait.promise;
        return jsonResponse(
          200,
          sampleRun({ status: 'completed', terminationReason: 'normal' }),
        );
      }
      if (init.method === 'GET' && pathname.endsWith('/inputs')) {
        return jsonResponse(200, { items: [] });
      }
      if (init.method === 'POST' && pathname.endsWith('/cancel')) {
        cancelRequests += 1;
        if (cancelRequests === 1) {
          firstCancelStarted.resolve();
          await releaseFirstCancel.promise;
        }
        return jsonResponse(202, sampleRun({ status: 'cancelling' }));
      }
      throw new Error(`Unexpected request: ${init.method} ${pathname}`);
    },
  });

  const done = runStdioServer(server, { stdin, stdout, stderr });
  const waitResponse = waitForResponse('wait-id');
  stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 'wait-id',
      method: 'tools/call',
      params: { name: 'wait_session', arguments: { runId: RUN_ID } },
    })}\n`,
  );
  await waitStarted.promise;

  const firstCancelResponse = waitForResponse('cancel-id-1');
  stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 'cancel-id-1',
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    })}\n`,
  );
  await firstCancelStarted.promise;

  const secondCancelResponse = waitForResponse('cancel-id-2');
  stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 'cancel-id-2',
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    })}\n`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelRequests, 1, 'same-run cancel writes must be serialized');
  assert.equal(
    responses.some((response) => response.id === 'wait-id'),
    false,
  );

  releaseFirstCancel.resolve();
  const firstCancel = await firstCancelResponse;
  const secondCancel = await secondCancelResponse;
  assert.equal(firstCancel.id, 'cancel-id-1');
  assert.equal(secondCancel.id, 'cancel-id-2');
  assert.equal(cancelRequests, 2);
  assert.equal(
    responses.some((response) => response.id === 'wait-id'),
    false,
  );

  releaseWait.resolve();
  const waitResult = await waitResponse;
  assert.equal(waitResult.id, 'wait-id');
  stdin.end();
  await done;
  assert.deepEqual(responses.map((response) => response.id).sort(), [
    'cancel-id-1',
    'cancel-id-2',
    'wait-id',
  ]);
});

test('same-run write queue wait consumes the request deadline without dispatching an expired write', async () => {
  const signals = [];
  const secondWriteQueued = deferred();
  const firstWriteStarted = deferred();
  const releaseFirstWrite = deferred();
  let respondRequests = 0;
  const server = createServer({
    env: baseEnv(),
    createTimeoutSignal: (timeoutMs) => {
      const controller = new AbortController();
      signals.push({ controller, timeoutMs });
      if (signals.length === 4) secondWriteQueued.resolve();
      return controller.signal;
    },
    fetch: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (init.method === 'GET' && pathname.endsWith('/inputs')) {
        return jsonResponse(200, {
          items: [
            {
              id: INPUT_ID,
              kind: 'clarification',
              status: 'pending',
              version: 4,
            },
          ],
        });
      }
      if (init.method === 'POST' && pathname.endsWith('/respond')) {
        respondRequests += 1;
        if (respondRequests === 1) {
          firstWriteStarted.resolve();
          await releaseFirstWrite.promise;
        }
        return jsonResponse(200, {
          id: INPUT_ID,
          status: 'resolved',
          version: 5,
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${pathname}`);
    },
  });
  const callAnswer = (id) =>
    server.handle({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'answer_question',
        arguments: { runId: RUN_ID, inputId: INPUT_ID, answer: '继续' },
      },
    });

  const firstWrite = callAnswer('write-first');
  await firstWriteStarted.promise;
  const queuedWrite = callAnswer('write-queued');
  await secondWriteQueued.promise;
  assert.equal(signals[3].timeoutMs, 30_000);
  signals[3].controller.abort(new Error('request deadline elapsed in queue'));

  const queuedResponse = await queuedWrite;
  assert.equal(queuedResponse.id, 'write-queued');
  assert.equal(queuedResponse.result.isError, true);
  assert.match(queuedResponse.result.content[0].text, /超时/);
  assert.equal(respondRequests, 1, 'expired queued write must not reach fetch');
  assert.ok(!JSON.stringify(queuedResponse).includes(SECRET_TOKEN));

  releaseFirstWrite.resolve();
  const firstResponse = await firstWrite;
  assert.equal(firstResponse.id, 'write-first');
  assert.equal(firstResponse.result.isError, undefined);
  assert.ok(!JSON.stringify(firstResponse).includes(SECRET_TOKEN));
  assert.equal(respondRequests, 1);
});

test('cancel_session proceeds while a normal same-run write is blocked and preserves response IDs without leaking the token', async () => {
  const messageStarted = deferred();
  const releaseMessage = deferred();
  const cancelStarted = deferred();
  let messageSettled = false;
  const server = createServer({
    env: baseEnv(),
    fetch: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (init.method === 'GET' && pathname === `/api/v1/runs/${RUN_ID}`) {
        return jsonResponse(200, sampleRun({ contextVersion: 7 }));
      }
      if (init.method === 'POST' && pathname.endsWith('/messages')) {
        messageStarted.resolve();
        await releaseMessage.promise;
        return jsonResponse(202, sampleRun({ contextVersion: 8 }));
      }
      if (init.method === 'POST' && pathname.endsWith('/cancel')) {
        cancelStarted.resolve();
        return jsonResponse(
          202,
          sampleRun({ status: 'cancelling', terminationReason: 'user_cancel' }),
        );
      }
      throw new Error(`Unexpected request: ${init.method} ${pathname}`);
    },
  });

  const message = server
    .handle({
      jsonrpc: '2.0',
      id: 'message-id',
      method: 'tools/call',
      params: {
        name: 'send_message',
        arguments: { runId: RUN_ID, text: '继续测试' },
      },
    })
    .then((response) => {
      messageSettled = true;
      return response;
    });
  await messageStarted.promise;

  const cancel = server.handle({
    jsonrpc: '2.0',
    id: 'cancel-id',
    method: 'tools/call',
    params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
  });
  await cancelStarted.promise;
  const cancelResponse = await cancel;
  assert.equal(cancelResponse.id, 'cancel-id');
  assert.equal(cancelResponse.result.isError, undefined);
  assert.match(cancelResponse.result.content[0].text, /cancelling/);
  assert.equal(
    messageSettled,
    false,
    'cancel must complete before blocked write',
  );
  assert.ok(!JSON.stringify(cancelResponse).includes(SECRET_TOKEN));

  releaseMessage.resolve();
  const messageResponse = await message;
  assert.equal(messageResponse.id, 'message-id');
  assert.equal(messageResponse.result.isError, undefined);
  assert.ok(!JSON.stringify(messageResponse).includes(SECRET_TOKEN));
});

test('get_session and wait_session stop on terminal status, pending input, or timeout without real sleeps', async () => {
  // 1) get_session + wait_session stopping on pending input
  let pollCount = 0;
  const sleptIntervals = [];
  const serverPending = createServer({
    env: baseEnv(),
    sleep: async (ms) => {
      sleptIntervals.push(ms);
    },
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === `/api/v1/runs/${RUN_ID}`) {
        pollCount += 1;
        return jsonResponse(
          200,
          sampleRun({
            status: pollCount >= 2 ? 'awaiting_input' : 'running',
          }),
        );
      }
      if (pathname === `/api/v1/runs/${RUN_ID}/inputs`) {
        return jsonResponse(200, {
          items:
            pollCount >= 2
              ? [
                  {
                    id: INPUT_ID,
                    runId: RUN_ID,
                    kind: 'clarification',
                    status: 'pending',
                    prompt: '请选择要测试的租户类型',
                    options: ['标准版', '旗舰版'],
                    expiresAt: '2026-12-05T00:00:00Z',
                    version: 1,
                  },
                ]
              : [
                  {
                    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    runId: RUN_ID,
                    kind: 'clarification',
                    status: 'resolved',
                    prompt: '旧提问',
                    expiresAt: '2026-12-05T00:00:00Z',
                    version: 2,
                  },
                ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const waitInputRes = await serverPending.handle({
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'wait_session', arguments: { runId: RUN_ID } },
  });
  assert.equal(sleptIntervals.length, 1);
  assert.equal(sleptIntervals[0], 15_000);
  const waitInputText = waitInputRes.result.content[0].text;
  assert.match(waitInputText, /出现待回答的提问/);
  assert.ok(waitInputText.includes(INPUT_ID));
  assert.ok(waitInputText.includes('标准版 / 旗舰版'));
  assert.ok(!waitInputText.includes('旧提问'));

  const getRes = await serverPending.handle({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'get_session', arguments: { runId: RUN_ID } },
  });
  assert.match(getRes.result.content[0].text, /订单提交流程验证/);
  assert.ok(getRes.result.content[0].text.includes(INPUT_ID));

  // 2) wait_session stopping on terminal status
  let termPolls = 0;
  const serverTerminal = createServer({
    env: baseEnv(),
    sleep: async () => {},
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === `/api/v1/runs/${RUN_ID}`) {
        termPolls += 1;
        return jsonResponse(
          200,
          sampleRun({
            status: termPolls >= 2 ? 'completed' : 'running',
            terminationReason: termPolls >= 2 ? 'normal' : null,
          }),
        );
      }
      return jsonResponse(200, { items: [] });
    },
  });
  const waitDoneRes = await serverTerminal.handle({
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'wait_session', arguments: { runId: RUN_ID } },
  });
  assert.match(waitDoneRes.result.content[0].text, /会话已结束 \(completed\)/);

  // 3) wait_session timeout with virtual sleep tracking + >900 validation
  const timeoutSleeps = [];
  const serverTimeout = createServer({
    env: baseEnv(),
    sleep: async (ms) => {
      timeoutSleeps.push(ms);
    },
    fetch: async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname === `/api/v1/runs/${RUN_ID}`) {
        return jsonResponse(200, sampleRun({ status: 'running' }));
      }
      return jsonResponse(200, { items: [] });
    },
  });
  const waitTimeoutRes = await serverTimeout.handle({
    jsonrpc: '2.0',
    id: 23,
    method: 'tools/call',
    params: {
      name: 'wait_session',
      arguments: { runId: RUN_ID, timeoutSeconds: 30 },
    },
  });
  assert.deepEqual(timeoutSleeps, [15_000, 15_000]);
  assert.match(waitTimeoutRes.result.content[0].text, /等待超时/);

  const badTimeout = await serverTimeout.handle({
    jsonrpc: '2.0',
    id: 24,
    method: 'tools/call',
    params: {
      name: 'wait_session',
      arguments: { runId: RUN_ID, timeoutSeconds: 901 },
    },
  });
  assert.equal(badTimeout.result.isError, true);
});

test('get_report formats cases, findings, Zentao ID, origin, coverageGaps, assumptions, retests and caps <= 8000 chars', async () => {
  const baseReport = {
    schemaVersion: 1,
    example: false,
    generatedAt: '2026-12-04T08:00:00Z',
    run: sampleRun({ status: 'completed', terminationReason: 'normal' }),
    summary: {
      planned: 2,
      passed: 1,
      issueFound: 1,
      blocked: 0,
      inconclusive: 0,
      notRun: 0,
      attempted: 2,
      evaluated: 2,
      passRate: 0.5,
      attemptRate: 1,
    },
    cases: [
      {
        definition: { id: 'c1', title: '正常优惠券核销' },
        outcome: 'passed',
        verdict: { summary: '优惠金额计算正确' },
      },
      {
        definition: { id: 'c2', title: '过期优惠券提交拦截' },
        outcome: 'issue_found',
        verdict: { summary: '接口返回 500 未给出前端提示' },
      },
    ],
    findings: [
      {
        id: FINDING_ID,
        runId: RUN_ID,
        caseIds: [],
        kind: 'functional',
        status: 'confirmed',
        title: '过期优惠券结算触发 500 错误',
        severity: 'high',
        expected: '提示优惠券已过期并阻止提交',
        actual: '页面白屏且接口返回 HTTP 500',
        expectedSource: 'user_spec',
        reproSteps: ['打开结算页', '选择过期券提交'],
        evidenceRefs: [],
        reproductionRef: null,
        triageDisposition: 'accepted',
        version: 2,
        recurrenceOf: '12121212-1212-4212-8212-121212121212',
        knownFindingId: null,
        externalIssue: {
          system: 'zentao',
          id: '4096',
          url: 'https://zentao.example.test/bug-view-4096.html',
          status: 'active',
          resolution: null,
          submittedAt: '2026-12-04T07:00:00Z',
          syncedAt: null,
        },
      },
    ],
    reproductions: [],
    artifacts: [],
    modelUsage: [],
    coverageGaps: ['未覆盖跨境币种结算场景'],
    cleanupStatus: 'not_required',
    warnings: ['模型服务连续失败（MODEL_NOT_CONFIGURED），1 条用例未执行'],
    session: {
      objective: '验证优惠券结算流程',
      round: 2,
      status: 'complete',
      plan: '测试有效券与过期券',
      caseIds: [],
      exploredUrls: [],
      coverageGaps: ['未覆盖移动端视口'],
      summary: '核心正向通过，过期券存在回归问题',
      history: [],
      assumptions: ['测试账号默认拥有两张测试券'],
      retests: [
        {
          findingId: FINDING_ID,
          title: '过期优惠券结算触发 500 错误',
          caseId: null,
          outcome: 'recurred',
          recurrenceFindingId: RECURRENCE_ID,
        },
      ],
    },
  };

  let currentReport = baseReport;
  const server = createServer({
    env: baseEnv(),
    fetch: async (url) => {
      assert.equal(new URL(url).pathname, `/api/v1/runs/${RUN_ID}/report`);
      return jsonResponse(200, currentReport);
    },
  });

  const res = await server.handle({
    jsonrpc: '2.0',
    id: 30,
    method: 'tools/call',
    params: { name: 'get_report', arguments: { runId: RUN_ID } },
  });
  const text = res.result.content[0].text;
  assert.ok(text.length <= 8000);
  assert.ok(text.includes('正常优惠券核销'));
  assert.ok(text.includes('[issue_found] 过期优惠券提交拦截'));
  assert.ok(text.includes('[high] 过期优惠券结算触发 500 错误'));
  assert.ok(text.includes('提示优惠券已过期并阻止提交'));
  assert.ok(text.includes('页面白屏且接口返回 HTTP 500'));
  assert.ok(
    text.includes('复发问题（原问题 12121212-1212-4212-8212-121212121212）'),
  );
  assert.ok(text.includes('#4096'));
  assert.ok(text.includes('未覆盖跨境币种结算场景'));
  assert.ok(text.includes('测试账号默认拥有两张测试券'));
  assert.ok(text.includes('仍能复现'));
  assert.ok(text.includes(RECURRENCE_ID));
  assert.ok(text.includes('## 警告 (1)'));
  assert.ok(text.includes('模型服务连续失败（MODEL_NOT_CONFIGURED）'));

  currentReport = { ...baseReport, warnings: ['W'.repeat(1000)] };
  const shortRes = await server.handle({
    jsonrpc: '2.0',
    id: 32,
    method: 'tools/call',
    params: {
      name: 'get_report',
      arguments: { runId: RUN_ID, maxChars: 500 },
    },
  });
  const shortText = shortRes.result.content[0].text;
  assert.ok(shortText.length <= 500);
  assert.ok(
    shortText.includes('## 问题列表'),
    'short reports keep the findings section heading before optional warnings',
  );

  const warningRes = await server.handle({
    jsonrpc: '2.0',
    id: 33,
    method: 'tools/call',
    params: { name: 'get_report', arguments: { runId: RUN_ID } },
  });
  const warningText = warningRes.result.content[0].text;
  assert.equal(warningText.match(/W+/)?.[0]?.length, 157);

  // Huge report must still be strictly <= 8000 chars
  currentReport = {
    ...baseReport,
    findings: Array.from({ length: 40 }, (_, i) => ({
      ...baseReport.findings[0],
      id: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`,
      title: `超长问题标题-${i}-${'异'.repeat(180)}`,
      expected: '期'.repeat(800),
      actual: '实'.repeat(800),
    })),
    cases: Array.from({ length: 60 }, (_, i) => ({
      definition: { id: `case-${i}`, title: `用例-${i}-${'测'.repeat(120)}` },
      outcome: 'passed',
      verdict: { summary: '通'.repeat(500) },
    })),
    coverageGaps: Array.from(
      { length: 30 },
      (_, i) => `缺口-${i}-${'缺'.repeat(150)}`,
    ),
  };

  const hugeRes = await server.handle({
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: { name: 'get_report', arguments: { runId: RUN_ID } },
  });
  const hugeText = hugeRes.result.content[0].text;
  assert.ok(
    hugeText.length <= 8000,
    `Expected <= 8000 chars, got ${hugeText.length}`,
  );
  assert.ok(hugeText.includes('覆盖缺口'));
  assert.ok(hugeText.includes('测试假设'));
  assert.ok(hugeText.includes('## 警告 (1)'));
});

test('list_findings, get_finding, retest_finding, answer_question, send_message, and cancel_session work per contracts', async () => {
  const requests = [];
  const server = createServer({
    env: baseEnv({ LOCALQA_WEB_URL: 'https://web.localqa.test/' }),
    fetch: async (url, init) => {
      const parsed = new URL(url);
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({
        method: init.method,
        pathWithQuery: `${parsed.pathname}${parsed.search}`,
        body,
      });

      if (
        init.method === 'GET' &&
        parsed.pathname === `/api/v1/projects/${PROJECT_ID}/findings`
      ) {
        return jsonResponse(200, {
          items: [
            {
              finding: {
                id: FINDING_ID,
                title: '导出报表按钮无响应',
                severity: 'medium',
                externalIssue: { id: '812' },
              },
              reviewState: 'needs_review',
              occurrences: 3,
              firstSeenAt: '2026-12-01T00:00:00Z',
              lastSeenAt: '2026-12-04T00:00:00Z',
              lastSeenRunId: RUN_ID,
              lastSeenRunTitle: '报表回归',
            },
          ],
          nextCursor: null,
          counts: { needs_review: 1, open: 2, fixed: 4, dismissed: 0 },
        });
      }

      if (
        init.method === 'GET' &&
        parsed.pathname === `/api/v1/findings/${FINDING_ID}`
      ) {
        return jsonResponse(200, {
          id: FINDING_ID,
          runId: RUN_ID,
          caseIds: [],
          kind: 'functional',
          status: 'confirmed',
          title: '导出报表按钮无响应',
          severity: 'medium',
          expected: '点击后下载 CSV 文件',
          actual: '点击无任何网络请求发出',
          expectedSource: 'generic_smoke',
          reproSteps: ['进入报表页', '点击导出按钮'],
          evidenceRefs: [],
          reproductionRef: null,
          triageDisposition: 'open',
          version: 1,
          knownFindingId: 'abababab-abab-4bab-8bab-abababababab',
          recurrenceOf: null,
          externalIssue: {
            system: 'zentao',
            id: '812',
            url: 'https://zentao.example.test/bug-view-812.html',
            status: 'active',
            resolution: null,
            submittedAt: '2026-12-03T00:00:00Z',
            syncedAt: null,
          },
        });
      }

      if (
        init.method === 'GET' &&
        parsed.pathname === `/api/v1/findings/${FINDING_ID}/retests`
      ) {
        return jsonResponse(200, {
          items: [
            {
              runId: RETEST_RUN_ID,
              runTitle: '单条复测：导出报表',
              runStatus: 'completed',
              createdAt: '2026-12-04T06:00:00Z',
              outcome: 'fixed',
              caseId: null,
              recurrenceFindingId: null,
            },
          ],
        });
      }

      if (
        init.method === 'POST' &&
        parsed.pathname === `/api/v1/findings/${FINDING_ID}/retest`
      ) {
        return jsonResponse(
          202,
          sampleRun({ id: RETEST_RUN_ID, status: 'queued' }),
        );
      }

      if (
        init.method === 'GET' &&
        parsed.pathname === `/api/v1/runs/${RUN_ID}/inputs`
      ) {
        return jsonResponse(200, {
          items: [
            {
              id: INPUT_ID,
              runId: RUN_ID,
              kind: 'clarification',
              status: 'pending',
              prompt: '请问需要测试哪个导出格式？',
              options: ['CSV', 'XLSX'],
              expiresAt: '2026-12-05T00:00:00Z',
              version: 4,
            },
          ],
        });
      }

      if (
        init.method === 'POST' &&
        parsed.pathname === `/api/v1/runs/${RUN_ID}/inputs/${INPUT_ID}/respond`
      ) {
        return jsonResponse(200, {
          id: INPUT_ID,
          runId: RUN_ID,
          kind: 'clarification',
          status: 'resolved',
          prompt: '请问需要测试哪个导出格式？',
          expiresAt: '2026-12-05T00:00:00Z',
          version: 5,
        });
      }

      if (
        init.method === 'GET' &&
        parsed.pathname === `/api/v1/runs/${RUN_ID}`
      ) {
        return jsonResponse(200, sampleRun({ contextVersion: 7 }));
      }

      if (
        init.method === 'POST' &&
        parsed.pathname === `/api/v1/runs/${RUN_ID}/messages`
      ) {
        return jsonResponse(202, sampleRun({ contextVersion: 7, version: 6 }));
      }

      if (
        init.method === 'POST' &&
        parsed.pathname === `/api/v1/runs/${RUN_ID}/cancel`
      ) {
        return jsonResponse(
          202,
          sampleRun({ status: 'cancelling', terminationReason: 'user_cancel' }),
        );
      }

      throw new Error(
        `Unhandled mock route: ${init.method} ${parsed.pathname}`,
      );
    },
  });

  // list_findings
  const listRes = await server.handle({
    jsonrpc: '2.0',
    id: 40,
    method: 'tools/call',
    params: {
      name: 'list_findings',
      arguments: { state: 'needs_review', limit: 20 },
    },
  });
  assert.ok(listRes.result.content[0].text.includes('导出报表按钮无响应'));
  assert.ok(listRes.result.content[0].text.includes('禅道 #812'));

  // get_finding
  const getFindingRes = await server.handle({
    jsonrpc: '2.0',
    id: 41,
    method: 'tools/call',
    params: { name: 'get_finding', arguments: { findingId: FINDING_ID } },
  });
  assert.ok(
    getFindingRes.result.content[0].text.includes('已修复（没再复现）'),
  );
  assert.ok(getFindingRes.result.content[0].text.includes('已知问题'));

  // retest_finding
  const retestRes = await server.handle({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'retest_finding', arguments: { findingId: FINDING_ID } },
  });
  assert.ok(
    retestRes.result.content[0].text.includes(
      `https://web.localqa.test/#/workbench?runId=${RETEST_RUN_ID}`,
    ),
  );
  assert.equal(requests.at(-1).body, undefined, 'no model named, no body');
  const otherModel = '77777777-7777-4777-8777-777777777777';
  await server.handle({
    jsonrpc: '2.0',
    id: 44,
    method: 'tools/call',
    params: {
      name: 'retest_finding',
      arguments: { findingId: FINDING_ID, modelProfileId: otherModel },
    },
  });
  assert.deepEqual(requests.at(-1).body, { modelProfileId: otherModel });

  // answer_question
  const answerRes = await server.handle({
    jsonrpc: '2.0',
    id: 43,
    method: 'tools/call',
    params: {
      name: 'answer_question',
      arguments: { runId: RUN_ID, inputId: INPUT_ID, answer: 'CSV' },
    },
  });
  assert.ok(answerRes.result.content[0].text.includes('resolved'));

  // send_message
  const msgRes = await server.handle({
    jsonrpc: '2.0',
    id: 44,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { runId: RUN_ID, text: '重点检查分页超过 100 条时的导出' },
    },
  });
  assert.ok(msgRes.result.content[0].text.includes('已发送会话消息'));

  // cancel_session
  const cancelRes = await server.handle({
    jsonrpc: '2.0',
    id: 45,
    method: 'tools/call',
    params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
  });
  assert.ok(cancelRes.result.content[0].text.includes('cancelling'));

  assert.deepEqual(requests, [
    {
      method: 'GET',
      pathWithQuery: `/api/v1/projects/${PROJECT_ID}/findings?state=needs_review&limit=20`,
      body: undefined,
    },
    {
      method: 'GET',
      pathWithQuery: `/api/v1/findings/${FINDING_ID}`,
      body: undefined,
    },
    {
      method: 'GET',
      pathWithQuery: `/api/v1/findings/${FINDING_ID}/retests`,
      body: undefined,
    },
    {
      method: 'POST',
      pathWithQuery: `/api/v1/findings/${FINDING_ID}/retest`,
      body: undefined,
    },
    {
      method: 'POST',
      pathWithQuery: `/api/v1/findings/${FINDING_ID}/retest`,
      body: { modelProfileId: '77777777-7777-4777-8777-777777777777' },
    },
    {
      method: 'GET',
      pathWithQuery: `/api/v1/runs/${RUN_ID}/inputs`,
      body: undefined,
    },
    {
      method: 'POST',
      pathWithQuery: `/api/v1/runs/${RUN_ID}/inputs/${INPUT_ID}/respond`,
      body: {
        expectedVersion: 4,
        decision: 'provide',
        text: 'CSV',
      },
    },
    {
      method: 'GET',
      pathWithQuery: `/api/v1/runs/${RUN_ID}`,
      body: undefined,
    },
    {
      method: 'POST',
      pathWithQuery: `/api/v1/runs/${RUN_ID}/messages`,
      body: {
        text: '重点检查分页超过 100 条时的导出',
        expectedContextVersion: 7,
      },
    },
    {
      method: 'POST',
      pathWithQuery: `/api/v1/runs/${RUN_ID}/cancel`,
      body: undefined,
    },
  ]);
});

test('answer_question handles one_time_code, auth_profile, and reject per InputResponse contract', async () => {
  const bodies = [];
  let currentKind = 'one_time_code';
  const server = createServer({
    env: baseEnv(),
    fetch: async (url, init) => {
      const parsed = new URL(url);
      if (init.method === 'GET') {
        return jsonResponse(200, {
          items: [
            {
              id: INPUT_ID,
              runId: RUN_ID,
              kind: currentKind,
              status: 'pending',
              prompt: '验证输入',
              expiresAt: '2026-12-05T00:00:00Z',
              version: 2,
            },
          ],
        });
      }
      bodies.push(JSON.parse(init.body));
      assert.equal(
        parsed.pathname,
        `/api/v1/runs/${RUN_ID}/inputs/${INPUT_ID}/respond`,
      );
      return jsonResponse(200, {
        id: INPUT_ID,
        runId: RUN_ID,
        kind: currentKind,
        status: bodies.at(-1).decision === 'reject' ? 'rejected' : 'resolved',
        prompt: '验证输入',
        expiresAt: '2026-12-05T00:00:00Z',
        version: 3,
      });
    },
  });

  const otpCode = '839201';
  const otpRes = await server.handle({
    jsonrpc: '2.0',
    id: 46,
    method: 'tools/call',
    params: {
      name: 'answer_question',
      arguments: { runId: RUN_ID, inputId: INPUT_ID, answer: otpCode },
    },
  });
  assert.equal(otpRes.result.isError, undefined);
  assert.ok(!otpRes.result.content[0].text.includes(otpCode));

  currentKind = 'auth_profile';
  const authRes = await server.handle({
    jsonrpc: '2.0',
    id: 47,
    method: 'tools/call',
    params: {
      name: 'answer_question',
      arguments: { runId: RUN_ID, inputId: INPUT_ID, answer: AUTH_ID },
    },
  });
  assert.equal(authRes.result.isError, undefined);

  const rejectRes = await server.handle({
    jsonrpc: '2.0',
    id: 48,
    method: 'tools/call',
    params: {
      name: 'answer_question',
      arguments: {
        runId: RUN_ID,
        inputId: INPUT_ID,
        answer: '',
        decision: 'reject',
      },
    },
  });
  assert.equal(rejectRes.result.isError, undefined);

  assert.deepEqual(bodies, [
    { expectedVersion: 2, decision: 'provide', oneTimeCode: '839201' },
    { expectedVersion: 2, decision: 'provide', authProfileId: AUTH_ID },
    { expectedVersion: 2, decision: 'reject' },
  ]);
});

test('HTTP errors preserve backend code and message as isError=true and never expose API token', async () => {
  const server = createServer({
    env: baseEnv(),
    fetch: async () =>
      jsonResponse(403, {
        code: 'FORBIDDEN',
        message: `当前密钥缺少 runs:cancel 权限 (debug=${SECRET_TOKEN})`,
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
  });

  const res = await server.handle({
    jsonrpc: '2.0',
    id: 50,
    method: 'tools/call',
    params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
  });
  assert.equal(res.result.isError, true);
  const errText = res.result.content[0].text;
  assert.ok(errText.includes('FORBIDDEN'));
  assert.ok(errText.includes('当前密钥缺少 runs:cancel 权限'));
  assert.ok(!errText.includes(SECRET_TOKEN));
  assert.ok(errText.includes('[REDACTED]'));
});

test('HTTP errors use Chinese status hints only when backend messages are empty or duplicate the code', async () => {
  const getErrorText = async (status, payload) => {
    const server = createServer({
      env: baseEnv(),
      fetch: async () => jsonResponse(status, payload),
    });
    const response = await server.handle({
      jsonrpc: '2.0',
      id: `http-${status}`,
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    });
    assert.equal(response.result.isError, true);
    return response.result.content[0].text;
  };

  const mappedStatuses = [
    [401, 'UNAUTHENTICATED', '未认证/密钥无效或已吊销'],
    [403, 'FORBIDDEN', '无权限'],
    [404, 'NOT_FOUND', '不存在或无权查看'],
    [409, 'VERSION_CONFLICT', '版本冲突'],
    [422, 'VALIDATION_ERROR', '参数不对'],
    [429, 'TOO_MANY_REQUESTS', '太频繁'],
    [500, 'INTERNAL_ERROR', '服务暂不可用'],
    [599, 'INTERNAL_ERROR', '服务暂不可用'],
  ];
  for (const [status, code, explanation] of mappedStatuses) {
    const text = await getErrorText(status, { code, message: code });
    assert.equal(text, `HTTP ${status} [${code}] ${explanation}`);
  }

  assert.equal(
    await getErrorText(404, { code: 'NOT_FOUND', message: '' }),
    'HTTP 404 [NOT_FOUND] 不存在或无权查看',
  );
  assert.equal(
    await getErrorText(404, { code: 'NOT_FOUND' }),
    'HTTP 404 [NOT_FOUND] 不存在或无权查看',
  );
  assert.equal(await getErrorText(404, {}), 'HTTP 404 不存在或无权查看');
  assert.equal(await getErrorText(500), 'HTTP 500: 服务暂不可用');
  assert.equal(
    await getErrorText(403, {
      code: 'FORBIDDEN',
      message: '项目策略禁止此操作',
    }),
    'HTTP 403 [FORBIDDEN] 项目策略禁止此操作',
  );
});

test('LOCALQA_ALLOW_PRIVATE_HTTP=1 allows RFC1918 HTTP only when enabled and rejects public HTTP', async () => {
  assert.equal(isPrivateIpv4('10.0.0.1'), true);
  assert.equal(isPrivateIpv4('172.16.0.1'), true);
  assert.equal(isPrivateIpv4('172.31.255.254'), true);
  assert.equal(isPrivateIpv4('172.15.0.1'), false);
  assert.equal(isPrivateIpv4('172.32.0.1'), false);
  assert.equal(isPrivateIpv4('192.168.111.66'), true);
  assert.equal(isPrivateIpv4('192.169.1.1'), false);
  assert.equal(isPrivateIpv4('8.8.8.8'), false);

  const mockOkFetch = async () => jsonResponse(202, sampleRun());

  // 1) Private HTTP rejected when LOCALQA_ALLOW_PRIVATE_HTTP is unset
  const deniedPrivate = createServer({
    env: baseEnv({
      LOCALQA_API_BASE_URL: 'http://192.168.111.66:8390',
    }),
    fetch: mockOkFetch,
  });
  const resDenied = await deniedPrivate.handle({
    jsonrpc: '2.0',
    id: 60,
    method: 'tools/call',
    params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
  });
  assert.equal(resDenied.result.isError, true);
  assert.match(
    resDenied.result.content[0].text,
    /LOCALQA_ALLOW_PRIVATE_HTTP=1/,
  );

  // 2) Private HTTP allowed on 10/8, 172.16/12, 192.168/16 when LOCALQA_ALLOW_PRIVATE_HTTP=1
  for (const host of [
    'http://10.20.30.40:8390',
    'http://172.20.1.9:8390',
    'http://192.168.111.66:8390',
    'http://localhost:8390',
    'http://127.0.0.1:8390',
    'http://[::1]:8390',
  ]) {
    const allowed = createServer({
      env: baseEnv({
        LOCALQA_API_BASE_URL: host,
        ...(host.includes('localhost') ||
        host.includes('127.0.0.1') ||
        host.includes('[::1]')
          ? {}
          : { LOCALQA_ALLOW_PRIVATE_HTTP: '1' }),
      }),
      fetch: mockOkFetch,
    });
    const ok = await allowed.handle({
      jsonrpc: '2.0',
      id: 61,
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    });
    assert.equal(
      ok.result.isError,
      undefined,
      `Expected ${host} to be allowed`,
    );
  }

  // 3) Public HTTP still rejected even when LOCALQA_ALLOW_PRIVATE_HTTP=1
  for (const badHost of [
    'http://8.8.8.8:8390',
    'http://172.32.0.1:8390',
    'http://example.com:8390',
  ]) {
    const rejected = createServer({
      env: baseEnv({
        LOCALQA_API_BASE_URL: badHost,
        LOCALQA_ALLOW_PRIVATE_HTTP: '1',
      }),
      fetch: mockOkFetch,
    });
    const badRes = await rejected.handle({
      jsonrpc: '2.0',
      id: 62,
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    });
    assert.equal(
      badRes.result.isError,
      true,
      `Expected ${badHost} to be rejected`,
    );
  }
});

test('LOCALQA_API_TOKEN_FILE enforces absolute path, non-symlink, and 0600 permissions and never leaks token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'localqa-mcp-token-'));
  try {
    const goodFile = join(dir, 'token-good');
    await writeFile(goodFile, `${SECRET_TOKEN}\n`, { mode: 0o600 });
    await chmod(goodFile, 0o600);

    const serverGood = createServer({
      env: {
        LOCALQA_API_BASE_URL: 'https://localqa.example.test',
        LOCALQA_PROJECT_ID: PROJECT_ID,
        LOCALQA_API_TOKEN_FILE: goodFile,
      },
      fetch: async (_url, init) => {
        assert.equal(init.headers.Authorization, `Bearer ${SECRET_TOKEN}`);
        return jsonResponse(202, sampleRun({ status: 'cancelling' }));
      },
    });
    const okRes = await serverGood.handle({
      jsonrpc: '2.0',
      id: 70,
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    });
    assert.equal(okRes.result.isError, undefined);
    assert.ok(!JSON.stringify(okRes).includes(SECRET_TOKEN));

    // Loose permissions (0644) must fail
    if (process.platform !== 'win32') {
      const looseFile = join(dir, 'token-loose');
      await writeFile(looseFile, `${SECRET_TOKEN}\n`, { mode: 0o644 });
      await chmod(looseFile, 0o644);
      const serverLoose = createServer({
        env: {
          LOCALQA_API_BASE_URL: 'https://localqa.example.test',
          LOCALQA_PROJECT_ID: PROJECT_ID,
          LOCALQA_API_TOKEN_FILE: looseFile,
        },
        fetch: async () => jsonResponse(202, sampleRun()),
      });
      const looseRes = await serverLoose.handle({
        jsonrpc: '2.0',
        id: 71,
        method: 'tools/call',
        params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
      });
      assert.equal(looseRes.result.isError, true);
      assert.match(looseRes.result.content[0].text, /0600|权限/);
      assert.ok(!JSON.stringify(looseRes).includes(SECRET_TOKEN));

      // Symlink must fail
      const linkPath = join(dir, 'token-symlink');
      await symlink(goodFile, linkPath);
      const serverLink = createServer({
        env: {
          LOCALQA_API_BASE_URL: 'https://localqa.example.test',
          LOCALQA_PROJECT_ID: PROJECT_ID,
          LOCALQA_API_TOKEN_FILE: linkPath,
        },
        fetch: async () => jsonResponse(202, sampleRun()),
      });
      const linkRes = await serverLink.handle({
        jsonrpc: '2.0',
        id: 72,
        method: 'tools/call',
        params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
      });
      assert.equal(linkRes.result.isError, true);
      assert.ok(!JSON.stringify(linkRes).includes(SECRET_TOKEN));
    }

    // Relative path and dual-config must fail
    const serverRelative = createServer({
      env: {
        LOCALQA_API_BASE_URL: 'https://localqa.example.test',
        LOCALQA_PROJECT_ID: PROJECT_ID,
        LOCALQA_API_TOKEN_FILE: './relative-token',
      },
      fetch: async () => jsonResponse(202, sampleRun()),
    });
    const relRes = await serverRelative.handle({
      jsonrpc: '2.0',
      id: 73,
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    });
    assert.equal(relRes.result.isError, true);
    assert.match(relRes.result.content[0].text, /绝对路径/);

    const serverBoth = createServer({
      env: {
        LOCALQA_API_BASE_URL: 'https://localqa.example.test',
        LOCALQA_PROJECT_ID: PROJECT_ID,
        LOCALQA_API_TOKEN: SECRET_TOKEN,
        LOCALQA_API_TOKEN_FILE: goodFile,
      },
      fetch: async () => jsonResponse(202, sampleRun()),
    });
    const bothRes = await serverBoth.handle({
      jsonrpc: '2.0',
      id: 74,
      method: 'tools/call',
      params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
    });
    assert.equal(bothRes.result.isError, true);
    assert.ok(!JSON.stringify(bothRes).includes(SECRET_TOKEN));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stdio framing handles newline-delimited JSON-RPC, suppresses notifications, and scrubs tokens on CLI subprocess', async () => {
  // 1) In-process stdio stream framing + fetch exception scrubbing
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outBuf = '';
  let errBuf = '';
  stdout.setEncoding('utf8');
  stderr.setEncoding('utf8');
  stdout.on('data', (c) => {
    outBuf += c;
  });
  stderr.on('data', (c) => {
    errBuf += c;
  });

  const server = createServer({
    env: baseEnv(),
    fetch: async () => {
      throw new Error(`network failure while sending Bearer ${SECRET_TOKEN}`);
    },
  });

  const done = runStdioServer(server, { stdin, stdout, stderr });
  stdin.write(
    [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'cancel_session', arguments: { runId: RUN_ID } },
      }),
    ].join('\n') + '\n',
  );
  stdin.end();
  await done;

  const lines = outBuf.trim().split('\n');
  assert.equal(lines.length, 2);
  const parsed0 = JSON.parse(lines[0]);
  const parsed1 = JSON.parse(lines[1]);
  assert.equal(parsed0.id, 1);
  assert.equal(parsed1.id, 2);
  assert.equal(parsed1.result.isError, true);
  assert.ok(!outBuf.includes(SECRET_TOKEN));
  assert.ok(!errBuf.includes(SECRET_TOKEN));

  // 2) Real CLI subprocess over stdio (no network calls)
  const cliPath = fileURLToPath(new URL('./localqa-mcp.mjs', import.meta.url));
  const proc = spawnSync(process.execPath, [cliPath], {
    input:
      [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      ].join('\n') + '\n',
    env: { ...process.env, ...baseEnv() },
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0);
  const cliLines = proc.stdout.trim().split('\n');
  assert.equal(cliLines.length, 3);
  assert.equal(JSON.parse(cliLines[2]).result.tools.length, 10);
  assert.ok(!proc.stdout.includes(SECRET_TOKEN));
  assert.ok(!proc.stderr.includes(SECRET_TOKEN));
});
