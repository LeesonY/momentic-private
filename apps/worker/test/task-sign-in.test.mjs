import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Worker } from '../dist/index.js';
import { initializeBrowserAuthentication } from '../dist/auth-initialize-task.js';
import { DomainError } from '@localqa/domain';
import {
  AUTH_PROFILE_BREAKER_MESSAGE,
  MAX_SELF_SIGN_IN_ACTIONS,
} from '@localqa/orchestrator';
import {
  signInFixture,
  account,
  password,
  appOrigin,
  loginOrigin,
} from './fixtures/task-sign-in.mjs';

function initialize(
  fixture,
  session,
  signal = new AbortController().signal,
  captureSharedState = false,
) {
  return initializeBrowserAuthentication(
    {
      runtime: fixture.runtime,
      browser: fixture.browser,
      proof: fixture.proof,
      profile: fixture.profile,
      projectId: fixture.profile.projectId,
      runId: fixture.work.run.id,
      session,
      captureSharedState,
      role: fixture.work.task.role,
    },
    signal,
  );
}

function assertPrivate(value) {
  const text = JSON.stringify(value);
  for (const secret of [account, password, encodeURIComponent(account)])
    assert.ok(
      !text.includes(secret),
      'private auth material reached ordinary output',
    );
}

test('in-place sign-in ends private authority but retains the same browser-local session', async () => {
  const fixture = signInFixture();
  try {
    const session = await fixture.newSession();
    const outcome = await initialize(fixture, session);
    assert.equal(outcome.status, 'succeeded', outcome.reasonCode);
    assert.equal(outcome.stateRef, null);
    assert.equal(fixture.creates.length, 1);
    assert.equal(session.isClosed, false);
    assert.deepEqual(fixture.ends, ['signed_in']);
    assert.equal(fixture.context.routes.size, 0);
    assert.equal(fixture.context.sessionStorage.signedIn, true);
    assertPrivate(outcome);
    assertPrivate(fixture.models);
    assertPrivate(fixture.observations);
    const result = await session.executeTool({
      name: 'navigate',
      args: { url: `${appOrigin}/home` },
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(fixture.context.sessionStorage.signedIn, true);
    assertPrivate(result);
    assertPrivate(await session.getSnapshot());
    assertPrivate(session.recorder.getSnapshotSummaries());
  } finally {
    await fixture.cleanup();
  }
});

test('shared_state capture publishes the approved state before ending the initializer and keeps the task context', async () => {
  const fixture = signInFixture();
  fixture.profile.sharingPolicy = 'shared_state';
  fixture.context.storageState = async () => {
    fixture.history.push('capture:export');
    return {
      cookies: [
        {
          name: 'sid',
          value: 'fixture-session',
          domain: 'login.example.test',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
      ],
      origins: [{ origin: loginOrigin, localStorage: [] }],
    };
  };
  fixture.context.pages = () => [fixture.page];
  const snapshotEvaluate = fixture.page.evaluate.bind(fixture.page);
  fixture.page.evaluate = async (callback, input) => {
    if (input?.limits) return [];
    return snapshotEvaluate(callback, input);
  };
  fixture.runtime.captureAndFinishSharedAuthState = async (
    _proof,
    id,
    grantId,
    ticket,
    state,
  ) => {
    await fixture.runtime.beginAuthCapture(fixture.proof, id, grantId, ticket);
    const ref = await fixture.runtime.captureAuthState(
      fixture.proof,
      id,
      grantId,
      ticket,
      state,
    );
    await fixture.runtime.endAuthSession(fixture.proof, id, 'signed_in');
    return ref;
  };
  const captureTicket = 'shared-state-capture-ticket';
  const sessionId = (await fixture.runtime.authSession(fixture.proof))
    .sessionId;
  fixture.runtime.issueCaptureGrant = async () => {
    fixture.history.push('capture:grant');
    const active = await fixture.runtime.authSession(fixture.proof);
    return {
      grant: {
        ...active,
        grantId: randomUUID(),
        deadline: active.expiresAt,
        kind: 'capture_auth_state',
        captureTicket,
      },
      captureTicket,
    };
  };
  fixture.runtime.beginAuthCapture = async (_proof, id, grantId, ticket) => {
    assert.equal(id, sessionId);
    assert.ok(grantId);
    assert.equal(ticket, captureTicket);
    fixture.history.push('capture:begin');
  };
  fixture.runtime.captureAuthState = async (_proof, id, grantId, ticket) => {
    assert.equal(id, sessionId);
    assert.ok(grantId);
    assert.equal(ticket, captureTicket);
    fixture.history.push('capture:publish');
    return {
      authStateId: 'shared-state-1',
      runId: fixture.work.run.id,
      authEpoch: 1,
      capturedAt: new Date().toISOString(),
    };
  };
  try {
    const session = await fixture.newSession();
    const outcome = await initialize(
      fixture,
      session,
      new AbortController().signal,
      true,
    );
    assert.equal(
      outcome.status,
      'succeeded',
      `${outcome.reasonCode}: ${fixture.history.join(' | ')}`,
    );
    assert.equal(outcome.stateRef, 'shared-state-1');
    assert.ok(
      fixture.history.indexOf('capture:publish') <
        fixture.history.indexOf('end:signed_in'),
    );
    assert.ok(fixture.history.includes('capture:begin'));
    assert.equal(session.isClosed, false);
    assert.equal(fixture.ends.at(-1), 'signed_in');
    assertPrivate(outcome);
  } finally {
    await fixture.cleanup();
  }
});

test('review: a refused shared_state capture keeps the verified sign-in task-local and the task context open', async () => {
  const fixture = signInFixture();
  fixture.profile.sharingPolicy = 'shared_state';
  fixture.context.storageState = async () => {
    fixture.history.push('capture:export');
    return {
      cookies: [
        {
          name: 'sid',
          value: 'fixture-session',
          domain: 'login.example.test',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
        },
      ],
      origins: [{ origin: loginOrigin, localStorage: [] }],
    };
  };
  fixture.context.pages = () => [fixture.page];
  const snapshotEvaluate = fixture.page.evaluate.bind(fixture.page);
  fixture.page.evaluate = async (callback, input) => {
    if (input?.limits) return [];
    return snapshotEvaluate(callback, input);
  };
  fixture.runtime.captureAndFinishSharedAuthState = async (
    _proof,
    id,
    grantId,
    ticket,
    state,
  ) => {
    await fixture.runtime.beginAuthCapture(fixture.proof, id, grantId, ticket);
    const ref = await fixture.runtime.captureAuthState(
      fixture.proof,
      id,
      grantId,
      ticket,
      state,
    );
    await fixture.runtime.endAuthSession(fixture.proof, id, 'signed_in');
    return ref;
  };
  // The server refuses to publish (e.g. a cookie outside the approved hosts).
  fixture.runtime.captureAndFinishSharedAuthState = async () => {
    fixture.history.push('capture:refused');
    throw new DomainError('TARGET_NOT_ALLOWED');
  };
  const captureTicket = 'shared-state-capture-ticket';
  const sessionId = (await fixture.runtime.authSession(fixture.proof))
    .sessionId;
  fixture.runtime.issueCaptureGrant = async () => {
    fixture.history.push('capture:grant');
    const active = await fixture.runtime.authSession(fixture.proof);
    return {
      grant: {
        ...active,
        grantId: randomUUID(),
        deadline: active.expiresAt,
        kind: 'capture_auth_state',
        captureTicket,
      },
      captureTicket,
    };
  };
  fixture.runtime.beginAuthCapture = async (_proof, id, grantId, ticket) => {
    assert.equal(id, sessionId);
    assert.ok(grantId);
    assert.equal(ticket, captureTicket);
    fixture.history.push('capture:begin');
  };
  fixture.runtime.captureAuthState = async (_proof, id, grantId, ticket) => {
    assert.equal(id, sessionId);
    assert.ok(grantId);
    assert.equal(ticket, captureTicket);
    fixture.history.push('capture:publish');
    return {
      authStateId: 'shared-state-1',
      runId: fixture.work.run.id,
      authEpoch: 1,
      capturedAt: new Date().toISOString(),
    };
  };
  try {
    const session = await fixture.newSession();
    const outcome = await initialize(
      fixture,
      session,
      new AbortController().signal,
      true,
    );
    assert.equal(
      outcome.status,
      'succeeded',
      `${outcome.reasonCode}: ${fixture.history.join(' | ')}`,
    );
    assert.equal(outcome.stateRef, null, 'nothing was published');
    assert.ok(!fixture.history.includes('capture:publish'));
    assert.ok(
      fixture.history.indexOf('capture:refused') <
        fixture.history.indexOf('end:signed_in'),
    );
    assert.equal(session.isClosed, false);
    assert.equal(fixture.ends.at(-1), 'signed_in');
    assertPrivate(outcome);
  } finally {
    await fixture.cleanup();
  }
});

test('reproducer signs in with its own model role and no captured state', async () => {
  const fixture = signInFixture({ role: 'reproducer' });
  try {
    const outcome = await initialize(fixture, await fixture.newSession());
    assert.equal(outcome.status, 'succeeded');
    assert.ok(fixture.models.length > 0);
    assert.ok(fixture.models.every((call) => call.role === 'reproducer'));
    assert.deepEqual(fixture.ends, ['signed_in']);
  } finally {
    await fixture.cleanup();
  }
});
test('blocked login scrubs even forged credential echoes and ends the auth session', async () => {
  const fixture = signInFixture({
    blockedReason: `账号被拒绝 ${account} ${password}`,
  });
  try {
    const session = await fixture.newSession();
    const outcome = await initialize(fixture, session);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reasonCode, 'AGENT_LOGIN_BLOCKED');
    assert.match(outcome.detail, /账号被拒绝/);
    assertPrivate(outcome);
    assert.deepEqual(fixture.ends, ['failed']);
    assert.equal(fixture.context.routes.size, 0);
    assert.equal(session.isClosed, false);
    assert.ok(!fixture.history.includes('criterion'));
  } finally {
    await fixture.cleanup();
  }
});

test('form-mode post-submit credential evidence ends the initializer as credentials_invalid', async () => {
  const fixture = signInFixture({
    mode: 'form',
    credentialFailureAfterSubmit: '用户名或密码错误',
  });
  try {
    const outcome = await initialize(fixture, await fixture.newSession());
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reasonCode, 'AGENT_LOGIN_BLOCKED');
    assert.equal(outcome.credentialRisk, true);
    assert.equal(outcome.detail, AUTH_PROFILE_BREAKER_MESSAGE);
    assert.deepEqual(fixture.ends, ['credentials_invalid']);
    assertPrivate(outcome);
  } finally {
    await fixture.cleanup();
  }
});

test('a partial model reply during sign-in is terminal before and after submit', async () => {
  for (const [role, afterSubmit, errorCode] of [
    ['executor', false, 'SERVICE_UNAVAILABLE'],
    ['executor', false, 'RATE_LIMITED'],
    ['reproducer', false, 'VALIDATION_ERROR'],
    ['reproducer', true, 'MODEL_TIMEOUT'],
    ['executor', true, 'SERVICE_UNAVAILABLE'],
    ['executor', true, 'VALIDATION_ERROR'],
  ]) {
    const fixture = signInFixture({ role });
    try {
      const original = fixture.runtime.model;
      let calls = 0,
        deferrals = 0;
      fixture.runtime.model = async (...args) => {
        calls++;
        if (afterSubmit && calls <= 3) return original(...args);
        return {
          requestResult:
            errorCode === 'VALIDATION_ERROR' ? 'malformed' : 'unavailable',
          errorCode,
          receivedContent: true,
          data: null,
          rawOutput: 'partial-fixture-text',
        };
      };
      fixture.runtime.deferModelOutage = fixture.runtime.deferSignInRetry =
        async () => {
          deferrals++;
          return true;
        };
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      await worker.once();
      assert.equal(calls, afterSubmit ? 4 : 1, errorCode);
      assert.equal(deferrals, 0, errorCode);
      assert.deepEqual(fixture.ends, [
        afterSubmit && errorCode !== 'VALIDATION_ERROR'
          ? 'model_transient'
          : 'failed',
      ]);
      assert.equal(
        fixture.history.filter((op) => op === 'submit').length,
        afterSubmit ? 1 : 0,
      );
      assert.equal(fixture.finishes.length, 1);
      const { result, code } = fixture.finishes[0];
      assert.equal(result.agentReport.status, 'blocked');
      assert.equal(
        code,
        errorCode === 'VALIDATION_ERROR' ? 'MODEL_FAILURE' : errorCode,
      );
      assert.equal(result.failure.code, code);
      assert.match(result.failure.detail, /^partial_output:/);
      assert.doesNotMatch(JSON.stringify(result), /partial-fixture-text/);
      assertPrivate(result);
    } finally {
      await fixture.cleanup();
    }
  }
});

test('post-submit transient model failure keeps its code and ends as model_transient', async () => {
  const fixture = signInFixture({
    modelErrorsAfterSubmit: [
      Object.assign(new Error('transient'), { code: 'MODEL_TIMEOUT' }),
      Object.assign(new Error('transient'), { code: 'SERVICE_UNAVAILABLE' }),
      Object.assign(new Error('transient'), { code: 'SERVICE_UNAVAILABLE' }),
    ],
  });
  try {
    const session = await fixture.newSession();
    const outcome = await initialize(fixture, session);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reasonCode, 'SERVICE_UNAVAILABLE');
    assert.equal(outcome.transientModelFailure, true);
    assert.deepEqual(fixture.ends, ['model_transient']);
    assert.equal(
      fixture.history.filter((entry) => entry === 'submit').length,
      1,
    );
    assert.equal(fixture.history.filter((entry) => entry === 'fill').length, 2);
  } finally {
    await fixture.cleanup();
  }
});

