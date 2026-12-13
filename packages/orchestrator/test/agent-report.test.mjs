// Mo-style case reports: the executing agent's report is the verdict. The
// server only bounds and cleans it; a missing report is never a pass.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_REPORT_SCHEMA,
  parseAgentReport,
  verdictFromReport,
} from '../dist/agent-report.js';
import {
  mapReproductionRecording,
  parseReproStepActions,
} from '../dist/reproduction-recording.js';
import { cleanDecisionNote } from '../dist/decision-note.js';
import { CAPABILITY_VERDICT, DECISION_SCHEMA } from '@localqa/agents';
import { createRequire } from 'node:module';
const Ajv = createRequire(
  new URL('../../model-gateway/package.json', import.meta.url),
)('ajv');

const at = (seconds) =>
  new Date(Date.UTC(2026, 9, 16, 12, 0, seconds)).toISOString();
const recordingInput = (overrides = {}) => ({
  kind: 'functional',
  outcome: 'reproduced',
  reproductionId: 'repro-1',
  taskId: 'reproducer-1',
  recording: {
    taskId: 'reproducer-1',
    status: 'available',
    rrwebArtifactId: 'rrweb-1',
    startedAt: at(0),
    endedAt: at(60),
  },
  steps: [
    { taskId: 'reproducer-1', seq: 2, createdAt: at(10), finishedAt: at(12) },
    { taskId: 'reproducer-1', seq: 5, createdAt: at(30), finishedAt: at(35) },
  ],
  anchors: [
    { index: 1, seq: 2 },
    { index: 2, seq: 5 },
  ],
  reproStepCount: 2,
  ...overrides,
});

test('reproducer anchors accept actual task seq values, including several steps at one action', () => {
  assert.deepEqual(
    parseReproStepActions(
      [
        { index: 1, seq: 2 },
        { index: 2, seq: 2 },
      ],
      2,
      [{ seq: 2 }],
    ),
    [
      { index: 1, seq: 2 },
      { index: 2, seq: 2 },
    ],
  );
});

test('out-of-range, missing, duplicate and backwards anchors are discarded independently', () => {
  const input = [
    null,
    { index: 0, seq: 2 },
    { index: 1, seq: 2 },
    { index: 2, seq: 1 },
    { index: 2, seq: 999 },
    { index: 1, seq: 5 },
    { index: 2, seq: 5 },
    { index: 3, seq: 5 },
  ];
  assert.deepEqual(parseReproStepActions(input, 2, [{ seq: 2 }, { seq: 5 }]), [
    { index: 1, seq: 2 },
    { index: 2, seq: 5 },
  ]);
  for (const value of [undefined, null, {}, 'bad', []])
    assert.deepEqual(parseReproStepActions(value), []);
});

test('bad optional anchors do not invalidate an otherwise useful agent report', () => {
  const report = parseAgentReport({
    ...blocked,
    reportVersion: 2,
    reproStepActions: [null, { index: 1, seq: 2 }, { index: 2, seq: -1 }],
  });
  assert.deepEqual(report.reproStepActions, [{ index: 1, seq: 2 }]);
  assert.equal(parseAgentReport(blocked).reproStepActions, undefined);
  const validate = new Ajv({ strict: false }).compile(AGENT_REPORT_SCHEMA);
  assert.equal(
    validate({
      ...blocked,
      reproStepActions: [null, { seq: 'bad' }],
    }),
    true,
  );
});

test('recording anchors map finishedAt and add bounded three-second context', () => {
  assert.deepEqual(mapReproductionRecording(recordingInput()), {
    reproductionId: 'repro-1',
    taskId: 'reproducer-1',
    startedAt: at(7),
    endedAt: at(38),
    steps: [
      { index: 1, at: at(12) },
      { index: 2, at: at(35) },
    ],
  });
  const input = recordingInput();
  input.steps[0].createdAt = at(1);
  input.steps[1].finishedAt = at(59);
  assert.equal(mapReproductionRecording(input).startedAt, at(0));
  assert.equal(mapReproductionRecording(input).endedAt, at(60));
});

