import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { SESSION_AGENT_PROMPT } from '@localqa/agents';
import { Worker } from '../../../apps/worker/dist/index.js';
import { loginReportText } from '../dist/session-agent.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import { sessionFixture } from './fixtures/session.mjs';

test('session and model contexts have no run-level login, even with an old auth job', async () => {
  const fixture = sessionFixture();
  fixture.addJob(null, {
    stage: 'auth',
    status: 'failed',
    result: {
      loginBlocked: { reasonCode: 'AUTH_FAILED', detail: '旧登录结果' },
    },
  });
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.equal('login' in context, false);
  for (const purpose of ['plan', 'summarize'])
    assert.equal('login' in sessionModelContext(context, purpose), false);
  assert.ok(
    !fixture.state.queries.some(({ sql }) =>
      sql.includes("document->>'summary'='auth'"),
    ),
  );
  assert.match(SESSION_AGENT_PROMPT, /执行代理开工前由平台用该账号自动登录/);
  assert.match(SESSION_AGENT_PROMPT, /actionPolicy=non_submitting/);
  assert.match(SESSION_AGENT_PROMPT, /检查未登录状态用 requiresLogin=false/u);
  assert.doesNotMatch(SESSION_AGENT_PROMPT, /不要同时安排多条需要登录的用例/);
  assert.doesNotMatch(SESSION_AGENT_PROMPT, /login 是本次账号的登录结果/);
  assert.match(SESSION_AGENT_PROMPT, /登录资源暂时占用等故障.*不触发账号提问/);
  // An account question carries no retries; retries follow the user's update.
  assert.match(
    SESSION_AGENT_PROMPT,
    /用 action=ask 请用户在“环境与认证”里更新登录配置或确认账号可用（此时 retryCaseIds=\[\]）/,
  );
  assert.doesNotMatch(
    SESSION_AGENT_PROMPT,
    /才用 retryCaseIds 重跑这些用例并询问用户/,
  );
});

test('signIn context exposes the bound profile and self sign-in summary without secrets', async () => {
  const secret = 'fixture-password-9f2c';
  const fixture = sessionFixture(
    {},
    {
      authProfile: {
        name: '114 本地测试账号 localqa-mo01',
        sharingPolicy: 'exclusive_run',
        mode: 'form',
        status: 'active',
        version: 3,
        secret,
        formConfig: { loginUrl: 'https://fixture.test/login' },
      },
      authSessions: [
        { endReason: 'signed_in' },
        { endReason: 'signed_in' },
        { endReason: 'failed' },
      ],
      signInFailures: ['登录代理调用模型超时，没能完成登录。'],
    },
  );
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual(context.signIn, {
    configured: true,
    profileName: '114 本地测试账号 localqa-mo01',
    sharingPolicy: 'exclusive_run',
    succeeded: 2,
    failed: 0,
    lastFailure: null,
    blockedNonCredential: 0,
    breakerOpen: false,
    lastNonCredentialFailure: null,
  });
  const serialized = JSON.stringify(context);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('fixture.test/login'), false);
  for (const purpose of ['plan', 'summarize'])
    assert.deepEqual(
      sessionModelContext(context, purpose).signIn,
      context.signIn,
    );
});

test('signIn context stays unconfigured without a usable profile', async () => {
  for (const options of [
    {},
    {
      authProfile: {
        name: '已撤销账号',
        sharingPolicy: 'shared_state',
        mode: 'form',
        status: 'revoked',
        version: 1,
      },
    },
    {
      authProfile: {
        name: '匿名配置',
        sharingPolicy: 'shared_state',
        mode: 'none',
        status: 'active',
        version: 1,
      },
    },
  ]) {
    const fixture = sessionFixture({}, options);
    const context = await fixture.agent.context(fixture.client, fixture.run);
    assert.deepEqual(context.signIn, {
      configured: false,
      profileName: null,
      sharingPolicy: null,
      succeeded: 0,
      failed: 0,
      lastFailure: null,
      blockedNonCredential: 0,
      breakerOpen: false,
      lastNonCredentialFailure: null,
    });
  }
});