test('a breaker refusal after material allocation is failed, not credentials_invalid', async () => {
  const fixture = signInFixture({ breakerDuringMaterial: true });
  try {
    const outcome = await initialize(fixture, await fixture.newSession());
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reasonCode, 'AUTH_FAILED');
    assert.equal(outcome.breakerBlocked, true);
    assert.equal(outcome.credentialRisk, undefined);
    assert.deepEqual(fixture.ends, ['failed']);
    assertPrivate(outcome);
  } finally {
    await fixture.cleanup();
  }
});

test('allocation rate limit explains exclusive account contention without private authority', async () => {
  const fixture = signInFixture({
    allocateError: new DomainError('RATE_LIMITED'),
  });
  try {
    const outcome = await initialize(fixture, await fixture.newSession());
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reasonCode, 'RATE_LIMITED');
    assert.match(outcome.detail, /账号.*占用/);
    assert.deepEqual(fixture.history, ['allocate']);
    assert.deepEqual(fixture.ends, []);
  } finally {
    await fixture.cleanup();
  }
});
test('cancel after ticket issuance never activates and ends the allocated session as cancelled', async () => {
  const controller = new AbortController();
  const fixture = signInFixture({ onTicket: () => controller.abort() });
  try {
    const session = await fixture.newSession();
    const outcome = await initialize(fixture, session, controller.signal);
    assert.equal(outcome.status, 'cancelled');
    assert.deepEqual(fixture.history, ['allocate', 'ticket', 'end:cancelled']);
    assert.equal(session.isClosed, false);
  } finally {
    await fixture.cleanup();
  }
});

