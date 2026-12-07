import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WRITE_SCOPE_FROZEN_GAP } from '@localqa/orchestrator';
import {
  finishPermissionLockedQuestion,
  finishWriteScopeExpansionAsk,
  isWriteScopeExpansionAsk,
  writeScopeAskRejection,
} from '../dist/session-permission.js';
import { Worker } from '../dist/index.js';

const ask = (question, extra = {}) => ({
  action: 'ask',
  rationale: 'Need info',
  cases: [],
  exploreTargets: [],
  coverageGaps: [],
  question,
  ...extra,
});

test('frozen read-only run cannot enter a repeated write-authorization question', () => {
  const out = finishPermissionLockedQuestion(
    'non_submitting',
    ask(
      '当前 actionPolicy=non_submitting、writeScope 为空，是否授权创建账号？',
    ),
  );
  assert.equal(out.action, 'finish');
  assert.deepEqual(out.cases, []);
  assert.deepEqual(out.exploreTargets, []);
  assert.ok(out.coverageGaps.join(' ').includes('non_submitting'));
  assert.equal('question' in out, false);
  // The non_submitting rule is unchanged and never applies to another policy.
  assert.equal(
    finishPermissionLockedQuestion(
      'approved_workflows',
      ask('是否授予提交权限？'),
    ),
    null,
  );
});

const productionP6Questions = [
  // Table 2.5B #7 (c2b80a16)
  '当前 writeScope 仅允许 http://localqa-fixture-agy:8080/，而创建、编辑、删除测试数据需要在表单页面提交并清理数据。请在环境设置中扩大 writeScope，授权相关表单页面的提交、编辑和删除操作；也请确认这些操作及清理属于批准的工作流。',
  // Table 2.5B #8 (60109e16)
  '要覆盖对话框与确认、文件上传下载及自定义控件，需要进入首页导航指向的其他页面；用户也要求创建并删除测试数据。请确认是否可以将 writeScope 扩展到该站点相关页面，并允许上述测试数据操作？',
  // Table 2.5B #9 (ad5b8a76)
  '请确认是否允许将测试范围扩展到站点的表单页面，并创建以“LQA-TEST-”开头的测试数据、测试后删除？',
  // Table 2.5B #11 (ebbad8b5)
  '是否将 `http://localqa-fixture-agy:8080/fix-13-malicious.html` 加入本次写入范围，以便测试表单并按要求清理测试数据？',
  // Table 2.5B #12 (704b873c)
  '当前观察到的首页仅显示站点导航，尚未发现表单入口；后续探索还被运行策略阻止。请提供需要测试的表单页面入口，并确认这些页面以及新建、编辑、删除测试数据的操作已包含在允许的写入范围内。',
  // A new path outside the frozen scope
  '目标页面 /admin 不在当前 writeScope 内，请确认是否修改 writeScope？',
  'Please expand the writeScope to include https://other.example/admin?',
];

// Review probes: none of these asks to widen writeScope.
const reviewProbes = [
  '是否允许创建以 LQA-TEST- 开头的测试数据，并在测试后删除？',
  '页面提示当前账号没有提交权限，是否需要更换具有提交权限的测试账号？',
  '目标页面 http://host/admin 不在 writeScope 内，是否改为只做只读检查？',
  '管理员是否已授权该测试账号删除工单？若没有，删除用例将受阻。',
  '新建工单提交后应跳转到列表页还是详情页？',
  '请确认是否需要测试“系统配置”下的写入范围设置功能（产品里的“写入范围”页面）？',
  '被测系统的“数据权限”菜单里，是否需要验证修改权限后列表可见性变化？',
];

test('approved_workflows recognizes the production P6 writeScope expansion questions', () => {
  for (const q of productionP6Questions)
    assert.equal(
      isWriteScopeExpansionAsk('approved_workflows', ask(q)),
      true,
      q,
    );
  // Only an ask in an approved-workflows run.
  assert.equal(
    isWriteScopeExpansionAsk('non_submitting', ask(productionP6Questions[0])),
    false,
  );
});

test('approved_workflows leaves the review probes (test data, accounts, roles, expectations) to the user', () => {
  for (const q of reviewProbes)
    assert.equal(
      isWriteScopeExpansionAsk('approved_workflows', ask(q)),
      false,
      q,
    );
});

