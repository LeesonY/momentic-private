// Offline verification for Feature 3 (knowledge origin persistence, triage
// works_as_intended draft + dedup, assumption create+approve & 403 fallback,
// and KnowledgePage sorting, origin badges, and approval action).
// Pure Node test: no browser, no network, no PostgreSQL.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { readAllPages } from '../src/api/pagination.ts';
import {
  MockApiClient,
  buildMockTriageKnowledgeDraft,
} from '../src/mocks/mockClient.ts';
import {
  MOCK_PROJECT_ID,
  mockOperatorUser,
  mockViewerUser,
} from '../src/mocks/data.ts';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

/** Evaluate KnowledgePage.tsx with deterministic hooks and inert UI shells. */
function createKnowledgePageHarness({
  initialItems = [],
  updateKnowledge = async () => {
    throw new Error('unexpected updateKnowledge');
  },
  createKnowledge = async () => {
    throw new Error('unexpected createKnowledge');
  },
  projectId = MOCK_PROJECT_ID,
} = {}) {
  const routes = [];
  const context = {
    currentProject: projectId ? { id: projectId, name: '测试项目' } : null,
    setRoute: (route, params) => routes.push({ route, params }),
  };
  const hooks = [initialItems];
  let cursor = 0;
  let root;

  const useState = (initial) => {
    const index = cursor++;
    if (!(index in hooks)) {
      hooks[index] = typeof initial === 'function' ? initial() : initial;
    }
    return [
      hooks[index],
      (value) => {
        hooks[index] =
          typeof value === 'function' ? value(hooks[index]) : value;
      },
    ];
  };

  const React = {
    Fragment: 'Fragment',
    createElement: (type, attributes, ...children) => ({
      type,
      props: { ...attributes, children },
    }),
    useState,
    useRef: (value) => useState(() => ({ current: value }))[0],
    useEffect: () => {},
  };

  const imports = {
    '../state/AppContext.tsx': { useAppContext: () => context },
    '../api/index.ts': {
      defaultApiClient: {
        listKnowledge: async () => ({ items: initialItems, nextCursor: null }),
        updateKnowledge,
        createKnowledge,
      },
    },
    '../api/pagination.ts': { readAllPages },
    '../components/layout/Page.tsx': { Page: 'Page' },
    '../components/ui/Field.tsx': { Field: 'Field' },
    '../components/ui/Alert.tsx': { Alert: 'Alert' },
    '../components/ui/Modal.tsx': { Modal: 'Modal' },
    '../components/ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
  };

  const source = readFileSync(
    new URL('../src/pages/KnowledgePage.tsx', import.meta.url),
    'utf8',
  );
  const compiled = transformSync(source, { loader: 'tsx', format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(
    (specifier) => {
      if (specifier === 'react') return React;
      if (!(specifier in imports)) {
        throw new Error(`Unexpected offline import: ${specifier}`);
      }
      return imports[specifier];
    },
    mod,
    mod.exports,
  );

  const render = () => {
    cursor = 0;
    root = mod.exports.KnowledgePage({});
    return root;
  };

  const nodes = () => {
    const result = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object' || !('type' in node)) return;
      result.push(node);
      walk(node.props.children);
      walk(node.props.actions);
      walk(node.props.footer);
    };
    walk(root);
    return result;
  };

  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') {
      return '';
    }
    if (typeof node === 'string' || typeof node === 'number') {
      return String(node);
    }
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'object' && 'props' in node) {
      return textOf(node.props.children);
    }
    return '';
  };

  render();

  return {
    exports: mod.exports,
    context,
    routes,
    render,
    nodes,
    textOf,
    findByTestId: (testId) => {
      const matches = nodes().filter(
        (n) => n.props['data-testid'] === testId || n.props.testId === testId,
      );
      assert.equal(matches.length, 1, `expected 1 node for testId=${testId}`);
      return matches[0];
    },
    settle: async () => {
      await nextTurn();
      render();
    },
  };
}