test('cancel during login closes private routes and never sends signed_in', async () => {
  const controller = new AbortController();
  const fixture = signInFixture({ onAuthModel: () => controller.abort() });
  try {
    const outcome = await initialize(
      fixture,
      await fixture.newSession(),
      controller.signal,
    );
    assert.equal(outcome.status, 'cancelled');
    assert.deepEqual(fixture.ends, ['cancelled']);
    assert.equal(fixture.context.routes.size, 0);
    assert.ok(!fixture.history.includes('criterion'));
  } finally {
    await fixture.cleanup();
  }
});

test('model, success-ending and private-route cleanup exceptions all fail closed', async () => {
  for (const config of [
    { modelError: new Error(password) },
    { endError: new DomainError('AUTH_FAILED') },
    { cleanupError: true },
  ]) {
    const fixture = signInFixture(config);
    try {
      const outcome = await initialize(fixture, await fixture.newSession());
      assert.equal(outcome.status, 'blocked');
      assertPrivate(outcome);
      assert.equal(fixture.session.isClosed, false);
      if (!config.cleanupError) assert.deepEqual(fixture.ends, ['failed']);
      else assert.deepEqual(fixture.ends, ['signed_in']);
    } finally {
      await fixture.cleanup();
    }
  }
});
test('auth-expiry recovery work signs in before continuing the task-local case', async () => {
  const fixture = signInFixture();
  fixture.work.authExpiryReadRecovery = {
    count: 1,
    failure: { method: 'GET', path: '/api/read-only', status: 401 },
  };
  const worker = new Worker({
    runtime: fixture.runtime,
    browser: fixture.browser,
    scratch: fixture.scratch,
    heartbeatMs: 10000,
  });
  let worked;
  worker.agentReport = async (_proof, _role, work, snapshot) => {
    assert.equal(work.authExpiryReadRecovery?.count, 1);
    assert.deepEqual(work.authExpiryReadRecovery.failure, {
      method: 'GET',
      path: '/api/read-only',
      status: 401,
    });
    worked = worker.browser === fixture.browser && fixture.session;
    assert.equal(fixture.context.routes.size, 0);
    assert.equal(fixture.context.sessionStorage.signedIn, true);
    assertPrivate(snapshot);
    return {
      status: 'passed',
      summary: '工作台可见',
      verified: ['工作台可见'],
      gaps: [],
      criteria: [
        { criterionId: 'dashboard', result: 'passed', reason: '内容可见' },
      ],
      bug: null,
      unattemptedSteps: [],
    };
  };
  try {
    assert.equal(await worker.once(), true);
    assert.equal(worked, fixture.session);
    assert.equal(fixture.creates.length, 1);
    assert.deepEqual(fixture.creates[0].allowedOrigins, [
      appOrigin,
      loginOrigin,
    ]);
    assert.equal(fixture.creates[0].enableTrace, false);
    assert.ok(
      fixture.history.indexOf('end:signed_in') <
        fixture.history.indexOf('model:work'),
    );
    assert.equal(fixture.finishes.length, 1);
    assert.equal(fixture.finishes[0].result.agentReport.status, 'passed');
    assert.equal(fixture.session.isClosed, true);
    assertPrivate(fixture.observations);
    assert.ok(!fixture.history.some((entry) => entry.startsWith('stop:')));
  } finally {
    await fixture.cleanup();
  }
});
test('the private login step cap follows the existing login-failure path, not a run budget stop', async () => {
  for (const role of ['executor', 'reproducer']) {
    const fixture = signInFixture({ role });
    // Simulate a server session with one permit left: navigate is the last
    // allowed action; the next credential action hits the server-side cap.
    let issued = MAX_SELF_SIGN_IN_ACTIONS - 1;
    const grant = fixture.runtime.grantAuth.bind(fixture.runtime);
    fixture.runtime.grantAuth = async (...args) => {
      if (issued >= MAX_SELF_SIGN_IN_ACTIONS)
        throw new DomainError('AUTH_FAILED');
      issued++;
      return grant(...args);
    };
    try {
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      assert.equal(await worker.once(), true);
      assert.equal(issued, MAX_SELF_SIGN_IN_ACTIONS);
      assert.equal(fixture.finishes.length, 1);
      const { result, code } = fixture.finishes[0];
      assert.equal(code, 'AUTH_FAILED');
      assert.equal(result.agentReport.status, 'blocked');
      assert.equal(result.signInFailure.reasonCode, 'AUTH_FAILED');
      assert.deepEqual(fixture.ends, ['failed']);
      assert.ok(!fixture.history.includes('model:work'));
      assert.ok(!fixture.history.some((entry) => entry.startsWith('stop:')));
      assert.equal(fixture.session.isClosed, true);
      assertPrivate(result);
    } finally {
      await fixture.cleanup();
    }
  }
});

