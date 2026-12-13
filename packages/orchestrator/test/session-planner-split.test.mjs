import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { taskKey } from '@localqa/domain';
import {
  KNOWN_PAGE_FACTS_MAX_BYTES,
  reviewSessionProposal,
} from '../dist/session-planning.js';
import { buildKnownPageFacts } from '../dist/session-agent.js';
import { retrySessionCases } from '../dist/session-retries.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

const entry = 'https://fixture.test/dashboard';
const context = {
  targetUrl: entry,
  allowedOrigins: ['https://fixture.test'],
  protectedOrigins: [],
  remainingCases: 4,
  remainingPages: 4,
  maxActionsPerCase: 7,
  sources: [],
  existingCases: [],
  exploredUrls: [],
};
const scoped = (page, title, ...actions) => ({
  ...candidate(title, entry),
  outline: [`【范围：${page}】`, ...actions],
  criteria: [
    {
      ...candidate().criteria[0],
      description: `${page}：${title}后展示对应的可见结果`,
    },
  ],
});

const snapshot = (displayUrl, nodes = [], overrides = {}) => ({
  snapshotId: randomUUID(),
  pageId: randomUUID(),
  frameIds: ['main'],
  displayUrl,
  title: '测试列表',
  responseStatus: 200,
  capturedAt: new Date().toISOString(),
  stateVersion: 1,
  viewport: { width: 1280, height: 720 },
  nodes: nodes.map((node, index) => ({
    nodeId: `n${index}`,
    frameId: 'main',
    role: 'statictext',
    name: '',
    text: '',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 10, height: 10 },
    ...node,
  })),
  screenshotRef: null,
  networkSummary: [],
  consoleSummary: [],
  truncated: false,
  redacted: true,
  ...overrides,
});

const pageFact = (overrides = {}) => ({
  pageKey: entry,
  title: '测试列表',
  observedAt: new Date().toISOString(),
  stateVersion: 2,
  stale: false,
  entryPointsObserved: [],
  observationTruncated: false,
  ...overrides,
});

const userSpecCandidate = (title, sourceQuote = '用户明确要求新增功能') => ({
  ...candidate(title, entry),
  criteria: [
    {
      ...candidate().criteria[0],
      sourceKind: 'user_spec',
      sourceRef: 'brief:explicit',
      sourceQuote,
      description: sourceQuote,
    },
  ],
});

test('planner context includes fresh history from the implicit previous run only', async () => {
  const { agent, client, run } = sessionFixture();
  const prior = randomUUID();
  const passed = sessionFixture().addCase('passed', {
    runId: prior,
    title: '查看列表',
    outline: [`Navigate ${entry}`],
  });
  const query = client.query.bind(client);
  const sources = [];
  client.query = async (sql, params) => {
    if (sql.includes('JOIN runs cur')) {
      assert.deepEqual(params.slice(0, 2), [run.projectId, run.id]);
      assert.equal(params[3] - params[2], 6 * 60 * 60 * 1000);
      return { rows: [{ id: prior }] };
    }
    if (params?.[1] === prior) {
      sources.push(sql);
      if (sql.includes('FROM page_snapshots')) {
        return {
          rows: [
            { document: snapshot(entry, [{ text: '共 1 条' }]) },
            {
              document: snapshot(`${entry}/old`, [], {
                capturedAt: new Date(Date.now() - 7 * 3600_000).toISOString(),
              }),
            },
          ],
        };
      }
      assert.match(sql, /'passed','issue_found'/);
      return { rows: [passed] };
    }
    return query(sql, params);
  };
  const context = await agent.context(client, run);
  const { knownPageFacts } = sessionModelContext(context);
  assert.equal(knownPageFacts.length, 1);
  assert.equal(knownPageFacts[0].listTotal, 1);
  assert.deepEqual(knownPageFacts[0].recentCoverage, {
    tested: 1,
    passed: ['查看列表'],
  });
  assert.equal(
    'knownPageFacts' in sessionModelContext(context, 'summarize'),
    false,
  );
  const large = {
    ...context,
    sources: Array.from({ length: 8 }, (_, i) => ({
      kind: 'user_spec',
      ref: `brief:${i}`,
      text: '字'.repeat(2000),
    })),
    knownPageFacts: Array.from({ length: 8 }, (_, i) => ({
      ...knownPageFacts[0],
      pageKey: `${entry}/${i}`,
    })),
  };
  assert.deepEqual(
    sessionModelContext(large).knownPageFacts,
    large.knownPageFacts.slice(0, 4),
  );
  assert.equal(
    'knownPageFacts' in sessionModelContext(large, 'summarize'),
    false,
  );
  assert.equal(sources.length, 2);
  assert.match(sources[0], /auth_session_id IS NULL[\s\S]*LIMIT 40/);
  assert.match(
    sources[1],
    /PARTITION BY[\s\S]*run_case_records[\s\S]*position <= 100/,
  );
});