test('MockApiClient createKnowledge and updateKnowledge persist and preserve origin', async () => {
  const client = new MockApiClient();

  const manual = await client.createKnowledge(MOCK_PROJECT_ID, {
    title: '手动规则',
    kind: 'rule',
    text: '手工录入的业务规则',
  });
  assert.equal(manual.approved, false);
  assert.equal(manual.version, 1);
  assert.equal(manual.origin, null);

  const fromAssumption = await client.createKnowledge(MOCK_PROJECT_ID, {
    title: '测试假设：访客可查看商品详情',
    kind: 'rule',
    text: '访客可查看商品详情，无需登录。',
    origin: { kind: 'assumption', runId: 'run_mock_001_completed' },
  });
  assert.equal(fromAssumption.approved, false);
  assert.equal(fromAssumption.version, 1);
  assert.deepEqual(fromAssumption.origin, {
    kind: 'assumption',
    findingId: null,
    runId: 'run_mock_001_completed',
  });

  const approved = await client.updateKnowledge(fromAssumption.id, {
    expectedVersion: 1,
    approved: true,
  });
  assert.equal(approved.approved, true);
  assert.equal(approved.version, 2);
  assert.deepEqual(approved.origin, {
    kind: 'assumption',
    findingId: null,
    runId: 'run_mock_001_completed',
  });

  // Updating text resets approved unless explicitly passed, while keeping origin
  const edited = await client.updateKnowledge(approved.id, {
    expectedVersion: 2,
    text: '访客可查看公开商品详情，下单时才要求登录。',
  });
  assert.equal(edited.version, 3);
  assert.equal(edited.approved, false);
  assert.deepEqual(edited.origin, {
    kind: 'assumption',
    findingId: null,
    runId: 'run_mock_001_completed',
  });

  // Version conflict check
  await assert.rejects(
    client.updateKnowledge(edited.id, {
      expectedVersion: 1,
      approved: true,
    }),
    (err) => err.status === 409 && err.code === 'VERSION_CONFLICT',
  );
});

test('MockApiClient commitTriage creates works_as_intended knowledge draft and deduplicates by findingId', async () => {
  const client = new MockApiClient();
  const before = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );

  const finding = await client.getFinding('find_mock_01_calc_error');
  const preview = await client.previewTriage(
    finding.id,
    'works_as_intended',
    '促销活动期间结算页采用一口价策略，非计算错误。',
    finding.version,
  );
  assert.equal(preview.disposition, 'works_as_intended');

  const updatedFinding = await client.commitTriage(finding.id, {
    expectedVersion: finding.version,
    confirmationToken: preview.confirmationToken,
    disposition: preview.disposition,
    reason: preview.reason,
  });
  assert.equal(updatedFinding.triageDisposition, 'works_as_intended');

  const afterFirst = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );
  assert.equal(afterFirst.length, before.length + 1);
  const createdDraft = afterFirst.find(
    (k) => k.origin?.findingId === finding.id,
  );
  assert.ok(createdDraft);
  assert.equal(createdDraft.kind, 'rule');
  assert.equal(createdDraft.approved, false);
  assert.equal(createdDraft.version, 1);
  assert.deepEqual(createdDraft.origin, {
    kind: 'triage',
    findingId: finding.id,
    runId: finding.runId,
  });
  assert.ok(createdDraft.title.startsWith('符合预期：'));
  assert.ok(createdDraft.text.includes('实际表现：'));
  assert.ok(createdDraft.text.includes('原以为的期望：'));
  assert.ok(
    createdDraft.text.includes('审核理由：促销活动期间结算页采用一口价策略'),
  );

  // Calling commitTriage again for the same findingId must deduplicate
  await client.commitTriage(finding.id, {
    expectedVersion: updatedFinding.version,
    confirmationToken: preview.confirmationToken,
    disposition: 'works_as_intended',
    reason: '重复提交审核结论不应生成第二条草稿',
  });
  const afterDup = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );
  assert.equal(afterDup.length, afterFirst.length);
  assert.equal(
    afterDup.filter((k) => k.origin?.findingId === finding.id).length,
    1,
  );

  // Non-works_as_intended disposition does not create any draft
  const otherFinding = await client.getFinding('find_mock_02_dead_link');
  await client.commitTriage(otherFinding.id, {
    expectedVersion: otherFinding.version,
    confirmationToken: 'tok_other',
    disposition: 'accepted',
    reason: '确认为断链缺陷',
  });
  const afterAccepted = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );
  assert.equal(afterAccepted.length, afterFirst.length);
});

test('buildMockTriageKnowledgeDraft truncates long title to 200 and text to 20000 chars', () => {
  const draft = buildMockTriageKnowledgeDraft(
    {
      id: 'find-long',
      runId: 'run-long',
      title: '标题'.repeat(150),
      actual: '实'.repeat(12000),
      expected: '期'.repeat(12000),
    },
    'works_as_intended',
    '理'.repeat(5000),
  );
  assert.ok(draft);
  assert.equal(draft.title.length, 200);
  assert.equal(draft.text.length, 20000);
  assert.equal(
    buildMockTriageKnowledgeDraft(
      {
        id: 'find-long',
        runId: 'run-long',
        title: 'x',
        actual: 'a',
        expected: 'e',
      },
      'cannot_reproduce',
      'r',
    ),
    null,
  );
});