test('only refused sign-ins (credentials_invalid or an explicit agent block) count toward account questions', async () => {
  const failure =
    '该认证配置登录失败（疑似密码错误），已暂停使用以免锁定账号，请在环境与认证中更新。';
  const fixture = sessionFixture(
    {},
    {
      authProfile: {
        name: '本地认证账号',
        sharingPolicy: 'shared_state',
        mode: 'agent',
        status: 'active',
        version: 1,
      },
      authSessions: [{ endReason: 'credentials_invalid' }],
      credentialSignInFailures: [failure],
    },
  );
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.equal(context.signIn.failed, 1);
  assert.equal(context.signIn.lastFailure, failure);
  assert.match(SESSION_AGENT_PROMPT, /signIn\.failed>0/);
  assert.match(
    SESSION_AGENT_PROMPT,
    /signIn\.breakerOpen=true 时任何主题都不得发起 action=ask/,
  );
  assert.match(
    SESSION_AGENT_PROMPT,
    /已暂停使用以免锁定账号，请在环境与认证中更新/,
  );
  assert.match(SESSION_AGENT_PROMPT, /signIn\.succeeded=0/);
});

test('open credential breaker records one session coverage gap across blocked tasks', async () => {
  const failure =
    '该认证配置登录失败（疑似密码错误），已暂停使用以免锁定账号，请在环境与认证中更新。';
  const fixture = sessionFixture(
    {},
    {
      authProfile: {
        name: '本地认证账号',
        sharingPolicy: 'shared_state',
        mode: 'agent',
        status: 'active',
        version: 1,
      },
      authSessions: [{ endReason: 'credentials_invalid' }],
      credentialSignInFailures: [failure],
      authBreakerOpen: true,
    },
  );
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.equal(context.signIn.failed, 1, 'keep historical credential refusal');
  assert.equal(context.signIn.breakerOpen, true);

  const blocked = [1, 2].map(() =>
    fixture.addJob(null, {
      role: 'explorer',
      stage: 'explore',
      status: 'succeeded',
      result: {
        stage: 'explore',
        pages: [],
        warnings: [failure],
        signInFailure: { reasonCode: 'AUTH_FAILED', text: failure },
      },
    }),
  );
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [
    ...blocked,
    fixture.manager,
  ]);
  assert.equal(
    fixture.state.session.coverageGaps.filter((gap) => gap === failure).length,
    1,
  );
});

test('transient login provider failures are retained as coverage gaps without account questions', async () => {
  const fixture = sessionFixture();
  const failures = ['MODEL_TIMEOUT', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED'].map(
    (reasonCode) =>
      fixture.addJob(null, {
        status: 'succeeded',
        result: {
          stage: 'execute',
          signInFailure: {
            reasonCode,
            text: `登录代理调用失败（${reasonCode}），没能完成登录。`,
          },
        },
      }),
  );
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [
    ...failures,
    fixture.manager,
  ]);
  for (const code of ['MODEL_TIMEOUT', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED'])
    assert.ok(
      fixture.state.session.coverageGaps.some((gap) =>
        gap.includes(`暂时性异常（${code}）`),
      ),
      `missing coverage gap for ${code}`,
    );
  assert.ok(
    fixture.state.enqueued.some((task) => task.role === 'coordinator'),
    'the session moves on to planning other work rather than waiting for account input',
  );
});

test('a later login block after any successful sign-in is a coverage gap, not an account question', async () => {
  const fixture = sessionFixture(
    {},
    { authSessions: [{ endReason: 'signed_in' }] },
  );
  const record = fixture.addCase('not_run');
  const job = fixture.addJob(record.definition.id, {
    status: 'succeeded',
    result: {
      stage: 'execute',
      signInFailure: {
        reasonCode: 'AUTH_FAILED',
        text: '登录没有完成（AUTH_FAILED）。',
      },
    },
  });
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [
    job,
    fixture.manager,
  ]);
  assert.ok(
    fixture.state.session.coverageGaps.some(
      (gap) =>
        gap.includes('本会话已有成功登录记录') && gap.includes('AUTH_FAILED'),
    ),
  );
});