test('no anchors uses the full recording and missing finishedAt falls back to createdAt', () => {
  const input = recordingInput({ anchors: undefined });
  assert.deepEqual(mapReproductionRecording(input), {
    reproductionId: 'repro-1',
    taskId: 'reproducer-1',
    startedAt: at(0),
    endedAt: at(60),
    steps: [],
  });
  input.anchors = [{ index: 1, seq: 2 }];
  input.steps[0].finishedAt = null;
  assert.deepEqual(mapReproductionRecording(input).steps, [
    { index: 1, at: at(10) },
  ]);
});

test('static, unconfirmed, missing and unusable recordings never produce a replay link', () => {
  for (const override of [
    { kind: 'static' },
    { outcome: 'blocked' },
    { outcome: 'not_reproduced' },
    { recording: null },
  ])
    assert.equal(mapReproductionRecording(recordingInput(override)), null);
  const original = recordingInput().recording;
  for (const patch of [
    { status: 'missing' },
    { status: 'recording' },
    { status: 'degraded', rrwebArtifactId: null },
    { taskId: 'executor-1' },
    { startedAt: null },
    { endedAt: 'bad' },
    { endedAt: at(-1) },
  ])
    assert.equal(
      mapReproductionRecording(
        recordingInput({ recording: { ...original, ...patch } }),
      ),
      null,
    );
  assert.ok(
    mapReproductionRecording(
      recordingInput({ recording: { ...original, status: 'degraded' } }),
    ),
  );
});

test('anchors from another task or outside the recording are not fabricated', () => {
  const input = recordingInput();
  input.steps[0].taskId = 'executor-1';
  input.steps[1].finishedAt = at(70);
  const result = mapReproductionRecording(input);
  assert.deepEqual(result.steps, []);
  assert.equal(result.startedAt, at(0));
  assert.equal(result.endedAt, at(60));
});

test('the decision note is required for the model but never rejects a decision; long text is truncated', () => {
  // The model is told to annotate every decision (the activity list shows it)…
  assert.ok(DECISION_SCHEMA.required.includes('note'));
  // …and `note: null` is allowed so the gateway can fill a missing note rather
  // than repair or discard an otherwise valid decision (model-gateway
  // decision-note.test.mjs).
  assert.deepEqual(DECISION_SCHEMA.properties.note.type, ['string', 'null']);
  // No maxLength: an overlong note is truncated before persistence.
  assert.equal(DECISION_SCHEMA.properties.note.maxLength, undefined);
  assert.equal(cleanDecisionNote(undefined, []), null);
  assert.equal(cleanDecisionNote('', []), null);
  assert.equal(cleanDecisionNote({ note: 'bad' }, []), null);
  assert.equal(
    cleanDecisionNote('  先检查  错误提示\n再继续。 ', []),
    '先检查 错误提示 再继续。',
  );
  assert.equal(Array.from(cleanDecisionNote('字'.repeat(800), [])).length, 300);
});

test('saved credentials discard the entire note, including a match beyond the truncation boundary', () => {
  const saved = ['fixture-private-value'];
  for (const note of [
    'fixture-private-value',
    '尝试 fixture-private-value 后观察',
    '字'.repeat(800) + saved[0],
  ])
    assert.equal(cleanDecisionNote(note, saved), null);
  assert.equal(
    cleanDecisionNote('不包含保存值的目的说明。', saved),
    '不包含保存值的目的说明。',
  );
});