test('assumption create+approve flow keeps draft when operator lacks knowledge.approve (403 FORBIDDEN)', async () => {
  const client = new MockApiClient();
  client.setMockActor(mockOperatorUser);

  const created = await client.createKnowledge(MOCK_PROJECT_ID, {
    title: '测试假设：满 99 元免除基础运费',
    kind: 'rule',
    text: '订单金额满 99 元时默认免除基础运费。',
    origin: { kind: 'assumption', runId: 'run_mock_001_completed' },
  });
  assert.equal(created.approved, false);
  assert.equal(created.version, 1);

  await assert.rejects(
    client.updateKnowledge(created.id, {
      expectedVersion: 1,
      approved: true,
    }),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );

  // Draft stays persisted as unapproved v1
  const listed = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );
  const retained = listed.find((k) => k.id === created.id);
  assert.ok(retained);
  assert.equal(retained.approved, false);
  assert.equal(retained.version, 1);

  // Viewer cannot create knowledge but commitTriage still succeeds without draft
  client.setMockActor(mockViewerUser);
  await assert.rejects(
    client.createKnowledge(MOCK_PROJECT_ID, {
      title: '越权写入',
      kind: 'rule',
      text: '不应成功',
    }),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );
  const finding = await client.getFinding('find_mock_02_dead_link');
  const triaged = await client.commitTriage(finding.id, {
    expectedVersion: finding.version,
    confirmationToken: 'tok_viewer_triage',
    disposition: 'works_as_intended',
    reason: '只读成员执行审核时跳过知识草稿但审核成功',
  });
  assert.equal(triaged.triageDisposition, 'works_as_intended');
  const afterViewerTriage = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );
  assert.equal(
    afterViewerTriage.some((k) => k.origin?.findingId === finding.id),
    false,
  );
});

test('KnowledgePage sorts unapproved first, renders clickable origin badges, and handles approve + 403 error', async () => {
  const sampleItems = [
    {
      id: 'k-approved-1',
      projectId: MOCK_PROJECT_ID,
      title: '已启用规则一',
      kind: 'rule',
      text: '规则正文一',
      approved: true,
      version: 1,
      origin: null,
    },
    {
      id: 'k-draft-triage',
      projectId: MOCK_PROJECT_ID,
      title: '符合预期：折叠面板默认收起',
      kind: 'rule',
      text: '审核沉淀草稿',
      approved: false,
      version: 1,
      origin: {
        kind: 'triage',
        findingId: 'find_mock_04_expected_fold',
        runId: 'run_mock_001_completed',
      },
    },
    {
      id: 'k-approved-assumption',
      projectId: MOCK_PROJECT_ID,
      title: '测试假设：未登录允许浏览商品',
      kind: 'rule',
      text: '假设正文',
      approved: true,
      version: 2,
      origin: {
        kind: 'assumption',
        findingId: null,
        runId: 'run_mock_001_completed',
      },
    },
    {
      id: 'k-draft-assumption',
      projectId: MOCK_PROJECT_ID,
      title: '测试假设：优惠码单次生效',
      kind: 'rule',
      text: '待审批假设草稿',
      approved: false,
      version: 1,
      origin: {
        kind: 'assumption',
        findingId: null,
        runId: 'run_mock_002_partial',
      },
    },
  ];

  let shouldFail403 = false;
  const patchCalls = [];
  const harness = createKnowledgePageHarness({
    initialItems: sampleItems,
    updateKnowledge: async (id, patch) => {
      patchCalls.push({ id, patch });
      if (shouldFail403) {
        throw Object.assign(new Error('FORBIDDEN'), {
          status: 403,
          code: 'FORBIDDEN',
        });
      }
      const target = sampleItems.find((x) => x.id === id);
      return {
        ...target,
        approved: Boolean(patch.approved),
        version: patch.expectedVersion + 1,
      };
    },
  });

  // 1. Unapproved items appear before approved items, preserving order within each group
  const rowIds = () =>
    harness
      .nodes()
      .filter((n) => n.props['data-testid']?.startsWith('knowledge-row-'))
      .map((n) => n.props['data-testid'].replace('knowledge-row-', ''));
  assert.deepEqual(rowIds(), [
    'k-draft-triage',
    'k-draft-assumption',
    'k-approved-1',
    'k-approved-assumption',
  ]);

  // 2. Origin badges render Chinese labels and navigate on click
  assert.equal(
    harness
      .nodes()
      .some((n) => n.props['data-testid'] === 'knowledge-origin-k-approved-1'),
    false,
  );
  const triageBadge = harness.findByTestId('knowledge-origin-k-draft-triage');
  assert.ok(harness.textOf(triageBadge).includes('来自问题审核'));
  triageBadge.props.onClick();
  assert.deepEqual(harness.routes.at(-1), {
    route: 'finding-detail',
    params: {
      findingId: 'find_mock_04_expected_fold',
      runId: 'run_mock_001_completed',
    },
  });

  const assumptionBadge = harness.findByTestId(
    'knowledge-origin-k-approved-assumption',
  );
  assert.ok(harness.textOf(assumptionBadge).includes('来自测试假设'));
  assumptionBadge.props.onClick();
  assert.deepEqual(harness.routes.at(-1), {
    route: 'workbench',
    params: { runId: 'run_mock_001_completed' },
  });

  // 3. Approve button only shown on unapproved items; approving updates state & re-sorts
  assert.equal(
    harness
      .nodes()
      .some(
        (n) => n.props['data-testid'] === 'btn-approve-knowledge-k-approved-1',
      ),
    false,
  );
  const approveTriageBtn = harness.findByTestId(
    'btn-approve-knowledge-k-draft-triage',
  );
  await approveTriageBtn.props.onClick();
  await harness.settle();

  assert.deepEqual(patchCalls[0], {
    id: 'k-draft-triage',
    patch: { expectedVersion: 1, approved: true },
  });
  assert.deepEqual(rowIds(), [
    'k-draft-assumption',
    'k-approved-1',
    'k-draft-triage',
    'k-approved-assumption',
  ]);
  const notice = harness.findByTestId('knowledge-notice');
  assert.ok(
    harness.textOf(notice).includes('已批准「符合预期：折叠面板默认收起」'),
  );

  // 4. 403 FORBIDDEN on approve shows clear Chinese error Alert and keeps item unapproved
  shouldFail403 = true;
  const approveDraft2Btn = harness.findByTestId(
    'btn-approve-knowledge-k-draft-assumption',
  );
  await approveDraft2Btn.props.onClick();
  await harness.settle();

  const errorAlert = harness.findByTestId('knowledge-action-error');
  assert.equal(errorAlert.props.tone, 'danger');
  assert.match(harness.textOf(errorAlert), /无权批准知识/);
  assert.equal(rowIds()[0], 'k-draft-assumption');
});

