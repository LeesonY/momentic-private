// P21 #2: a session whose explores all fail the same way (AUTH_FAILED with
// pages=[] after a crashed shared browser or an open 052 credential breaker)
// must not re-plan the same explore forever.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { SESSION_AGENT_PROMPT } from '@localqa/agents';
import { AUTH_PROFILE_BREAKER_MESSAGE } from '../dist/auth-execution.js';
import {
  EXPLORE_FAILURE_STOP_LIMIT,
  exploreStopLosses,
  withRepeatCounts,
} from '../dist/session-agent.js';
import {
  EXPLORE_STOP_LOSS_NOTE_PREFIX,
  reviewSessionProposal,
} from '../dist/session-planning.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import { proposal, sessionFixture } from './fixtures/session.mjs';

const TARGET = 'https://fixture.test/';
const AUTH_PROFILE = {
  name: '本地认证账号',
  sharingPolicy: 'shared_state',
  mode: 'agent',
  status: 'active',
  version: 1,
};
const STARTED = Date.parse('2026-12-09T00:00:00.000Z');

/** What the Worker's reportBlocked stores for an explore whose sign-in ended
 * it: no page, one warning and the sign-in failure. */
const blocked = (
  reasonCode,
  text = '登录没有完成（' + reasonCode + '）。',
) => ({
  pages: [],
  coverage: 'Not explored',
  warnings: ['登录未成功，没有执行：' + text],
  signInFailure: { reasonCode, text },
});
const paged = () => ({
  pages: [{ url: TARGET }],
  coverage: 'Only observed in-scope pages, not the whole site',
});

const byRole = (f, role) => f.state.enqueued.filter((job) => job.role === role);
const gapsWith = (f, ...parts) =>
  f.state.session.coverageGaps.filter((gap) =>
    parts.every((part) => gap.includes(part)),
  );
const stopNote = (failures) =>
  EXPLORE_STOP_LOSS_NOTE_PREFIX +
  TARGET +
  ' 已连续 ' +
  failures +
  ' 次因 AUTH_FAILED 失败且没有取得页面，本会话不再派发该探索。';

/**
 * Plays the P21 loop with the real SessionAgent: every round the planner
 * re-sends the same explore, a fake explorer finishes it with outcome(i), and
 * advance() decides what happens next. Stops when no planner is queued.
 */
async function playLoop(f, outcome, { rounds = 16 } = {}) {
  let manager = f.manager;
  let plans = 0;
  let explores = 0;
  for (let i = 0; i < rounds; i += 1) {
    plans += 1;
    await f.agent.applyPlan(
      f.client,
      f.run,
      manager,
      proposal({ exploreTargets: [TARGET] }),
    );
    manager.status = 'succeeded';
    const explorer = f.state.enqueued.find(
      (job) => job.role === 'explorer' && job.status === 'queued',
    );
    if (!explorer) break;
    explores += 1;
    explorer.status = 'succeeded';
    explorer.finished_at = new Date(STARTED + i * 1000);
    Object.assign(explorer.result, outcome(i));
    await f.agent.advance(f.client, f.run, [...f.state.jobs.values()]);
    manager = f.state.enqueued.find(
      (job) => job.role === 'coordinator' && job.status === 'queued',
    );
    if (!manager) break;
    manager.status = 'running';
  }
  return { plans, explores };
}

/** A finished explorer job outside the loop, for direct checks. */
function addExplore(f, outcome, { at, signedOut, status = 'succeeded' } = {}) {
  const job = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status,
    result: {
      entryUrl: TARGET,
      ...(signedOut ? { signedOut: true } : {}),
      ...outcome,
    },
  });
  job.finished_at = at === undefined ? null : new Date(STARTED + at * 1000);
  return job;
}

test('P21 loop: the same AUTH_FAILED explore with pages=[] stops after N tries and the session finishes with the target, reason and count', async () => {
  const f = sessionFixture({}, { authProfile: AUTH_PROFILE });
  const { plans, explores } = await playLoop(f, () => blocked('AUTH_FAILED'));
  // Before the stop-loss, this loop ran 16 explore rounds on 675988c8.
  assert.equal(EXPLORE_FAILURE_STOP_LIMIT, 2);
  assert.equal(explores, EXPLORE_FAILURE_STOP_LIMIT);
  assert.equal(
    plans,
    EXPLORE_FAILURE_STOP_LIMIT,
    'no planning call after the stop',
  );
  assert.equal(byRole(f, 'coordinator').length, EXPLORE_FAILURE_STOP_LIMIT - 1);
  assert.equal(byRole(f, 'finalizer').length, 1);
  assert.equal(f.state.session.status, 'finalizing');
  assert.equal(f.run.phase, 'finalize');
  assert.equal(
    gapsWith(f, '探索止损收尾', TARGET, '连续 2 次 AUTH_FAILED').length,
    1,
  );
  assert.ok(
    f.state.session.coverageGaps.includes(
      '本次没有可执行用例，不能据此认为目标系统通过测试。',
    ),
  );
  // The repeated explore note is counted, not collapsed.
  const notes = gapsWith(f, '探索 ' + TARGET + ' 受阻，未取得有效观察');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /（×2）$/u);
  // Zero cases, zero pages: the P1 rule still makes it a setup_failure.
  const outcome = await f.agent.finishRun(f.client, f.run, 'normal');
  assert.deepEqual(outcome, { progress: false, reason: 'setup_failure' });
});