const blocked = {
  reportVersion: 2,
  status: 'blocked',
  blockerType: 'agent',
  blockedStep: 'detail_ok',
  blockerEvidence: '页面明确提示无权限，详情入口不可用。',
  unattemptedSteps: ['打开商品详情'],
  summary: '页面提示：用户名或密码错误，没能进入商品详情。',
  verified: [],
  gaps: ['账号 B 被拒绝，商品名称和价格未验证。'],
  criteria: [
    { criterionId: 'login_ok', result: 'failed', reason: '登录被拒' },
    { criterionId: 'detail_ok', result: 'unknown', reason: '没走到' },
  ],
  bug: null,
};

test('new agent report schema requires versioned output and explicit blocker evidence fields', () => {
  assert.deepEqual(AGENT_REPORT_SCHEMA.required, [
    'reportVersion',
    'status',
    'blockerType',
    'blockedStep',
    'blockerEvidence',
    'summary',
    'verified',
    'gaps',
    'criteria',
    'bug',
    'unattemptedSteps',
  ]);
  assert.equal(AGENT_REPORT_SCHEMA.properties.criteria.minItems, 1);
  assert.deepEqual(AGENT_REPORT_SCHEMA.properties.blockerType.enum, [
    'agent',
    'platform',
    'environment',
    'data',
    null,
  ]);
  assert.match(
    AGENT_REPORT_SCHEMA.properties.blockedStep.description,
    /blocked 时必填：blockedStep 必须逐字引用某个结果为 unknown\/failed 的冻结 criterion id 或 description/,
  );
  assert.match(
    AGENT_REPORT_SCHEMA.properties.blockerEvidence.description,
    /blocked 时必填：给出具体已执行尝试或页面观察到的阻断证据/,
  );
  assert.match(
    AGENT_REPORT_SCHEMA.properties.blockerType.description,
    /还有独立可安全完成的步骤.*平台预算和时间允许续做时选 agent.*勿将真实环境、数据或平台限制归为 agent/,
  );
  assert.match(
    AGENT_REPORT_SCHEMA.properties.unattemptedSteps.description,
    /尚未成功完成或验证.*已尝试但只读请求失败且尚未同范围重读成功.*不得列入已由后续成功动作.*也不得把写操作结果未知.*列为可重放步骤/,
  );
  assert.match(
    AGENT_REPORT_SCHEMA.properties.status.description,
    /依报告指令区分执行与复现.*明确阻断证据.*inconclusive/,
  );
  assert.match(CAPABILITY_VERDICT, /user_spec.*缺失.*failed.*issue_found/);
  assert.doesNotMatch(
    AGENT_REPORT_SCHEMA.properties.unattemptedSteps.description,
    /一次有限续做/,
  );
  assert.doesNotMatch(
    AGENT_REPORT_SCHEMA.properties.blockerType.description,
    /入口确实不存在/,
  );
  assert.match(AGENT_REPORT_SCHEMA.description, /不得建议提 Bug/);
  const validate = new Ajv({ strict: false }).compile(AGENT_REPORT_SCHEMA);
  assert.equal(
    validate({
      ...blocked,
      blockerType: null,
      blockedStep: null,
      blockerEvidence: null,
      status: 'passed',
      criteria: [
        { criterionId: 'login_ok', result: 'passed', reason: '已验证' },
        { criterionId: 'detail_ok', result: 'passed', reason: '已验证' },
      ],
    }),
    true,
    'non-blocked reports carry null blocker fields',
  );
  assert.equal(
    validate(blocked),
    true,
    'blocked report carries exact blocker evidence',
  );
});

test('an agent report becomes the verdict as submitted', () => {
  const report = parseAgentReport(blocked);
  assert.equal(report.status, 'blocked');
  // An unknown per-criterion result is kept as unknown, never as a pass.
  assert.deepEqual(
    report.criteria.map((item) => item.result),
    ['failed', 'unknown'],
  );
  const verdict = verdictFromReport(report);
  assert.equal(verdict.status, 'blocked');
  assert.equal(verdict.reasonCode, 'AGENT_BLOCKED');
  assert.equal(verdict.summary, blocked.summary);
  assert.ok(verdict.gaps.includes(blocked.gaps[0]));
  assert.ok(
    verdict.gaps.some((gap) => gap.includes(blocked.blockerEvidence)),
    'the final verdict retains explicit blocker evidence',
  );
  // A server-side reason code (for example a blocked sign-in) is kept.
  assert.equal(
    verdictFromReport(report, 'LOGIN_BLOCKED').reasonCode,
    'LOGIN_BLOCKED',
  );
});