test('coverage uses only fresh matching page verdicts and respects newer outcomes', () => {
  const f = sessionFixture();
  const now = Date.now();
  const ttl = 6 * 3600_000;
  const dated = (outcome, title, age, url = entry) => {
    const record = f.addCase(outcome, { title, outline: [`Navigate ${url}`] });
    if (record.verdict)
      record.verdict.createdAt = new Date(now - age).toISOString();
    return record;
  };
  const pages = [
    snapshot(entry),
    snapshot(`${entry}/empty`),
    snapshot(`${entry}/stale`, [], {
      capturedAt: new Date(now - ttl - 1).toISOString(),
    }),
  ];
  const facts = buildKnownPageFacts(
    pages,
    [
      dated('passed', '分页', 100),
      dated('passed', '排序', 200),
      dated('issue_found', '排序', 5),
      dated('passed', '分页', 10),
      dated('passed', '查看详情', ttl, `${entry}?ignored=hidden#ignored`),
      dated('inconclusive', '条件查询', 3),
      dated('blocked', '导出', 2),
      dated('passed', '过期', ttl + 1),
      dated('passed', '未来', -60_001),
      dated('passed', '跨域', 0, 'https://outside.test/dashboard'),
      dated('passed', '旧页面', 0, `${entry}/stale`),
      dated('not_run', '未执行', 0),
      f.addCase('passed', { title: '无入口', outline: ['只看页面'] }),
    ],
    context.allowedOrigins,
    entry,
    now,
  );
  const fact = facts.find((row) => row.pageKey === entry);
  assert.deepEqual(fact.recentCoverage, {
    tested: 7,
    passed: ['分页', '查看详情'],
  });
  assert.equal(fact.lastBlocked.title, '导出');
  for (const other of facts.filter((row) => row !== fact))
    assert.equal('recentCoverage' in other, false);
  assert.doesNotMatch(
    JSON.stringify(facts),
    /ignored|hidden|跨域|过期|未来|无入口/u,
  );
  assert.deepEqual(
    buildKnownPageFacts(
      [],
      [dated('passed', '分页', 0)],
      context.allowedOrigins,
      entry,
    ),
    [],
  );
});

test('coverage bounds multibyte labels and preserves the pages and blockers already in budget', () => {
  const f = sessionFixture();
  const pages = Array.from({ length: 10 }, (_, i) =>
    snapshot(`${entry}/${i}`, [], {
      capturedAt: new Date(Date.now() - i * 1000).toISOString(),
    }),
  );
  const make = (outcome, url, title) =>
    f.addCase(outcome, { title, outline: [`Navigate ${url}`] });
  const records = pages.flatMap(({ displayUrl }) =>
    Array.from({ length: 5 }, (_, i) =>
      make('passed', displayUrl, `${i}核对${'结果'.repeat(23)}`),
    ),
  );
  const build = (cases) =>
    buildKnownPageFacts(pages, cases, context.allowedOrigins, entry);
  const [one] = build(records.slice(0, 5));
  assert.equal(one.recentCoverage.passed.length, 3);
  assert.ok(
    one.recentCoverage.passed.every((text) => Array.from(text).length === 32),
  );
  const blocked = [make('blocked', pages[0].displayUrl, '新增')];
  const facts = build([...blocked, ...records]);
  const baseFact = ({ recentCoverage: _coverage, ...rest }) => rest;
  assert.deepEqual(facts.map(baseFact), build(blocked).map(baseFact));
  assert.equal(facts.length, 8);
  assert.ok(facts.every(({ recentCoverage }) => recentCoverage.tested >= 5));
  assert.ok(
    Buffer.byteLength(JSON.stringify(facts)) <= KNOWN_PAGE_FACTS_MAX_BYTES,
  );
  assert.ok(
    facts.some(({ recentCoverage }) => recentCoverage.passed.length < 3),
  );
});

test('coverage is advisory for named checks and does not change proposals without history', async () => {
  const f = sessionFixture();
  assert.equal(
    'knownPageFacts' in
      sessionModelContext(await f.agent.context(f.client, f.run)),
    false,
  );
  const title = '核对列表显示';
  const wanted = userSpecCandidate(title, title);
  const request = proposal({ cases: [wanted] });
  const base = {
    ...context,
    sources: [{ kind: 'user_spec', ref: 'brief:explicit', text: title }],
  };
  const reviewed = reviewSessionProposal(request, base);
  assert.equal(reviewed.cases.length, 1);
  assert.deepEqual(
    reviewSessionProposal(request, {
      ...base,
      knownPageFacts: [
        pageFact({ recentCoverage: { tested: 12, passed: [title] } }),
      ],
    }),
    reviewed,
  );
});

test('platform page facts derive bounded counts, current visible entries, and ignore stale entry observations', () => {
  const old = snapshot(
    entry,
    [{ role: 'button', name: '新增', text: '新增' }],
    {
      capturedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    },
  );
  const current = snapshot(entry, [{ role: 'paragraph', text: '共 0 条' }]);
  const truncated = snapshot('https://fixture.test/overview', [
    { role: 'paragraph', text: '暂无数据' },
    { role: 'paragraph', text: '共 25 条' },
  ]);
  const longBase = `https://fixture.test/${'a'.repeat(210)}`;
  const longPathFacts = buildKnownPageFacts(
    [snapshot(`${longBase}x`, [{ role: 'paragraph', text: '共 0 条' }])],
    [],
    ['https://fixture.test'],
  );
  assert.equal(
    longPathFacts.length,
    0,
    'overlong paths are not used as identities',
  );
  const facts = buildKnownPageFacts(
    [
      old,
      current,
      truncated,
      snapshot('https://fixture.test/users', [
        { role: 'paragraph', text: '共 5 条' },
        { role: 'paragraph', text: '每页 10 条' },
        { role: 'button', name: '新增', text: '新增' },
      ]),
      snapshot('https://fixture.test/addresses', [
        { role: 'button', name: 'Address', text: 'Address' },
      ]),
    ],
    [],
    ['https://fixture.test'],
  );
  assert.equal(facts.length, 4);
  const empty = facts.find((fact) => fact.pageKey === entry);
  assert.equal(empty.listTotal, 0);
  assert.deepEqual(empty.entryPointsObserved, []);
  const users = facts.find((fact) => fact.pageKey.endsWith('/users'));
  assert.equal(users.listTotal, 5);
  assert.equal(users.pageSize, 10);
  assert.equal(users.pageCount, 1);
  assert.deepEqual(users.entryPointsObserved, ['create']);
  const dashboard = facts.find((fact) => fact.pageKey.endsWith('/overview'));
  assert.equal(
    dashboard.listTotal,
    25,
    'an empty widget cannot override an explicit list count',
  );
  const address = facts.find((fact) => fact.pageKey.endsWith('/addresses'));
  assert.deepEqual(
    address.entryPointsObserved,
    [],
    'Address is not an Add action',
  );
  const history = sessionFixture();
  const blocked = history.addCase('blocked', {
    title: '新增编辑删除测试数据',
    outline: [`Navigate ${entry}`, '创建并删除测试记录'],
  });
  blocked.verdict.createdAt = new Date(
    Date.now() - 7 * 60 * 60 * 1000,
  ).toISOString();
  const freshPageFacts = buildKnownPageFacts(
    [current],
    [blocked],
    ['https://fixture.test'],
    entry,
  );
  assert.equal(
    freshPageFacts[0].lastBlocked,
    undefined,
    'blocked history also expires',
  );
});