test('failed reauthentication after an auth-expiry retry is named in the blocked task report', async () => {
  const fixture = signInFixture({ blockedReason: '登录服务暂时不可用' });
  fixture.work.authExpiryReadRecovery = {
    count: 1,
    failure: { method: 'GET', path: '/api/read-only', status: 401 },
  };
  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(fixture.finishes.length, 1);
    const summary = fixture.finishes[0].result.agentReport.summary;
    assert.match(summary, /会话过期后平台已尝试重新登录，但登录未成功/);
    assert.ok(!fixture.history.includes('model:work'));
  } finally {
    await fixture.cleanup();
  }
});

test('worker login failure blocks only its case and normally finishes the task', async () => {
  for (const config of [
    { blockedReason: '页面提示账号已停用' },
    { allocateError: new DomainError('RATE_LIMITED') },
    { modelError: new Error(password) },
    { modelError: new DomainError('MODEL_TIMEOUT') },
    { modelError: new DomainError('SERVICE_UNAVAILABLE') },
    {
      modelErrorsAfterSubmit: [
        Object.assign(new Error('transient'), { code: 'MODEL_TIMEOUT' }),
        Object.assign(new Error('transient'), { code: 'SERVICE_UNAVAILABLE' }),
        Object.assign(new Error('transient'), { code: 'SERVICE_UNAVAILABLE' }),
      ],
    },
    {
      modelErrorsAfterSubmit: [
        Object.assign(new Error('transient'), { code: 'MODEL_TIMEOUT' }),
        Object.assign(new Error('transient'), { code: 'MODEL_TIMEOUT' }),
        Object.assign(new Error('transient'), { code: 'MODEL_TIMEOUT' }),
      ],
    },
    { cleanupError: true },
    { role: 'reproducer', blockedReason: '页面提示账号已停用' },
    { role: 'reproducer', allocateError: new DomainError('RATE_LIMITED') },
  ]) {
    const fixture = signInFixture(config);
    let deferrals = 0;
    if (config.role === 'reproducer' && config.allocateError) {
      fixture.runtime.deferSignInRetry = async () => {
        deferrals += 1;
        return false;
      };
    }
    if (config.modelErrorsAfterSubmit) {
      fixture.runtime.deferModelOutage = async () => {
        deferrals += 1;
        return true;
      };
      fixture.runtime.deferSignInRetry = async () => {
        deferrals += 1;
        return true;
      };
    }
    try {
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      assert.equal(await worker.once(), true);
      assert.equal(fixture.finishes.length, 1);
      const { result, criteria, code } = fixture.finishes[0];
      assert.equal(result.stage, fixture.work.stage);
      assert.equal(result.agentReport.status, 'blocked');
      assert.equal(result.agentReport.reportVersion, 2);
      assert.equal(
        result.agentReport.blockedStep,
        fixture.work.definition.criteria[0].description,
      );
      assert.equal(
        result.agentReport.blockerType,
        new Set([
          'MODEL_TIMEOUT',
          'SERVICE_UNAVAILABLE',
          'RATE_LIMITED',
          'MODEL_FAILURE',
        ]).has(result.signInFailure.reasonCode)
          ? 'platform'
          : 'environment',
      );
      assert.equal(result.agentReport.bug, null);
      assert.equal(
        code,
        config.allocateError?.code ??
          config.modelErrorsAfterSubmit?.at(-1)?.code ??
          config.modelError?.code ??
          'AUTH_FAILED',
      );
      if (code === 'RATE_LIMITED')
        assert.equal(result.failure.code, 'RATE_LIMITED');
      if (config.modelErrorsAfterSubmit) {
        assert.equal(
          result.failure.code,
          config.modelErrorsAfterSubmit.at(-1).code,
        );
        assert.deepEqual(fixture.ends, ['model_transient']);
        assert.equal(
          deferrals,
          0,
          'do not replay a submitted login after outage',
        );
      }
      assert.match(result.agentReport.gaps[0], /登录未成功，没有执行/);
      // The session planner needs the reason text and count without reading the
      // case report; the marker is a sanitized loginReportText projection.
      assert.equal(typeof result.signInFailure.reasonCode, 'string');
      assert.equal(
        result.signInFailure.text,
        result.agentReport.gaps[0].replace('登录未成功，没有执行：', ''),
      );
      assertPrivate(result.signInFailure);
      if (config.allocateError)
        assert.match(result.agentReport.gaps[0], /账号.*占用/);
      if (config.role === 'reproducer' && config.allocateError)
        assert.equal(
          deferrals,
          1,
          'reproducer asks the server for pure contention retry',
        );
      if (config.blockedReason)
        assert.match(result.agentReport.summary, /账号已停用/);
      assert.ok(
        criteria.every((criterion) => criterion.result === 'not_evaluated'),
      );
      assert.ok(!fixture.history.includes('model:work'));
      assert.ok(!fixture.history.includes('capture'));
      assert.ok(!fixture.history.some((entry) => entry.startsWith('stop:')));
      assert.equal(fixture.session.isClosed, true);
      assert.equal(fixture.context.routes.size, 0);
      assertPrivate(fixture.finishes);
    } finally {
      await fixture.cleanup();
    }
  }
});