test('blocked reports map environment, data, and platform limits to distinct stable reason codes', () => {
  const expected = new Map([
    ['agent', 'AGENT_BLOCKED'],
    ['environment', 'ENVIRONMENT_BLOCKED'],
    ['data', 'DATA_INSUFFICIENT'],
    ['platform', 'PLATFORM_LIMITATION'],
  ]);
  for (const [blockerType, reasonCode] of expected) {
    const report = parseAgentReport({ ...blocked, blockerType });
    assert.equal(report.blockerType, blockerType);
    assert.equal(verdictFromReport(report).status, 'blocked');
    assert.equal(verdictFromReport(report).reasonCode, reasonCode);
  }
  assert.equal(
    verdictFromReport(parseAgentReport({ ...blocked, blockerType: 'other' }))
      .reasonCode,
    'AGENT_INCONCLUSIVE',
    'an unknown model label plus missing evidence cannot be classified as agent inability',
  );
  assert.equal(
    verdictFromReport(
      parseAgentReport({ ...blocked, blockerType: 'environment' }),
      'ACTION_TIMEOUT',
    ).reasonCode,
    'ACTION_TIMEOUT',
    'trusted server-side reasons retain precedence over model classification',
  );
  assert.equal(
    verdictFromReport(
      parseAgentReport({ ...blocked, status: 'passed', blockerType: 'data' }),
    ).reasonCode,
    'AGENT_VERIFIED',
    'blocker classification does not override non-blocked report status',
  );
});

test('unversioned legacy reports remain readable, but unversioned blocker metadata is rejected', () => {
  const legacy = parseAgentReport({
    status: 'blocked',
    summary: '旧报告',
    verified: [],
    gaps: ['旧阻断'],
    criteria: [],
    bug: null,
  });
  assert.equal(legacy.status, 'blocked');
  assert.equal(legacy.reportVersion, undefined);
  assert.equal(verdictFromReport(legacy).reasonCode, 'AGENT_BLOCKED');
  const unversioned = parseAgentReport({
    ...blocked,
    reportVersion: undefined,
  });
  assert.equal(unversioned, null);
  assert.equal(
    parseAgentReport({ ...blocked, reportVersion: 1 }),
    null,
    'unknown report versions are not accepted',
  );
});

test('versioned blocked reports with missing blocker metadata downgrade to inconclusive', () => {
  for (const incomplete of [
    { blockerType: null, blockedStep: '步骤', blockerEvidence: '证据' },
    {
      blockerType: 'agent',
      blockedStep: '步骤',
      blockerEvidence: '证据',
      criteria: [],
    },
    { blockerType: 'environment', blockedStep: null, blockerEvidence: '证据' },
    { blockerType: 'data', blockedStep: '步骤', blockerEvidence: '' },
    {
      blockerType: 'environment',
      blockedStep: '步骤',
      blockerEvidence: '证据',
      gaps: [],
    },
    {
      blockerType: 'platform',
      blockedStep: '步骤',
      blockerEvidence: '证据',
      criteria: blocked.criteria.map((item) => ({ ...item, result: 'passed' })),
    },
  ]) {
    const report = parseAgentReport({ ...blocked, ...incomplete });
    assert.equal(report.status, 'inconclusive');
    const reasonCode =
      incomplete.blockerType === 'environment'
        ? 'ENVIRONMENT_BLOCKED'
        : incomplete.blockerType === 'data'
          ? 'DATA_INSUFFICIENT'
          : incomplete.blockerType === 'platform'
            ? 'PLATFORM_LIMITATION'
            : 'AGENT_INCONCLUSIVE';
    assert.equal(verdictFromReport(report).reasonCode, reasonCode);
    assert.ok(
      report.gaps.some((gap) => /缺少阻断类别、与冻结验收项/.test(gap)),
    );
  }
});