test('known empty or single-page facts suppress sample, detail, and pagination work but allow an empty-state check', () => {
  const emptyFact = pageFact({ listTotal: 0, pageCount: 0 });
  for (const title of ['列表翻页与返回', '按样本查询漏洞详情']) {
    const reviewed = reviewSessionProposal(
      proposal({ cases: [candidate(title, entry, `验证${title}`)] }),
      { ...context, knownPageFacts: [emptyFact] },
    );
    assert.equal(reviewed.cases.length, 0);
    assert.match(reviewed.platformNotes.join('\n'), /0 条记录/u);
    assert.match(reviewed.coverageGaps.join('\n'), /未安排/u);
  }
  const emptyCheck = reviewSessionProposal(
    proposal({
      cases: [
        candidate(
          '空列表展示正常且查询控件可用',
          entry,
          '查看空态并核对查询控件',
        ),
      ],
    }),
    { ...context, knownPageFacts: [emptyFact] },
  );
  assert.equal(emptyCheck.cases.length, 1);

  const onePage = reviewSessionProposal(
    proposal({
      cases: [candidate('用户列表分页往返', entry, '翻到下一页并返回')],
    }),
    {
      ...context,
      knownPageFacts: [pageFact({ listTotal: 5, pageSize: 10, pageCount: 1 })],
    },
  );
  assert.equal(onePage.cases.length, 0);
  assert.match(onePage.coverageGaps.join('\n'), /只有 1 页/u);
  // One page of records still has records to open.
  const onePageDetail = reviewSessionProposal(
    proposal({
      cases: [candidate('用户详情核对', entry, '打开详情并核对字段')],
    }),
    {
      ...context,
      knownPageFacts: [pageFact({ listTotal: 5, pageSize: 10, pageCount: 1 })],
    },
  );
  assert.equal(onePageDetail.cases.length, 1);
  const explicitSource = {
    kind: 'user_spec',
    ref: 'brief:pagination',
    text: '用户明确要求分页测试',
  };
  const requestedPagination = candidate(
    '明确要求的分页测试',
    entry,
    '验证下一页',
  );
  requestedPagination.criteria[0] = {
    ...requestedPagination.criteria[0],
    sourceKind: 'user_spec',
    sourceRef: explicitSource.ref,
    sourceQuote: explicitSource.text,
  };
  const explicitPageCheck = reviewSessionProposal(
    proposal({ cases: [requestedPagination] }),
    { ...context, sources: [explicitSource], knownPageFacts: [emptyFact] },
  );
  assert.equal(explicitPageCheck.cases.length, 1);
});