test('Worker login blocking is persisted as a case report visible to the session AI', async () => {
  const fixture = sessionFixture();
  const record = fixture.addCase('not_run');
  const job = fixture.addJob(record.definition.id, { status: 'running' });
  const attempt = fixture.addAttempt(record.definition, { job, outcome: null });
  fixture.coordinator.validateLease = async () => ({ run: fixture.run, job });
  fixture.coordinator.authImportService.endTask = async () => null;
  fixture.coordinator.authExecution.endTaskSignIn = async () => {};
  fixture.coordinator.sessions.advance = async () => true;
  const query = fixture.client.query.bind(fixture.client);
  fixture.client.query = async (sql, params = []) => {
    if (sql.includes('auth_profile_login_breaker_open('))
      return { rows: [{ open: false }] };
    if (sql.includes('SELECT j.* FROM jobs j JOIN task_leases'))
      return { rows: [job] };
    if (sql.includes('SELECT document FROM run_cases WHERE id='))
      return { rows: [{ document: record.definition }] };
    if (
      sql.includes(
        'SELECT * FROM case_attempts WHERE project_id=$1 AND run_id=$2 AND case_id=$3 AND task_id=$4',
      )
    )
      return {
        rows: [
          {
            id: attempt.id,
            project_id: fixture.run.projectId,
            run_id: fixture.run.id,
            case_id: attempt.caseId,
            task_id: attempt.jobId,
            attempt_number: attempt.number,
            status: 'running',
            context_id: randomUUID(),
          },
        ],
      };
    if (sql.includes('INSERT INTO verdicts')) {
      attempt.verdict = parseContract('Verdict', params[4]);
      return { rows: [] };
    }
    if (
      sql.includes('UPDATE case_attempts SET status=') ||
      sql.includes('SELECT 1 FROM action_intents') ||
      sql.includes('SELECT id FROM artifacts')
    )
      return { rows: [], rowCount: 0 };
    if (sql.includes("UPDATE jobs SET status='succeeded'")) {
      Object.assign(job, { status: 'succeeded', result: params[1] });
      return { rows: [] };
    }
    return query(sql, params);
  };
  const scope = {
    projectId: fixture.run.projectId,
    workerId: 'fixture-worker',
  };
  const proof = { taskId: job.id, fencingToken: 1, leaseToken: 'fixture' };
  const worker = new Worker({
    runtime: {
      finish: (...args) => fixture.coordinator.finish(scope, ...args),
    },
    browser: {},
    scratch: '.',
  });
  const detail = `登录未成功，没有执行：${loginReportText({
    reasonCode: 'AUTH_FAILED',
    detail: '页面提示用户名或密码错误。',
  })}`;
  await worker.reportBlocked(
    proof,
    { stage: 'execute', definition: record.definition },
    'AUTH_FAILED',
    detail,
  );
  assert.equal(fixture.run.status, 'running');
  assert.equal(attempt.verdict.reasonCode, 'AUTH_FAILED');
  assert.equal(attempt.verdict.summary, detail);
  assert.deepEqual(attempt.verdict.gaps, [detail]);
  assert.equal(
    job.result.agentReport.blockedStep,
    record.definition.criteria[0].description,
  );
  assert.equal(
    fixture.state.events.find((e) => e.type === 'case.result').payload.outcome,
    'blocked',
  );
  const context = await fixture.agent.context(fixture.client, fixture.run);
  for (const purpose of ['plan', 'summarize']) {
    const report = sessionModelContext(context, purpose).cases[0].report;
    assert.equal(report.status, 'blocked');
    assert.equal(report.summary, detail);
    assert.deepEqual(report.gaps, [detail]);
  }
});

test('task login report text still cleans credentials and explains failure codes', () => {
  const detail = loginReportText({
    reasonCode: 'AUTH_FAILED',
    detail: '密码=private-value，登录被拒绝',
  });
  assert.doesNotMatch(detail, /private-value/);
  assert.match(detail, /redacted/);
  for (const reasonCode of [
    'MODEL_TIMEOUT',
    'MODEL_FAILURE',
    'RATE_LIMITED',
    'AGENT_STEP_LIMIT',
    'OTP_UNAVAILABLE',
    'AUTH_INTERRUPTED',
    null,
  ])
    assert.ok(loginReportText({ reasonCode, detail: null }).length > 0);
});

test('a refused or unreachable sign-in request is explained, not just named', () => {
  assert.match(
    loginReportText({ reasonCode: 'POLICY_DENIED', detail: null }),
    /网络策略拦截/,
  );
  assert.match(
    loginReportText({ reasonCode: 'BROWSER_UNAVAILABLE', detail: null }),
    /连接失败/,
  );
  assert.match(
    loginReportText({ reasonCode: 'TARGET_NOT_ALLOWED', detail: null }),
    /域名范围/,
  );
  // A trusted primitive's bounded request label wins over the generic text.
  assert.equal(
    loginReportText({
      reasonCode: 'POLICY_DENIED',
      detail: 'POST http://192.168.111.66:9588/idp/authCenter/login',
    }),
    'POST http://192.168.111.66:9588/idp/authCenter/login',
  );
});