test('versioned blocked reports must match frozen criteria and identify an unfinished criterion', () => {
  const expectation = {
    criteria: [
      { id: 'login_ok', description: '登录成功并显示首页' },
      { id: 'detail_ok', description: '打开商品详情并显示价格' },
    ],
  };
  const valid = parseAgentReport(
    {
      ...blocked,
      blockedStep: '打开商品详情并显示价格',
    },
    expectation,
  );
  assert.equal(valid.status, 'blocked');
  // Naming the outline step instead of the criterion keeps the report as is.
  const outlineStep = parseAgentReport(
    { ...blocked, blockedStep: '点击商品名称进入详情' },
    expectation,
  );
  assert.equal(outlineStep.status, 'blocked');
  assert.equal(outlineStep.blockedStep, '点击商品名称进入详情');

  for (const malformed of [
    {
      ...blocked,
      criteria: [
        { criterionId: 'unrelated', result: 'unknown', reason: '缺少证据' },
      ],
    },
    {
      ...blocked,
      blockedStep: '登录成功并显示首页',
      criteria: [
        { criterionId: 'login_ok', result: 'passed', reason: '已登录' },
        { criterionId: 'detail_ok', result: 'unknown', reason: '没走到' },
      ],
    },
    {
      ...blocked,
      blockedStep: '打开商品详情并显示价格',
      criteria: blocked.criteria.map((item) => ({ ...item, result: 'passed' })),
    },
  ]) {
    const report = parseAgentReport(malformed, expectation);
    assert.equal(report.status, 'inconclusive');
    assert.equal(verdictFromReport(report).reasonCode, 'AGENT_INCONCLUSIVE');
  }
});

test('incomplete environment, data, and platform reports retain non-agent classification', () => {
  for (const [blockerType, reasonCode] of [
    ['environment', 'ENVIRONMENT_BLOCKED'],
    ['data', 'DATA_INSUFFICIENT'],
    ['platform', 'PLATFORM_LIMITATION'],
  ]) {
    const report = parseAgentReport({
      ...blocked,
      blockerType,
      blockerEvidence: '',
    });
    assert.equal(report.status, 'inconclusive');
    assert.equal(report.blockerType, blockerType);
    assert.equal(verdictFromReport(report).reasonCode, reasonCode);
  }
  const agentReport = parseAgentReport({
    ...blocked,
    blockerType: 'agent',
    blockerEvidence: '',
  });
  assert.equal(verdictFromReport(agentReport).reasonCode, 'AGENT_INCONCLUSIVE');
});

test('parser only retains pending steps verbatim from the frozen outline', () => {
  const outline = ['打开首页', '点击搜索', '查看结果'];
  const report = parseAgentReport(
    { ...blocked, unattemptedSteps: ['查看结果', '伪造的下一步', '查看结果'] },
    {
      outline,
      criteria: [
        { id: 'login_ok', description: '登录成功' },
        { id: 'detail_ok', description: '商品价格可见' },
      ],
    },
  );
  assert.deepEqual(report.unattemptedSteps, ['查看结果']);
  assert.deepEqual(
    parseAgentReport({ ...blocked, unattemptedSteps: [] }).unattemptedSteps,
    [],
  );
});