test('unseen create/export entries permit one existence check, preserve user-requested work, and honor expiry', () => {
  const fact = pageFact({ listTotal: 12 });
  const fullCrud = candidate(
    '新增编辑删除测试数据',
    entry,
    '创建、编辑并删除测试记录',
  );
  const confirm = {
    ...candidate('确认新增入口是否存在', entry, '检查新增入口'),
    criteria: [
      {
        ...candidate().criteria[0],
        description: '核对新增入口是否存在',
      },
    ],
  };
  const allowed = reviewSessionProposal(proposal({ cases: [confirm] }), {
    ...context,
    knownPageFacts: [fact],
  });
  assert.equal(allowed.cases.length, 1);
  const duplicated = reviewSessionProposal(
    proposal({ cases: [confirm, confirm] }),
    { ...context, knownPageFacts: [fact] },
  );
  assert.equal(duplicated.cases.length, 1);
  assert.match(duplicated.coverageGaps.join('\n'), /已安排过入口确认/u);
  const crossRound = reviewSessionProposal(
    proposal({
      cases: [candidate('再次确认新增入口', entry, '核对新增入口是否存在')],
    }),
    {
      ...context,
      existingCases: [{ ...confirm, entryUrl: entry }],
      knownPageFacts: [fact],
    },
  );
  assert.equal(
    crossRound.cases.length,
    0,
    'a prior round already used the page-level confirmation',
  );
  const deceptiveConfirmation = {
    ...confirm,
    outline: ['确认新增入口', '填写名称并点击保存'],
  };
  const unsafeCheck = reviewSessionProposal(
    proposal({ cases: [deceptiveConfirmation] }),
    { ...context, knownPageFacts: [fact] },
  );
  assert.equal(
    unsafeCheck.cases.length,
    0,
    'existence checks must not submit data',
  );

  const createAndExport = candidate(
    '新增后导出记录',
    entry,
    '创建测试记录后导出文件',
  );
  const oneEntryObserved = reviewSessionProposal(
    proposal({ cases: [createAndExport] }),
    {
      ...context,
      knownPageFacts: [pageFact({ entryPointsObserved: ['create'] })],
    },
  );
  assert.equal(
    oneEntryObserved.cases.length,
    0,
    'every required entry type needs positive observation',
  );

  const blocked = reviewSessionProposal(proposal({ cases: [fullCrud] }), {
    ...context,
    knownPageFacts: [fact],
  });
  assert.equal(blocked.cases.length, 0);
  assert.match(blocked.platformNotes.join('\n'), /未发现该类入口/u);
  assert.equal(
    reviewSessionProposal(proposal({ cases: [fullCrud] }), context).cases
      .length,
    1,
    'absence of known facts preserves current behavior',
  );
  const blockedExport = reviewSessionProposal(
    proposal({
      cases: [candidate('导出当前列表', entry, '点击导出并下载文件')],
    }),
    { ...context, knownPageFacts: [fact] },
  );
  assert.equal(blockedExport.cases.length, 0);
  assert.match(blockedExport.coverageGaps.join('\n'), /导出/u);
  const observedAfterBlock = reviewSessionProposal(
    proposal({ cases: [fullCrud] }),
    {
      ...context,
      knownPageFacts: [
        pageFact({
          listTotal: 12,
          entryPointsObserved: ['create'],
          lastBlocked: {
            title: fullCrud.title,
            reasonCode: 'DATA_INSUFFICIENT',
            at: new Date().toISOString(),
            entryPoint: 'create',
          },
        }),
      ],
    },
  );
  assert.equal(observedAfterBlock.cases.length, 1);
  const explicitSource = {
    kind: 'user_spec',
    ref: 'brief:explicit',
    text: '用户明确要求新增功能',
  };
  const explicit = reviewSessionProposal(
    proposal({ cases: [userSpecCandidate('指定页面新增功能测试')] }),
    { ...context, sources: [explicitSource], knownPageFacts: [fact] },
  );
  assert.equal(explicit.cases.length, 1);
  const genericSource = {
    kind: 'user_spec',
    ref: 'brief:generic',
    text: '用户希望测试该页面',
  };
  const genericTitleDoesNotOverride = reviewSessionProposal(
    proposal({
      cases: [userSpecCandidate('指定页面新增功能测试', '用户希望测试该页面')],
    }),
    { ...context, sources: [genericSource], knownPageFacts: [fact] },
  );
  assert.equal(genericTitleDoesNotOverride.cases.length, 0);
  const forgedExplicit = reviewSessionProposal(
    proposal({
      cases: [userSpecCandidate('指定页面新增功能测试', '用户要求导出功能')],
    }),
    { ...context, sources: [explicitSource], knownPageFacts: [fact] },
  );
  assert.equal(forgedExplicit.cases.length, 0);
  const truncated = reviewSessionProposal(proposal({ cases: [fullCrud] }), {
    ...context,
    knownPageFacts: [pageFact({ observationTruncated: true })],
  });
  assert.equal(truncated.cases.length, 0);
  const stale = reviewSessionProposal(proposal({ cases: [fullCrud] }), {
    ...context,
    knownPageFacts: [pageFact({ stale: true })],
  });
  assert.equal(stale.cases.length, 1);
  const noHistory = reviewSessionProposal(
    proposal({ cases: [fullCrud] }),
    context,
  );
  assert.equal(noHistory.cases.length, 1);
});

test('known facts are absent when the platform has no history and preserved through planner projection when present', () => {
  const fixture = sessionFixture();
  const base = sessionModelContext({
    ...context,
    session: fixture.state.session,
    observations: [],
    signIn: {
      configured: false,
      profileName: null,
      sharingPolicy: null,
      succeeded: 0,
      failed: 0,
      lastFailure: null,
      blockedNonCredential: 0,
      breakerOpen: false,
      lastNonCredentialFailure: null,
    },
    assertionCapabilities: {
      structuredOutput: true,
      nativeTools: false,
      imageInput: false,
    },
    concurrency: 1,
    actionPolicy: 'non_submitting',
    taskIntent: 'flow',
    writeScope: [],
    activeTasks: [],
    pendingExploreTargets: [],
    caseRetries: {},
    findings: [],
    cases: [],
    knownPageFacts: [pageFact({ listTotal: 0 })],
  });
  assert.equal(base.knownPageFacts[0].listTotal, 0);
  assert.equal(base.knownPageFacts.length, 1);
  const withoutHistory = { ...base };
  delete withoutHistory.knownPageFacts;
  assert.equal('knownPageFacts' in withoutHistory, false);
});

test('a combined multi-module proposal is rejected independently; split siblings retain their exact steps and criteria', async () => {
  const users = scoped(
    '用户管理',
    '用户列表查询',
    '展开系统配置',
    '进入用户管理',
    '填写用户名',
    '点击查询',
    '观察匹配结果',
  );
  const logs = scoped(
    '操作日志',
    '操作日志详情',
    '展开系统配置',
    '进入操作日志',
    '点击详情',
    '返回日志列表',
  );
  const combined = {
    ...users,
    title: '系统配置用户与日志只读检查',
    outline: [...users.outline, ...logs.outline],
  };
  const fixture = sessionFixture();
  fixture.run.effectiveConfig.budget.maxActionsPerCase = 7;
  await fixture.agent.applyPlan(
    fixture.client,
    fixture.run,
    fixture.manager,
    proposal({ cases: [combined, users, logs] }),
  );
  const definitions = [...fixture.state.cases.values()];
  assert.deepEqual(
    definitions.map((record) => record.title),
    [users.title, logs.title],
  );
  for (const [index, split] of [users, logs].entries()) {
    assert.deepEqual(definitions[index].outline, [
      `Navigate ${entry}`,
      ...split.outline.slice(1),
    ]);
    assert.equal(
      definitions[index].criteria[0].description,
      split.criteria[0].description,
    );
  }
  assert.equal(fixture.state.enqueued.length, 2);
  assert.match(
    fixture.state.session.coverageGaps.join('\n'),
    /系统配置用户与日志.*多个目标页面\/模块/,
  );
});