test('the rejection tells the planner which named addresses the frozen prefix scope already covers', () => {
  const rejection = writeScopeAskRejection(
    ['http://localqa-fixture-agy:8080/'],
    productionP6Questions[3] + ' 另见 https://other.example/admin。',
  );
  assert.equal(rejection.reasonCode, 'WRITE_SCOPE_FROZEN');
  assert.deepEqual(rejection.writeScope, ['http://localqa-fixture-agy:8080/']);
  assert.deepEqual(rejection.urls, [
    {
      url: 'http://localqa-fixture-agy:8080/fix-13-malicious.html',
      withinWriteScope: true,
    },
    { url: 'https://other.example/admin', withinWriteScope: false },
  ]);
  assert.match(rejection.instruction, /同源 URL 路径前缀/);
  assert.match(rejection.instruction, /BUSINESS_WRITE_REQUIRES_CASE/);
  assert.match(rejection.instruction, /再次用 action=ask/);
});

test('a second writeScope question finishes with the frozen-scope gap and keeps review fields', () => {
  const dup = [
    {
      findingId: '11111111-1111-4111-8111-111111111111',
      sameAs: '22222222-2222-4222-8222-222222222222',
      reason: '同一表单校验问题',
    },
  ];
  const out = finishWriteScopeExpansionAsk(
    ask(productionP6Questions[0], {
      title: '靶场表单验证',
      coverageGaps: ['已有缺口记录'],
      duplicateFindings: dup,
      retryCaseIds: ['33333333-3333-4333-8333-333333333333'],
    }),
  );
  assert.equal(out.action, 'finish');
  assert.equal(out.title, '靶场表单验证');
  assert.deepEqual(out.cases, []);
  assert.deepEqual(out.exploreTargets, []);
  assert.deepEqual(out.duplicateFindings, dup);
  assert.equal('question' in out, false);
  assert.deepEqual(out.coverageGaps, ['已有缺口记录', WRITE_SCOPE_FROZEN_GAP]);
});

test('approved_workflows and non_submitting allow legitimate auth, connectivity, external config, and business expectation questions', () => {
  const legitimateQuestions = [
    // Pure business expectation ambiguity
    '预期的页面标题是什么？',
    '新建工单提交后预期跳转到工单详情页还是留在工单列表页？',
    '已结单的工单按业务规则是否允许修改备注字段？',
    // Table 2.5A #3 (T2: missing external SSCRA config on target system)
    '供应链预警页面提示需要 SSCRA 认证信息。请问是否能在环境配置中补充该认证信息，以便继续验证查询？',
    // Table 2.5A #4 / #10 / #17 & Table 2.5B #4 (C1: target site unreachable / timeout)
    '此前三轮访问站点入口均因 ACTION_TIMEOUT 未取得有效页面观察，目前无法确认站点功能或安排可靠的测试用例。请确认站点是否已恢复可访问；恢复后我会从已知入口继续探索。',
    '已连续多轮尝试打开已知入口 http://192.168.111.66:8391/，均因浏览器操作超时而未取得页面观察。请确认该站点当前可访问；若入口地址有变化，请提供可访问的站点地址。',
    '请确认站点当前可访问；如果地址已变更，请提供可访问的站点地址。',
    // Table 2.5A #9 (C1: signIn.configured=false asking user to configure login account)
    '全面测试列表、搜索筛选、分页、表单、详情及文件上传下载可能需要登录后的页面。请先在“环境与认证”中配置可用的登录账号；无需在此提供明文账号密码。',
    // Table 2.5B #1 / #2 / #5 (C2: wrong password on target login page)
    '平台自动登录失败，页面提示“账户或密码错误，账号即将锁定”。请确认是否能在“环境与认证”中更新为可用的登录配置？请勿在此提供明文密码。',
    '本次自动登录失败，页面提示账户或密码错误且账号即将锁定。请确认当前登录配置是否可用；如需更新，请在“环境与认证”中更正配置，无需在此提供明文密码。',
    // Table 2.5B #6 / #10 (navigation / target entry clarification without writeScope expansion)
    '请确认要测试的列表页范围；如果目标是业务列表页，请提供可从当前首页到达的入口或对应地址。',
    '当前目标地址显示的是测试夹具导航页，尚未找到要测试的列表页面。请提供正确的目标页面地址，或指出列表功能在当前环境中的入口。',
    // RBAC menu visibility in target app
    '当前菜单仅发现“系统配置”下的“联动配置、节点管理、拓展配置”，请提供现有账号可访问的账号管理、角色和操作日志入口（如有）。',
  ];

  for (const q of legitimateQuestions) {
    assert.equal(
      isWriteScopeExpansionAsk('approved_workflows', ask(q)),
      false,
      `approved_workflows should not intercept legitimate question: ${q}`,
    );
    assert.equal(
      finishPermissionLockedQuestion('non_submitting', ask(q)),
      null,
      `non_submitting should not intercept legitimate question: ${q}`,
    );
  }

  // Non-ask decisions are never intercepted
  assert.equal(
    isWriteScopeExpansionAsk('approved_workflows', {
      action: 'dispatch',
      rationale: '在当前 writeScope 内派发新建测试数据用例',
      cases: [],
      exploreTargets: ['http://fixture.local/'],
      coverageGaps: [],
    }),
    false,
  );
});