test('P21 loop: the 052 credential breaker (AUTH_FAILED without an auth session) is stopped the same way', async () => {
  const f = sessionFixture({}, { authProfile: AUTH_PROFILE });
  const { explores } = await playLoop(f, () =>
    blocked('AUTH_FAILED', AUTH_PROFILE_BREAKER_MESSAGE),
  );
  assert.equal(explores, 2);
  assert.equal(byRole(f, 'finalizer').length, 1);
  const [gap] = gapsWith(f, '探索止损收尾', 'AUTH_FAILED');
  assert.ok(gap.includes('该认证配置登录失败'), gap);
});

test('transient provider and contention failures never trigger the stop-loss', async () => {
  const codes = ['MODEL_TIMEOUT', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED'];
  const f = sessionFixture({}, { authProfile: AUTH_PROFILE });
  const { plans, explores } = await playLoop(
    f,
    // The same transient code twice in a row, for each code.
    (i) => blocked(codes[Math.floor(i / 2)]),
    { rounds: 6 },
  );
  assert.equal(explores, 6);
  assert.equal(plans, 6);
  assert.equal(byRole(f, 'finalizer').length, 0);
  assert.equal(gapsWith(f, '探索止损').length, 0);
  assert.equal(f.state.session.status, 'reviewing');
  for (const code of codes) {
    const gaps = gapsWith(f, '暂时性异常（' + code + '）');
    assert.equal(gaps.length, 1, code);
    assert.match(gaps[0], /（×2）$/u, code);
  }
});

test('a page in between resets the streak; a transient failure neither counts nor resets; a new reason starts over', async () => {
  const cases = [
    {
      outcomes: [
        blocked('AUTH_FAILED'),
        paged(),
        blocked('AUTH_FAILED'),
        blocked('AUTH_FAILED'),
      ],
      explores: 4,
      code: 'AUTH_FAILED',
    },
    {
      outcomes: [
        blocked('AUTH_FAILED'),
        blocked('MODEL_TIMEOUT'),
        blocked('AUTH_FAILED'),
      ],
      explores: 3,
      code: 'AUTH_FAILED',
    },
    {
      outcomes: [
        blocked('AUTH_FAILED'),
        blocked('BROWSER_UNAVAILABLE'),
        blocked('BROWSER_UNAVAILABLE'),
      ],
      explores: 3,
      code: 'BROWSER_UNAVAILABLE',
    },
  ];
  for (const { outcomes, explores, code } of cases) {
    const f = sessionFixture({}, { authProfile: AUTH_PROFILE });
    const played = await playLoop(f, (i) => outcomes[i], {
      rounds: outcomes.length + 2,
    });
    assert.equal(played.explores, explores, code);
    assert.equal(byRole(f, 'finalizer').length, 1, code);
    assert.equal(
      gapsWith(f, '探索止损收尾', '连续 2 次 ' + code).length,
      1,
      code,
    );
  }
});

test('exploreStopLosses orders by finish time, keys signed-in and signed-out apart, and skips interrupted or observed tasks', () => {
  const f = sessionFixture();
  // Listed newest first, as the context query returns them.
  const second = addExplore(f, blocked('AUTH_FAILED'), { at: 2 });
  const first = addExplore(f, blocked('AUTH_FAILED'), { at: 1 });
  const out = addExplore(f, blocked('AUTH_FAILED'), { at: 3, signedOut: true });
  const jobs = [second, first, out];
  assert.deepEqual(exploreStopLosses(jobs, new Map()), [
    {
      url: TARGET,
      signedOut: false,
      reasonCode: 'AUTH_FAILED',
      failures: 2,
      detail: '登录没有完成（AUTH_FAILED）。',
    },
  ]);
  // A snapshot past sign-in for the latest task is a page: no stop.
  assert.deepEqual(
    exploreStopLosses(jobs, new Map([[second.id, [TARGET]]])),
    [],
  );
  // Interrupted or cancelled explores say nothing about the target.
  const interrupted = addExplore(f, blocked('AUTH_FAILED'), {
    at: 4,
    status: 'interrupted',
  });
  assert.deepEqual(exploreStopLosses([first, interrupted], new Map()), []);
  // A worker failure without a sign-in counts by its own code.
  const crashed = [5, 6].map((at) =>
    addExplore(
      f,
      { pages: [], failure: { code: 'WORKER_FAILURE', detail: '执行器中断' } },
      { at },
    ),
  );
  assert.equal(
    exploreStopLosses(crashed, new Map())[0].reasonCode,
    'WORKER_FAILURE',
  );
});

test('review refuses a stopped explore target with a note and keeps its signed-out variant', () => {
  const stopped = {
    url: TARGET,
    signedOut: false,
    reasonCode: 'AUTH_FAILED',
    failures: 3,
    detail: null,
  };
  const reviewed = reviewSessionProposal(
    {
      action: 'dispatch',
      rationale: '重新探索入口',
      cases: [],
      exploreTargets: [TARGET],
      signedOutExploreTargets: [TARGET],
      coverageGaps: [],
    },
    {
      targetUrl: TARGET,
      allowedOrigins: ['https://fixture.test'],
      protectedOrigins: [],
      remainingCases: 3,
      remainingPages: 3,
      sources: [],
      existingCases: [],
      exploredUrls: [],
      exploreStopLoss: [stopped],
    },
  );
  assert.deepEqual(reviewed.exploreTargets, []);
  assert.deepEqual(reviewed.signedOutExploreTargets, [TARGET]);
  assert.deepEqual(reviewed.stopLossRefused, [stopped]);
  assert.ok(reviewed.platformNotes.includes(stopNote(3)));
});

/** Two failed explores already reviewed; the planner proposes the same one. */
function stoppedSession(options = {}) {
  const f = sessionFixture({}, { authProfile: AUTH_PROFILE, ...options });
  const jobs = [1, 2].map((at) =>
    addExplore(f, blocked('AUTH_FAILED'), { at }),
  );
  f.state.session.reviewedTaskIds = jobs.map((job) => job.id);
  return f;
}

test('applyPlan finishes instead of EMPTY_DISPATCH when the only proposal is a stopped target and nothing else was observed', async () => {
  const f = stoppedSession();
  await f.agent.applyPlan(
    f.client,
    f.run,
    f.manager,
    proposal({ exploreTargets: [TARGET] }),
  );
  assert.equal(byRole(f, 'explorer').length, 0);
  assert.equal(f.state.session.status, 'finalizing');
  assert.equal(f.state.session.lastPlanFailure, null);
  assert.equal(f.state.session.invalidPlanStreak, 0);
  assert.ok(f.state.session.coverageGaps.includes(stopNote(2)));
  assert.equal(gapsWith(f, '探索止损收尾', '连续 2 次 AUTH_FAILED').length, 1);
  assert.equal(gapsWith(f, '已停止重复派工').length, 0);
});

test('with a case, or a confirmed credential refusal and no sign-in, the stopped target only leads to the usual EMPTY_DISPATCH retry', async () => {
  const withCase = stoppedSession();
  withCase.addCase('blocked');
  const withRefusal = stoppedSession({
    credentialSignInFailures: ['页面提示：用户名或密码错误'],
  });
  for (const f of [withCase, withRefusal]) {
    await f.agent.applyPlan(
      f.client,
      f.run,
      f.manager,
      proposal({ exploreTargets: [TARGET] }),
    );
    assert.equal(byRole(f, 'explorer').length, 0);
    assert.equal(f.state.session.status, 'reviewing');
    assert.equal(f.state.session.lastPlanFailure.reasonCode, 'EMPTY_DISPATCH');
    assert.equal(gapsWith(f, '探索止损收尾').length, 0);
    assert.ok(f.state.session.coverageGaps.includes(stopNote(2)));
  }
});

test('advance leaves the planner its turn for a confirmed credential refusal or a new user message', async () => {
  const refused = sessionFixture(
    {},
    {
      authProfile: AUTH_PROFILE,
      credentialSignInFailures: ['页面提示：用户名或密码错误'],
    },
  );
  const played = await playLoop(refused, () => blocked('AUTH_FAILED'), {
    rounds: 3,
  });
  // The second failure still gets a planning round (where the planner may
  // ask for the account); that round's re-sent explore is refused.
  assert.equal(played.explores, 2);
  assert.equal(played.plans, 3);
  assert.equal(byRole(refused, 'finalizer').length, 0);
  assert.equal(
    refused.state.session.lastPlanFailure.reasonCode,
    'EMPTY_DISPATCH',
  );

  const asked = sessionFixture({}, { authProfile: AUTH_PROFILE });
  const jobs = [1, 2].map((at) =>
    addExplore(asked, blocked('AUTH_FAILED'), { at }),
  );
  asked.state.session.reviewedTaskIds = [jobs[0].id];
  asked.manager.status = 'succeeded';
  const query = asked.client.query.bind(asked.client);
  asked.client.query = async (sql, params) =>
    sql.startsWith('SELECT id FROM run_messages')
      ? { rows: [{ id: randomUUID() }], rowCount: 1 }
      : query(sql, params);
  await asked.agent.advance(asked.client, asked.run, [
    ...asked.state.jobs.values(),
  ]);
  assert.equal(byRole(asked, 'coordinator').length, 1);
  assert.equal(byRole(asked, 'finalizer').length, 0);
});

test('the planner sees non-credential sign-in failures and stopped targets, and the account rule stays on signIn.failed', async () => {
  const f = stoppedSession();
  const query = f.client.query.bind(f.client);
  f.client.query = async (sql, params) =>
    sql.includes('signInFailure') && sql.includes('blocked_non_credential')
      ? {
          rows: [
            {
              failed: 0,
              last_failure: null,
              blocked_non_credential: 2,
              last_non_credential_code: 'AUTH_FAILED',
              last_non_credential_text: AUTH_PROFILE_BREAKER_MESSAGE,
            },
          ],
          rowCount: 1,
        }
      : query(sql, params);
  const context = await f.agent.context(f.client, f.run);
  assert.equal(context.signIn.failed, 0);
  assert.equal(context.signIn.blockedNonCredential, 2);
  assert.deepEqual(context.signIn.lastNonCredentialFailure, {
    reasonCode: 'AUTH_FAILED',
    text: AUTH_PROFILE_BREAKER_MESSAGE,
  });
  assert.equal(context.exploreStopLoss.length, 1);
  const plan = sessionModelContext(context, 'plan');
  assert.deepEqual(plan.signIn, context.signIn);
  assert.match(plan.signInGuidance, /不能据此用 action=ask 询问账号/u);
  assert.deepEqual(plan.exploreStopLoss, context.exploreStopLoss);
  assert.match(
    plan.exploreStopLossGuidance,
    /不要再把它们放进 exploreTargets/u,
  );
  const summarize = sessionModelContext(context, 'summarize');
  assert.equal('exploreStopLoss' in summarize, false);
  // Only a refused sign-in lets the planner ask for the account.
  assert.match(
    SESSION_AGENT_PROMPT,
    /signIn\.configured=true 时仅 signIn\.breakerOpen=false、signIn\.failed>0 且 signIn\.succeeded=0 才用 action=ask/u,
  );

  const quiet = sessionFixture({}, { authProfile: AUTH_PROFILE });
  const plain = sessionModelContext(
    await quiet.agent.context(quiet.client, quiet.run),
    'plan',
  );
  assert.equal(plain.signIn.blockedNonCredential, 0);
  assert.equal(plain.signIn.lastNonCredentialFailure, null);
  assert.equal('signInGuidance' in plain, false);
  assert.equal('exploreStopLoss' in plain, false);
});

test('an EMPTY_DISPATCH retry shows the stop-loss refusal, and a clipped repeated gap keeps its count', async () => {
  const f = stoppedSession();
  const long =
    '探索 ' +
    TARGET +
    ' 受阻，未取得有效观察：' +
    '登录没有完成。'.repeat(30) +
    '（×5）';
  f.state.session.coverageGaps = [stopNote(2), long];
  f.state.session.invalidPlanStreak = 1;
  f.state.session.lastPlanFailure = {
    reasonCode: 'EMPTY_DISPATCH',
    schemaErrors: [],
  };
  const plan = sessionModelContext(
    await f.agent.context(f.client, f.run),
    'plan',
  );
  assert.ok(plan.previousPlanRejected.dispatchNotes.includes(stopNote(2)));
  const shown = plan.sessionState.coverageGaps.at(-1);
  assert.equal(Array.from(shown).length, 200);
  assert.match(shown, /（×5）$/u);
});

test('withRepeatCounts puts one counted gap at the end and is idempotent', () => {
  const counts = [
    ['A', 3],
    ['C', 1],
    ['D', 1],
  ];
  const once = withRepeatCounts(['A', 'B', 'C（×2）'], counts);
  assert.deepEqual(once, ['B', 'A（×3）', 'C', 'D']);
  assert.deepEqual(withRepeatCounts(once, counts), once);
});