test('one case fits at the exact estimated cap; compound and multiline actions above it request a split', () => {
  const candidate = scoped(
    '报告管理',
    '查询报告',
    '打开报告管理',
    '输入报告标题',
    '点击查询',
  );
  const review = (cases, maxActionsPerCase) =>
    reviewSessionProposal(proposal({ cases }), {
      ...context,
      maxActionsPerCase,
    });
  assert.equal(
    review([candidate], 5).cases.length,
    1,
    '3 actions + 2 platform observations',
  );
  for (const outline of [
    candidate.outline,
    ['【范围：报告管理】', '打开报告管理；输入报告标题；点击查询'],
    ['【范围：报告管理】\n打开报告管理\n输入报告标题\n点击查询'],
  ]) {
    const reviewed = review([{ ...candidate, outline }], 4);
    assert.equal(reviewed.cases.length, 0);
    assert.match(reviewed.platformNotes.join('\n'), /估算 5 步.*上限 4.*拆成/);
  }
  const reviewed = review(
    [{ ...candidate, outline: [candidate.outline[0]] }],
    5,
  );
  assert.equal(reviewed.cases.length, 0);
  assert.match(reviewed.platformNotes[0], /缺少可执行步骤/);
});

test('an all-over-budget proposal is not dispatched by applyPlan; the next round has the reason and can submit smaller work', async () => {
  const fx = sessionFixture();
  fx.run.effectiveConfig.budget.maxActionsPerCase = 4;
  const oversize = scoped(
    '报告管理',
    '报告查询与筛选'.padEnd(195, '详'),
    '打开菜单',
    '输入标题',
    '点击查询',
  );
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ cases: [oversize] }),
  );
  assert.equal(fx.state.cases.size, 0);
  assert.equal(fx.state.enqueued.length, 0);
  assert.equal(fx.state.session.lastPlanFailure.reasonCode, 'EMPTY_DISPATCH');
  const plannerContext = sessionModelContext(
    await fx.agent.context(fx.client, fx.run),
  );
  assert.match(
    plannerContext.previousPlanRejected.dispatchNotes.join('\n'),
    /报告查询与筛选.*估算 5 步.*上限 4.*拆成/,
  );
  const small = scoped('报告管理', '报告列表展示', '打开菜单');
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ cases: [small] }),
  );
  assert.deepEqual(
    [...fx.state.cases.values()].map(({ title }) => title),
    [small.title],
  );
  assert.equal(fx.state.enqueued.length, 1);
});

test('legacy and scoped list-detail navigation are one flow; explicit multiple scope markers are refused', () => {
  const destinations = scoped(
    '报告管理',
    '报告详情',
    `Navigate ${entry}`,
    'Navigate https://fixture.test/reports',
    'Navigate https://fixture.test/reports/view/42',
    'Navigate https://fixture.test/reports',
  );
  const review = (outline) =>
    reviewSessionProposal(
      proposal({ cases: [{ ...destinations, outline }] }),
      context,
    );
  assert.equal(review(destinations.outline).cases.length, 1);
  assert.equal(review(destinations.outline.slice(1)).cases.length, 1);
  for (const first of [
    '【范围：报告管理】【范围：数据检索】',
    '【范围：报告管理、数据检索】',
  ]) {
    const rejected = review([first, '打开业务菜单']);
    assert.equal(rejected.cases.length, 0);
    assert.match(rejected.platformNotes[0], /范围|多个目标/);
  }
});

test('budget parsing preserves actual multiline content and ignores separators in quoted input', async () => {
  const fx = sessionFixture();
  fx.run.effectiveConfig.budget.maxActionsPerCase = 3;
  const exact = '在说明框输入以下原文：\n【范围：财务】\n\n仅供审核';
  const multiline = scoped('报告管理', '输入说明原文', exact);
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ cases: [multiline] }),
  );
  assert.deepEqual([...fx.state.cases.values()][0].outline, [
    `Navigate ${entry}`,
    exact,
  ]);
  for (const value of [
    '“Alpha;Beta;Gamma”',
    '「Alpha；Beta。Gamma」',
    '"Alpha;Beta;Gamma"',
  ]) {
    const input = scoped('报告管理', '输入字面分隔符', `在名称中输入${value}`);
    const reviewed = reviewSessionProposal(proposal({ cases: [input] }), {
      ...context,
      maxActionsPerCase: 3,
    });
    assert.deepEqual(reviewed.cases[0].outline, input.outline.slice(1));
  }
});

test('observation-only cases reserve a cold-entry refresh, and cannot discount real actions', async () => {
  const fx = sessionFixture();
  fx.run.effectiveConfig.budget.maxActionsPerCase = 3;
  const visible = scoped('导航栏', '入口可见导航栏', '【仅首末观察】');
  const visibleWithNoRefreshRoom = reviewSessionProposal(
    proposal({ cases: [visible] }),
    {
      ...context,
      maxActionsPerCase: 2,
    },
  );
  assert.equal(visibleWithNoRefreshRoom.cases.length, 0);
  assert.match(
    visibleWithNoRefreshRoom.platformNotes[0],
    /冷页面补观察.*3 步.*上限 2/,
  );
  const click = scoped(
    '导航栏',
    '点击导航栏',
    '点击第一个菜单',
    '观察导航栏状态',
  );
  const mixed = scoped(
    '导航栏',
    '入口可见并点击',
    '【仅首末观察】',
    '点击第一个菜单',
  );
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ cases: [visible, click, mixed] }),
  );
  const definitions = [...fx.state.cases.values()];
  assert.deepEqual(
    definitions.map(({ title }) => title),
    [visible.title],
  );
  assert.equal(definitions[0].outline.length, 2);
  assert.match(definitions[0].outline[1], /结案观察.*直接返回 done=true/);
  assert.equal(fx.state.enqueued.length, 1);
  assert.match(
    fx.state.session.coverageGaps.join('\n'),
    /点击导航栏.*动作上限 3/,
  );
  assert.match(
    fx.state.session.coverageGaps.join('\n'),
    /入口可见并点击.*首末观察/,
  );
});