test('schema accepts a non-defect inconclusive report for an inapplicable inferred feature', () => {
  const validate = new Ajv({ strict: false }).compile(AGENT_REPORT_SCHEMA);
  const nonApplicable = {
    ...blocked,
    status: 'inconclusive',
    blockerType: null,
    blockedStep: null,
    blockerEvidence: null,
    unattemptedSteps: [],
    summary: '推测的导出入口未在已观察页面出现，用户未明确要求。',
    verified: ['不适用：该入口只是规划假设。'],
    gaps: ['未观察到导出入口；用户没有明确要求导出功能。'],
    bug: null,
  };
  assert.equal(validate(nonApplicable), true);
  const report = parseAgentReport(nonApplicable);
  assert.equal(report.status, 'inconclusive');
  assert.equal(verdictFromReport(report).status, 'inconclusive');
});

test('inconclusive reports support non-required inferred controls without creating a defect', () => {
  const validate = new Ajv({ strict: false }).compile(AGENT_REPORT_SCHEMA);
  const report = {
    ...blocked,
    status: 'inconclusive',
    blockerType: null,
    blockedStep: null,
    blockerEvidence: null,
    summary: '推测的导出入口未在已观察页面出现，用户未明确要求。',
    verified: ['不适用：该入口只是规划假设。'],
    gaps: ['未观察到导出入口；用户没有明确要求导出功能。'],
    unattemptedSteps: [],
    bug: null,
  };
  assert.equal(validate(report), true);
  const parsed = parseAgentReport(report);
  assert.equal(parsed.status, 'inconclusive');
  assert.equal(verdictFromReport(parsed).status, 'inconclusive');
  assert.equal(parsed.bug, null);
});

test('an issue report carries the bug the agent saw', () => {
  const report = parseAgentReport({
    ...blocked,
    status: 'issue_found',
    bug: { title: '购物车角标不更新', expected: '显示 1', actual: '仍为空' },
  });
  assert.equal(verdictFromReport(report).status, 'issue_found');
  assert.equal(report.bug.title, '购物车角标不更新');
  assert.equal(parseAgentReport({ ...blocked, bug: { title: '' } }).bug, null);
  // Older reports carry no steps; the finding then falls back to the plan.
  assert.equal(report.bug.steps, undefined);
});

test('the bug carries the minimal steps the agent took, bounded', () => {
  assert.deepEqual(AGENT_REPORT_SCHEMA.properties.bug.required, [
    'title',
    'expected',
    'actual',
    'steps',
  ]);
  const report = parseAgentReport({
    ...blocked,
    status: 'issue_found',
    bug: {
      title: '详情缺少漏洞编号',
      expected: '显示漏洞编号',
      actual: '为空',
      steps: [
        '打开供应链预警',
        ' ',
        '点击第 2 条的详情',
        ...Array(20).fill('x'.repeat(400)),
      ],
    },
  });
  assert.equal(report.bug.steps.length, 12);
  assert.deepEqual(report.bug.steps.slice(0, 2), [
    '打开供应链预警',
    '点击第 2 条的详情',
  ]);
  assert.equal(report.bug.steps[2].length, 300);
  assert.equal(
    parseAgentReport({
      ...blocked,
      status: 'issue_found',
      bug: { title: 't', expected: 'e', actual: 'a', steps: [] },
    }).bug.steps,
    undefined,
  );
});

test('a missing or malformed report is inconclusive, never passed', () => {
  for (const value of [null, 'passed', [], { status: 'ok' }, {}]) {
    assert.equal(parseAgentReport(value), null);
    assert.equal(
      verdictFromReport(parseAgentReport(value)).status,
      'inconclusive',
    );
  }
});

test('report text is bounded and cleaned', () => {
  const report = parseAgentReport({
    ...blocked,
    summary: `  多余\n\n空白 ${'很长'.repeat(2000)}`,
    gaps: Array.from({ length: 50 }, (_, i) => `缺口 ${i}`),
  });
  assert.ok(report.summary.startsWith('多余 空白'));
  assert.ok(report.summary.length <= 2000);
  assert.equal(report.gaps.length, 30);
});