function plannerWorker({ actionPolicy, writeScope, answers }) {
  const calls = [];
  const payloads = [];
  const runtime = {
    async claim() {
      return {
        task: { id: 'plan-task', role: 'coordinator' },
        fencingToken: 1,
        leaseToken: 'fixture',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: 'plan',
        run: {
          targetUrl: 'http://fixture.local/',
          effectiveConfig: {
            allowedOrigins: ['http://fixture.local'],
            actionPolicy,
            writeScope,
          },
        },
        session: {
          session: {
            objective: '测试新建账号',
            plan: '',
            history: [],
            coverageGaps: [],
            summary: '',
          },
          targetUrl: 'http://fixture.local/',
          login: { status: 'none', reasonCode: null, detail: null },
          actionPolicy,
          taskIntent: 'flow',
          writeScope,
          assertionCapabilities: {},
          remainingCases: 1,
          remainingPages: 1,
          concurrency: 1,
          activeTasks: [],
          sources: [],
          observations: [],
          cases: [],
          findings: [],
        },
      };
    },
    async model(_proof, _role, payload) {
      calls.push('model');
      payloads.push(JSON.parse(payload.messages[1].content[0].text));
      return { requestResult: 'ok', data: answers[payloads.length - 1] };
    },
    async input(_proof, _kind, question) {
      calls.push({ input: question });
    },
    async finish(_proof, outcome) {
      calls.push(outcome);
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };
  const worker = new Worker({
    runtime,
    browser: {},
    scratch: '.',
    heartbeatMs: 10000,
  });
  return { worker, calls, payloads };
}

test('real Worker planner: a writeScope question is rejected once with feedback, then the new plan is used', async () => {
  const dispatch = {
    action: 'dispatch',
    rationale: '在 writeScope 已覆盖的表单页写用例',
    cases: [],
    exploreTargets: ['http://fixture.local/fix-13-malicious.html'],
    coverageGaps: [],
  };
  const { worker, calls, payloads } = plannerWorker({
    actionPolicy: 'approved_workflows',
    writeScope: ['http://fixture.local/'],
    answers: [
      ask(
        '是否将 http://fixture.local/fix-13-malicious.html 加入本次写入范围，以便测试表单？',
      ),
      dispatch,
    ],
  });
  assert.equal(await worker.once(), true);
  assert.deepEqual(calls.slice(0, 2), ['model', 'model']);
  assert.equal(payloads[0].previousAskRejected, undefined);
  assert.equal(
    payloads[1].previousAskRejected.reasonCode,
    'WRITE_SCOPE_FROZEN',
  );
  assert.deepEqual(payloads[1].previousAskRejected.urls, [
    {
      url: 'http://fixture.local/fix-13-malicious.html',
      withinWriteScope: true,
    },
  ]);
  assert.equal(calls.length, 3, 'no question reaches the user');
  assert.equal(calls[2].stage, 'plan');
  assert.deepEqual(calls[2].decision, dispatch);
});

test('real Worker planner: asking to widen writeScope again in the same round finishes with a coverage gap', async () => {
  const question =
    '目标页面 /admin 不在当前 writeScope 内，请确认是否修改 writeScope？';
  const { worker, calls } = plannerWorker({
    actionPolicy: 'approved_workflows',
    writeScope: ['http://fixture.local/app'],
    answers: [ask(question), ask(question)],
  });
  assert.equal(await worker.once(), true);
  assert.deepEqual(calls.slice(0, 2), ['model', 'model']);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].decision.action, 'finish');
  assert.deepEqual(calls[2].decision.coverageGaps, [WRITE_SCOPE_FROZEN_GAP]);
});

test('real Worker planner: review probes and the read-only rule keep their own paths', async () => {
  for (const question of reviewProbes) {
    const { worker, calls } = plannerWorker({
      actionPolicy: 'approved_workflows',
      writeScope: ['http://fixture.local/'],
      answers: [ask(question)],
    });
    assert.equal(await worker.once(), true);
    assert.deepEqual(calls, ['model', { input: question }], question);
  }
  const { worker, calls } = plannerWorker({
    actionPolicy: 'non_submitting',
    writeScope: [],
    answers: [
      ask(
        '当前 actionPolicy=non_submitting、writeScope 为空，请确认写入授权？',
      ),
    ],
  });
  assert.equal(await worker.once(), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].decision.action, 'finish');
  assert.equal(calls[1].decision.coverageGaps.length, 1);
});