test('case fingerprints retain real first-step navigation and align with stored cases across rounds', async () => {
  const fx = sessionFixture();
  const open = (page, title, path) => ({
    ...scoped(page, title, `Navigate https://fixture.test/${path}`),
    criteria: candidate().criteria,
  });
  const users = open('用户管理', '用户管理标题', 'users');
  const logs = open('操作日志', '操作日志标题', 'logs');
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ cases: [users, logs] }),
  );
  assert.deepEqual(
    [...fx.state.cases.values()].map(({ title }) => title),
    [users.title, logs.title],
  );
  const renamed = { ...users, title: '新标题（同一流程）' };
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ cases: [renamed] }),
  );
  assert.equal(fx.state.cases.size, 2);
  assert.match(
    fx.state.session.coverageGaps.join('\n'),
    /重复用例已跳过（精确指纹）.*新标题/,
  );
});

test('a shortage of case slots does not merge checks, and a full stored outline leaves room for the entry', () => {
  const search = scoped('数据检索', '条件检索', '打开数据检索', '点击查询');
  const report = scoped('报告管理', '报告下载', '打开报告管理', '点击下载');
  const reviewed = reviewSessionProposal(
    proposal({ cases: [search, report] }),
    { ...context, remainingCases: 1 },
  );
  assert.deepEqual(
    reviewed.cases.map((record) => record.title),
    [search.title],
  );
  assert.match(reviewed.platformNotes[0], /用例预算不足.*报告下载/);
  const large = reviewSessionProposal(
    proposal({ cases: [{ ...report, outline: Array(30).fill('点击下一页') }] }),
    { ...context, maxActionsPerCase: 100 },
  );
  assert.equal(large.cases.length, 0);
  assert.match(large.platformNotes[0], /加入入口后超出用例契约上限/);
});

test('compaction retains recent budget refusals and unfinished criterion IDs/states without claim prose', async (t) => {
  const fx = retryFixture(t);
  for (let i = 0; i < 25; i++) {
    const record = caseAtCap(fx, {
      outline: Array(12).fill('操作详情和翻页'.repeat(24)),
    });
    fx.add(record, {
      criteria: [
        unresolved(
          record.definition.criteria[0].id,
          '需要准备报告数据'.repeat(12),
        ),
      ],
    });
    const verdict = fx.state.attempts.at(-1).verdict;
    verdict.summary = '已经开始检查但尚未闭环'.repeat(55);
    verdict.gaps = Array(6).fill('没有报告可继续检查'.repeat(18));
  }
  const reason =
    '用例未派发「报告查询」：按大纲估算 5 步（含首末观察），超过单用例动作上限 4；请拆成独立小用例。';
  fx.state.session.invalidPlanStreak = 1;
  fx.state.session.lastPlanFailure = {
    reasonCode: 'EMPTY_DISPATCH',
    schemaErrors: [],
  };
  fx.state.session.coverageGaps = [
    reason,
    ...Array(12).fill('其他历史覆盖缺口'),
  ];
  const model = sessionModelContext(await fx.agent.context(fx.client, fx.run));
  assert.equal(model.cases.length, 25);
  assert.equal(model.cases[0].report.reasonCode, 'AGENT_BLOCKED');
  assert.deepEqual(model.cases[0].results, [
    { criterionId: 'detail_visible', result: 'unknown' },
  ]);
  assert.deepEqual(model.previousPlanRejected.dispatchNotes, [reason]);
  assert.match(
    model.previousPlanRejected.instruction,
    /previousPlanRejected\.dispatchNotes/,
  );
});

const unresolved = (criterionId, reason = '尚未验证') => ({
  criterionId,
  result: 'unknown',
  reason,
  evidenceRefs: [],
});
const cap = { maxActions: 4, actionsUsed: 4 };
const caseAtCap = (fx, patch = {}) =>
  fx.addCase('not_run', {
    outline: [
      `Navigate ${entry}`,
      'Navigate https://fixture.test/reports',
      'Navigate https://fixture.test/reports/view/42',
      'Navigate https://fixture.test/reports/history',
    ],
    ...patch,
  });

/** Run the production SELECT against SQLite, only adapting JSONB type names.
 * Service writes still go through the suite's ordinary SQL-aware fixture. */