test('KnowledgePage origin badge handles null runId / findingId and MockApiClient paginates >100 knowledge items', async () => {
  const harness = createKnowledgePageHarness({
    initialItems: [
      {
        id: 'k-triage-no-run',
        projectId: MOCK_PROJECT_ID,
        title: '无运行 ID 的审核规则',
        kind: 'rule',
        text: '正文',
        approved: false,
        version: 1,
        origin: {
          kind: 'triage',
          findingId: 'find_mock_01_calc_error',
          runId: null,
        },
      },
      {
        id: 'k-triage-no-finding',
        projectId: MOCK_PROJECT_ID,
        title: '无缺陷 ID 的审核规则',
        kind: 'rule',
        text: '正文',
        approved: false,
        version: 1,
        origin: {
          kind: 'triage',
          findingId: null,
          runId: null,
        },
      },
      {
        id: 'k-assumption-no-run',
        projectId: MOCK_PROJECT_ID,
        title: '无运行 ID 的假设规则',
        kind: 'rule',
        text: '正文',
        approved: true,
        version: 1,
        origin: {
          kind: 'assumption',
          findingId: null,
          runId: null,
        },
      },
    ],
  });

  const triageNoRunBadge = harness.findByTestId(
    'knowledge-origin-k-triage-no-run',
  );
  assert.equal(triageNoRunBadge.type, 'button');
  triageNoRunBadge.props.onClick();
  assert.deepEqual(harness.routes.at(-1), {
    route: 'finding-detail',
    params: { findingId: 'find_mock_01_calc_error' },
  });

  const triageNoFindingBadge = harness.findByTestId(
    'knowledge-origin-k-triage-no-finding',
  );
  assert.equal(triageNoFindingBadge.type, 'span');
  assert.equal(harness.textOf(triageNoFindingBadge), '来自问题审核');

  const assumptionNoRunBadge = harness.findByTestId(
    'knowledge-origin-k-assumption-no-run',
  );
  assert.equal(assumptionNoRunBadge.type, 'span');
  assert.equal(harness.textOf(assumptionNoRunBadge), '来自测试假设');

  // Verify pagination across >100 items via readAllPages
  const client = new MockApiClient();
  for (let i = 0; i < 110; i++) {
    await client.createKnowledge(MOCK_PROJECT_ID, {
      title: `批量知识 ${i}`,
      kind: 'terminology',
      text: `术语定义 ${i}`,
    });
  }
  const firstPage = await client.listKnowledge(MOCK_PROJECT_ID);
  assert.equal(firstPage.items.length, 20);
  assert.ok(firstPage.nextCursor);
  const allItems = await readAllPages((q) =>
    client.listKnowledge(MOCK_PROJECT_ID, q),
  );
  assert.equal(allItems.length, 114);
});