test('substituted browser binding is rejected before any material or private route', async () => {
  const fixture = signInFixture({ active: { contextId: randomUUID() } });
  try {
    const outcome = await initialize(fixture, await fixture.newSession());
    assert.equal(outcome.status, 'blocked');
    assert.deepEqual(fixture.history, [
      'allocate',
      'ticket',
      'activate',
      'end:failed',
    ]);
    assert.ok(!fixture.history.includes('material'));
    assert.equal(fixture.session.isClosed, false);
  } finally {
    await fixture.cleanup();
  }
});

test('login primitives refuse origins outside the profile even when the task allows them', async () => {
  const fixture = signInFixture();
  fixture.profile.agentConfig.loginUrl = `${appOrigin}/not-an-approved-login`;
  try {
    const outcome = await initialize(fixture, await fixture.newSession());
    assert.equal(outcome.status, 'blocked');
    assert.ok(!fixture.history.includes('navigate'));
    assert.deepEqual(fixture.ends, ['failed']);
    assert.equal(fixture.context.routes.size, 0);
  } finally {
    await fixture.cleanup();
  }
});

test('blocked settlement failure is not replayed or mistaken for a second login report', async () => {
  const fixture = signInFixture({ blockedReason: '账号已停用' });
  let settlements = 0;
  fixture.runtime.finish = async () => {
    settlements++;
    throw new Error('unknown settlement outcome');
  };
  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(settlements, 1);
    assert.ok(fixture.history.some((entry) => entry.startsWith('stop:')));
    assert.equal(fixture.session.isClosed, true);
    assert.equal(fixture.context.routes.size, 0);
  } finally {
    await fixture.cleanup();
  }
});

test('cancellation and run budget exhaustion never become an ordinary blocked login', async () => {
  for (const code of ['CANCELLED', 'BUDGET_EXCEEDED']) {
    const fixture = signInFixture({ modelError: new DomainError(code) });
    try {
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      assert.equal(await worker.once(), true);
      assert.deepEqual(fixture.finishes, []);
      assert.ok(fixture.history.some((entry) => entry.startsWith('stop:')));
      assert.equal(fixture.session.isClosed, true);
      assert.equal(fixture.context.routes.size, 0);
      assert.ok(!fixture.ends.includes('signed_in'));
    } finally {
      await fixture.cleanup();
    }
  }
});