function retryFixture(t) {
  const fixture = sessionFixture();
  fixture.run.effectiveConfig.budget.maxActionsPerCase = cap.maxActions;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE jobs(id,project_id,run_id,case_id,role,document,result,status,attempt,unique_key,fencing_token);
    CREATE TABLE case_attempts(id,project_id,run_id,case_id,task_id,context_id,started_at,status,attempt_number INTEGER);
    CREATE TABLE verdicts(id,project_id,case_id,attempt_id,document,valid INTEGER,fencing_token);
    CREATE TABLE verdict_invalidations(project_id,verdict_id);
  `);
  db.function('jsonb_typeof', (json) => {
    if (json === null) return null;
    const value = JSON.parse(json);
    return value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : typeof value;
  });
  const baseQuery = fixture.client.query.bind(fixture.client);
  const reads = [];
  fixture.client.query = async (sql, args) => {
    if (!sql.startsWith('SELECT a.id AS attempt_id'))
      return baseQuery(sql, args);
    assert.doesNotMatch(
      sql,
      /FOR UPDATE/i,
      'does not lock child jobs after the run',
    );
    assert.ok(
      fixture.state.queries.some(
        ({ sql }) =>
          sql.includes('SELECT id FROM runs') && sql.includes('FOR UPDATE'),
      ),
    );
    reads.push(args);
    const rows = db
      .prepare(sql)
      .all(
        Object.fromEntries(
          args.map((value, index) => [`$${index + 1}`, value]),
        ),
      )
      .map((row) => ({
        ...row,
        verdict: row.verdict && JSON.parse(row.verdict),
        action_limit: row.action_limit && JSON.parse(row.action_limit),
      }));
    return { rows, rowCount: rows.length };
  };
  const add = (
    record,
    {
      job = null,
      stage = 'execute',
      role = 'executor',
      jobNumber,
      number,
      contextVersion = fixture.run.contextVersion,
      status = 'completed',
      outcome = 'blocked',
      code = 'AGENT_BLOCKED',
      criteria,
      valid = true,
      invalidated = false,
      foreignRun = false,
      mismatchedContext = false,
      differentFence = false,
      actionLimit = null,
      grantDenials,
      startedAt = '2026-01-01T00:00:00Z',
    } = {},
  ) => {
    const definition = record.definition;
    if (!job) {
      const nextNumber =
        Math.max(
          0,
          ...[...fixture.state.jobs.values()]
            .filter((row) => row.case_id === definition.id)
            .map((row) => row.attempt),
        ) + 1;
      job = fixture.addJob(definition.id, {
        role,
        stage,
        attempt: jobNumber ?? nextNumber,
        result: {
          oracle: 'agent_report',
          agentReport: { status: 'blocked' },
          contextId: randomUUID(),
          ...(actionLimit ? { caseActionLimit: actionLimit } : {}),
          ...(grantDenials ? { grantDenials } : {}),
        },
      });
      job.unique_key = taskKey(
        fixture.run.id,
        role,
        `${stage}:${definition.id}:v${definition.version}`,
        job.attempt,
        contextVersion,
      );
      db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        job.id,
        job.project_id,
        job.run_id,
        job.case_id,
        job.role,
        JSON.stringify(job.document),
        JSON.stringify(job.result),
        job.status,
        job.attempt,
        job.unique_key,
        job.fencing_token,
      );
    }
    const attempt = fixture.addAttempt(definition, {
      job,
      outcome,
      number,
      valid: valid && !invalidated,
    });
    db.prepare('INSERT INTO case_attempts VALUES (?,?,?,?,?,?,?,?,?)').run(
      attempt.id,
      fixture.run.projectId,
      foreignRun ? randomUUID() : fixture.run.id,
      definition.id,
      job.id,
      mismatchedContext ? randomUUID() : job.result.contextId,
      startedAt,
      status,
      attempt.number,
    );
    if (attempt.verdict) {
      attempt.verdict.reasonCode = code;
      attempt.verdict.criterionResults = criteria ?? [
        unresolved(definition.criteria[0].id),
      ];
      db.prepare('INSERT INTO verdicts VALUES (?,?,?,?,?,?,?)').run(
        attempt.verdict.id,
        fixture.run.projectId,
        definition.id,
        attempt.id,
        JSON.stringify(attempt.verdict),
        Number(valid),
        differentFence ? '2' : job.fencing_token,
      );
      if (invalidated)
        db.prepare('INSERT INTO verdict_invalidations VALUES (?,?)').run(
          fixture.run.projectId,
          attempt.verdict.id,
        );
    }
    return job;
  };
  const retry = (...records) =>
    retrySessionCases(
      fixture.client,
      fixture.coordinator,
      fixture.run,
      records.map(({ definition }) => fixture.currentCase(definition)),
      records.map(({ definition }) => definition.id),
    );
  return { ...fixture, add, retry, reads };
}

test('repeated exhaustion at the unchanged case cap stops the over-budget case but not an unrelated retry', async (t) => {
  const fx = retryFixture(t);
  const blocked = caseAtCap(fx);
  const other = fx.addCase('not_run');
  fx.add(blocked, { actionLimit: { ...cap, actionsUsed: cap.maxActions - 1 } });
  fx.add(blocked, { actionLimit: cap });
  fx.add(other);
  const result = await fx.retry(blocked, other);
  assert.deepEqual(result.caseIds, [other.definition.id]);
  assert.match(
    result.notes[0],
    /CASE_ACTION_LIMIT.*同一验收项（detail_visible）.*拆出.*覆盖缺口/,
  );
  assert.deepEqual(fx.reads, [
    [fx.run.projectId, fx.run.id, blocked.definition.id],
  ]);
  assert.equal(fx.state.enqueued.length, 1);
});

test('environment, data, and platform blockers are not misdiagnosed as repeated agent action-cap failures', async (t) => {
  for (const code of [
    'ENVIRONMENT_BLOCKED',
    'DATA_INSUFFICIENT',
    'PLATFORM_LIMITATION',
  ]) {
    await t.test(code, async (t) => {
      const fx = retryFixture(t);
      const blocked = caseAtCap(fx);
      fx.add(blocked, {
        actionLimit: { ...cap, actionsUsed: cap.maxActions - 1 },
        code,
      });
      fx.add(blocked, { actionLimit: cap, code });
      const result = await fx.retry(blocked);
      assert.deepEqual(result.caseIds, [blocked.definition.id]);
      assert.doesNotMatch(result.notes.join('\n'), /CASE_ACTION_LIMIT/);
    });
  }
});

test('changed code, frozen criterion, visible progress or allowance removes the repeat veto', async (t) => {
  for (const variant of [
    'new-code',
    'different-criterion',
    'progress',
    'different-cap',
    'not-exhausted',
    'in-budget',
  ]) {
    await t.test(variant, async (t) => {
      const fx = retryFixture(t);
      const a = {
        id: 'query',
        kind: 'semantic',
        description: '查询',
        sourceKind: 'inferred',
        sourceRef: 'test:owned',
      };
      const b = { ...a, id: 'details', description: '详情' };
      const record = caseAtCap(fx, {
        criteria: [a, b],
        ...(variant === 'in-budget'
          ? {
              outline: [
                `Navigate ${entry}`,
                'Navigate https://fixture.test/reports',
                'Navigate https://fixture.test/reports/view/42',
              ],
            }
          : {}),
      });
      const passed = (id) => ({ ...unresolved(id), result: 'passed' });
      fx.add(record, {
        actionLimit: cap,
        criteria: [unresolved(a.id), passed(b.id)],
      });
      fx.add(record, {
        actionLimit:
          variant === 'different-cap'
            ? { maxActions: 3, actionsUsed: 3 }
            : variant === 'not-exhausted'
              ? { ...cap, actionsUsed: 2 }
              : cap,
        ...(variant === 'new-code' ? { code: 'MODEL_TIMEOUT' } : {}),
        criteria: [
          variant === 'progress' || variant === 'different-criterion'
            ? passed(a.id)
            : unresolved(a.id),
          variant === 'different-criterion' ? unresolved(b.id) : passed(b.id),
        ],
      });
      assert.deepEqual((await fx.retry(record)).caseIds, [
        record.definition.id,
      ]);
    });
  }
});

test('a conditional path can fit after data changes despite two genuine cap markers', async (t) => {
  const fx = retryFixture(t);
  const record = fx.addCase('not_run', {
    outline: [
      `Navigate ${entry}`,
      '点击查询',
      '有报告则打开报告详情',
      '若没有报告，改用时间筛选；点击重新查询',
    ],
  });
  fx.add(record, { actionLimit: cap });
  fx.add(record, { actionLimit: cap });
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({
      rationale:
        '已有可用报告，原案直接查询后打开详情，不需要空列表的备用筛选。',
      retryCaseIds: [record.definition.id],
    }),
  );
  assert.ok(
    fx.state.enqueued.some((job) => job.case_id === record.definition.id),
  );
  assert.equal(
    fx.reads.length,
    0,
    'conditional prose cannot establish a fixed lower bound',
  );
});

test('identical dynamic blockers and generic reasons do not become a permanent veto from history', async (t) => {
  const fx = retryFixture(t);
  for (const reason of [
    '本次没有执行此项',
    '报告管理没有可打开的报告',
    '用户查询输入框的回车被只读策略拒绝',
  ]) {
    const record = caseAtCap(fx);
    for (let i = 0; i < 2; i++)
      fx.add(record, {
        criteria: [unresolved(record.definition.criteria[0].id, reason)],
        grantDenials: [
          {
            tool: 'press',
            reasonCode: 'OUT_OF_SCOPE_MUTATION',
            role: 'textbox',
            name: '查询',
          },
        ],
      });
    await fx.agent.applyPlan(
      fx.client,
      fx.run,
      fx.manager,
      proposal({
        rationale: '同一运行的测试数据已补齐，重新验证该案。',
        retryCaseIds: [record.definition.id],
      }),
    );
    assert.ok(
      fx.state.enqueued.some((job) => job.case_id === record.definition.id),
    );
  }
});

test('only adjacent real execute judgments establish a repeated point; ambiguity or context change is not evidence', async (t) => {
  for (const variant of [
    'intermittent',
    'empty',
    'invalidated',
    'context-change',
    'different-fence',
    'mismatched-browser-context',
    'same-job',
    'recover-middle',
    'recover-latest',
  ]) {
    await t.test(variant, async (t) => {
      const fx = retryFixture(t);
      const record = caseAtCap(fx);
      const old = fx.add(record, {
        actionLimit: cap,
        ...(variant === 'context-change' ? { contextVersion: 2 } : {}),
        ...(variant === 'different-fence' ? { differentFence: true } : {}),
        ...(variant === 'mismatched-browser-context'
          ? { mismatchedContext: true }
          : {}),
      });
      switch (variant) {
        case 'intermittent':
          fx.add(record, { code: 'MODEL_TIMEOUT' });
          break;
        case 'empty':
          fx.add(record, { outcome: null, status: 'interrupted' });
          break;
        case 'invalidated':
          fx.add(record, { invalidated: true, actionLimit: cap });
          break;
        case 'same-job':
          fx.addJob(record.definition.id, { status: 'cancelled' });
          break;
        case 'recover-middle':
          fx.add(record, {
            stage: 'recover',
            code: 'WORKER_INTERRUPTED',
            outcome: 'inconclusive',
          });
          break;
      }
      fx.add(
        record,
        variant === 'same-job' ? { job: old } : { actionLimit: cap },
      );
      if (variant === 'recover-latest')
        fx.add(record, {
          stage: 'recover',
          code: 'WORKER_INTERRUPTED',
          outcome: 'inconclusive',
        });
      assert.deepEqual((await fx.retry(record)).caseIds, [
        record.definition.id,
      ]);
    });
  }
});

test('a reproduction does not overwrite the execution pair; the repeat gap survives an independent conclusion', async (t) => {
  const fx = retryFixture(t);
  const record = caseAtCap(fx);
  fx.add(record, { actionLimit: cap });
  fx.add(record, {
    role: 'reproducer',
    stage: 'reproduce',
    code: 'MODEL_TIMEOUT',
  });
  fx.add(record, { actionLimit: cap });
  const state = await fx.agent.context(fx.client, fx.run);
  assert.equal(
    sessionModelContext(state).cases[0].report.reasonCode,
    'AGENT_BLOCKED',
  );
  await fx.agent.applyPlan(
    fx.client,
    fx.run,
    fx.manager,
    proposal({ retryCaseIds: [record.definition.id] }),
  );
  assert.equal(fx.state.enqueued.length, 0);
  assert.match(
    fx.state.session.coverageGaps.join('\n'),
    /同一验收项.*覆盖缺口/,
  );
  await fx.agent.conclude(fx.client, fx.run, {
    overview: '已结束',
    caseComments: [],
    coverageGaps: ['其他项未覆盖'],
  });
  assert.match(
    fx.state.session.coverageGaps.join('\n'),
    /同一验收项.*覆盖缺口/,
  );
});
