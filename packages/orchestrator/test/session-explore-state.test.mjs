import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { SESSION_AGENT_PROMPT } from '@localqa/agents';
import { createGateway, createOpenAIAdapter } from '@localqa/model-gateway';
import { reviewSessionProposal } from '../dist/session-planning.js';
import {
  sessionModelContext,
  sessionOutputSchema,
} from '../dist/session-schemas.js';
import { sessionFixture, proposal } from './fixtures/session.mjs';

const context = (overrides = {}) => ({
  targetUrl: 'https://fixture.test/',
  allowedOrigins: ['https://fixture.test'],
  protectedOrigins: [],
  remainingCases: 0,
  remainingPages: 3,
  sources: [],
  existingCases: [],
  exploredUrls: [],
  ...overrides,
});
const decision = (overrides = {}) => ({
  action: 'dispatch',
  rationale: '检查页面观察',
  cases: [],
  exploreTargets: [],
  signedOutExploreTargets: [],
  coverageGaps: [],
  ...overrides,
});

test('a previously explored address not attached to this planner payload is not claimed as visible', () => {
  const reviewed = reviewSessionProposal(
    decision({ exploreTargets: ['https://fixture.test/orders'] }),
    context({ exploredUrls: ['https://fixture.test/orders'] }),
  );
  assert.deepEqual(reviewed.exploreTargets, []);
  assert.ok(
    reviewed.platformNotes.some((note) =>
      note.includes('之前探索过，但本轮规划上下文投影未附观察'),
    ),
  );
  assert.doesNotMatch(
    reviewed.platformNotes.join('\n'),
    /观察在 observations 里/,
  );
});

test('a duplicate address reports that its observation is present in the projected payload', () => {
  const reviewed = reviewSessionProposal(
    decision({ exploreTargets: ['https://fixture.test/orders'] }),
    context({
      exploredUrls: ['https://fixture.test/orders'],
      attachedObservationUrls: ['https://fixture.test/orders'],
    }),
  );
  assert.deepEqual(reviewed.exploreTargets, []);
  assert.ok(
    reviewed.platformNotes.some((note) =>
      note.includes('当前规划上下文投影含同地址观察'),
    ),
  );
});

test('a fifth observation retained in sources is recognized even when observations only carries four', async () => {
  const fixture = sessionFixture();
  const urls = Array.from(
    { length: 5 },
    (_, index) => `https://fixture.test/page-${index + 1}`,
  );
  const snapshots = urls.map((displayUrl, index) => ({
    task_id: fixture.addJob(null, {
      role: 'explorer',
      stage: 'explore',
      status: 'succeeded',
      result: { entryUrl: displayUrl },
    }).id,
    document: {
      snapshotId: randomUUID(),
      pageId: randomUUID(),
      frameIds: ['main'],
      displayUrl,
      title: `页面 ${index + 1}`,
      responseStatus: 200,
      capturedAt: new Date(Date.now() + index).toISOString(),
      stateVersion: index + 1,
      viewport: { width: 1280, height: 720 },
      nodes: [],
      screenshotRef: null,
      networkSummary: [],
      consoleSummary: [],
      truncated: false,
      redacted: true,
    },
  }));
  fixture.state.session.exploredUrls = urls;
  mockPageSnapshots(fixture, snapshots);

  await fixture.agent.applyPlan(
    fixture.client,
    fixture.run,
    fixture.manager,
    proposal({ exploreTargets: [urls[4]] }),
  );
  assert.ok(
    !fixture.state.session.coverageGaps.some(
      (gap) => gap.includes(urls[4]) && gap.includes('规划上下文投影未附观察'),
    ),
    'the fifth snapshot is still attached in sources[].text',
  );
  assert.ok(
    !fixture.state.enqueued.some(
      (job) => job.role === 'explorer' && job.result.entryUrl === urls[4],
    ),
  );
});

test('a blocked address with no successful snapshot remains eligible for retry', () => {
  const reviewed = reviewSessionProposal(
    decision({ exploreTargets: ['https://fixture.test/orders'] }),
    context({ exploredUrls: [] }),
  );
  assert.deepEqual(reviewed.exploreTargets, ['https://fixture.test/orders']);
});

test('a pending address is reserved but is not mislabeled as explored', () => {
  const reviewed = reviewSessionProposal(
    decision({ exploreTargets: ['https://fixture.test/orders'] }),
    context({
      pendingExploreTargets: [
        { url: 'https://fixture.test/orders', signedOut: false },
      ],
    }),
  );
  assert.deepEqual(reviewed.exploreTargets, []);
  assert.ok(
    reviewed.platformNotes.some((note) =>
      note.includes('探索任务仍在进行，尚未取得有效观察'),
    ),
  );
});

function mockPageSnapshots(fixture, snapshots) {
  const query = fixture.client.query.bind(fixture.client);
  fixture.client.query = async (sql, params = []) => {
    if (sql.includes('SELECT document,auth_session_id FROM page_snapshots')) {
      return {
        rows: snapshots.map(({ document, auth_session_id }) => ({
          document,
          auth_session_id: auth_session_id ?? null,
        })),
      };
    }
    if (sql.startsWith('SELECT id,task_id,document FROM page_snapshots')) {
      assert.deepEqual(params.slice(0, 2), [
        fixture.run.projectId,
        fixture.run.id,
      ]);
      assert.match(
        sql,
        /auth_session_id IS NULL\s+AND id=ANY\(\$3::uuid\[\]\) AND task_id=ANY\(\$4::uuid\[\]\)/,
      );
      const rows = snapshots
        .filter(
          ({ task_id, document, auth_session_id }) =>
            auth_session_id == null &&
            params[2].includes(document.snapshotId) &&
            params[3].includes(task_id),
        )
        .map(({ task_id, document }) => ({
          id: document.snapshotId,
          task_id,
          document,
        }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM page_snapshots') && sql.includes('task_id=ANY')) {
      const taskIds = params[2];
      // The query reads only the URL/redaction fields and excludes private
      // authentication observations.
      return {
        rows: snapshots
          .filter(
            ({ task_id, auth_session_id }) =>
              taskIds.includes(task_id) &&
              (!sql.includes('auth_session_id IS NULL') ||
                auth_session_id == null),
          )
          .map(({ task_id, document, auth_session_id }) => ({
            task_id,
            display_url: document?.displayUrl ?? null,
            redacted: document?.redacted ?? null,
            sign_in: auth_session_id != null,
          })),
      };
    }
    if (sql.includes('SELECT document FROM page_snapshots'))
      return {
        rows: snapshots
          .filter(
            ({ auth_session_id }) =>
              !sql.includes('auth_session_id IS NULL') ||
              auth_session_id == null,
          )
          .map(({ document }) => ({ document })),
      };
    return query(sql, params);
  };
}

test('a target that redirected counts as explored once its task saved a valid snapshot', async () => {
  const fixture = sessionFixture();
  const entry = 'https://fixture.test/reports';
  const landed = 'https://fixture.test/login';
  const job = fixture.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: { entryUrl: entry },
  });
  mockPageSnapshots(fixture, [
    {
      task_id: job.id,
      document: {
        snapshotId: randomUUID(),
        pageId: randomUUID(),
        frameIds: ['main'],
        displayUrl: landed,
        title: '登录',
        responseStatus: 200,
        capturedAt: new Date().toISOString(),
        stateVersion: 1,
        viewport: { width: 1280, height: 720 },
        nodes: [],
        screenshotRef: null,
        networkSummary: [],
        consoleSummary: [],
        truncated: false,
        redacted: true,
      },
    },
  ]);
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual(
    [...context.session.exploredUrls].sort(),
    [landed, entry].sort(),
  );
  const reviewed = reviewSessionProposal(
    decision({ exploreTargets: [entry] }),
    {
      ...context,
      exploredUrls: context.session.exploredUrls,
      allowedOrigins: ['https://fixture.test'],
      protectedOrigins: [],
      sources: [],
      existingCases: [],
    },
  );
  assert.deepEqual(
    reviewed.exploreTargets,
    [],
    'no second dispatch of the same target',
  );
});

const fullSnapshot = (displayUrl) => ({
  snapshotId: randomUUID(),
  pageId: randomUUID(),
  frameIds: ['main'],
  displayUrl,
  title: '页面',
  responseStatus: 200,
  capturedAt: new Date().toISOString(),
  stateVersion: 1,
  viewport: { width: 1280, height: 720 },
  nodes: [],
  screenshotRef: null,
  networkSummary: [],
  consoleSummary: [],
  truncated: false,
  redacted: true,
});

const saveNode = (name) => ({
  nodeId: 'testid_private-dom-key',
  frameId: 'main',
  role: 'button',
  name,
  text: '保存',
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 120, height: 30 },
});
const refusedSave = (snapshot, fields = {}) => ({
  kind: 'save',
  controlType: 'button',
  snapshotId: snapshot.snapshotId,
  pageRef: `page:${createHash('sha256')
    .update(JSON.stringify([snapshot.pageId, snapshot.displayUrl]))
    .digest('hex')
    .slice(0, 24)}`,
  frameIndex: 0,
  controlIndex: 1,
  ...fields,
});

async function plannerWire(run, view) {
  const wire = [];
  const profileId = randomUUID();
  const gateway = createGateway({
    profiles: [
      {
        id: profileId,
        version: 1,
        name: 'fixture',
        endpoint: 'https://model.fixture.test/v1',
        configuredModelId: 'fixture-model',
        kind: 'openai_compatible',
        dataBoundary: 'external',
        responseFormat: 'json_object',
        capabilities: {
          structuredOutput: true,
          nativeTools: false,
          imageInput: false,
        },
        status: 'ready',
        encryptedApiKey: 'fixture',
        approvedFallbackIds: [],
        contextWindowTokens: 32768,
        maxOutputTokens: 2000,
      },
    ],
    decryptKey: () => 'fixture-only-model-key',
    adapter: createOpenAIAdapter(async (_url, init) => {
      wire.push(JSON.parse(init.body));
      return Response.json({
        model: 'fixture-model',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify(proposal({ action: 'finish' })),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    }),
  });
  const response = await gateway.generateDecision({
    taskId: randomUUID(),
    profileId,
    contextVersion: 1,
    role: 'planner',
    purpose: 'plan',
    promptVersion: 'explorer-write-handoff-fixture',
    timeoutMs: 5000,
    approvedImageIds: [],
    toolSchemas: [],
    outputSchema: sessionOutputSchema('SessionDecision'),
    messages: [
      {
        role: 'system',
        content: [{ type: 'text', text: SESSION_AGENT_PROMPT }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              targetUrl: run.targetUrl,
              allowedOrigins: run.effectiveConfig.allowedOrigins,
              ...view,
            }),
          },
        ],
      },
    ],
  });
  assert.equal(response.requestResult, 'ok', response.errorCode ?? undefined);
  assert.equal(wire.length, 1);
  return wire[0];
}

function plannerUser(wire) {
  const message = wire.messages.find((message) => message.role === 'user');
  return JSON.parse(
    typeof message.content === 'string'
      ? message.content
      : message.content[0].text,
  );
}

test('v6-D #1: retaining the exact same-URL refusal page does not leak a neighboring credential', async () => {
  const f = sessionFixture();
  const entry = 'https://fixture.test/refunds';
  const fresh = { ...fullSnapshot(entry), nodes: [saveNode('查询退款')] };
  const secret = 'fixture-sibling-only 甲乙';
  const referred = {
    ...fullSnapshot(entry),
    nodes: [
      saveNode('保存退款'),
      {
        ...saveNode('订单状态'),
        nodeId: 'neighbor-status',
        role: 'status',
        text: `访问凭证：“${secret}”；保留状态。`,
      },
    ],
  };
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: { entryUrl: entry },
  });
  mockPageSnapshots(
    f,
    [fresh, referred].map((document) => ({ task_id: explorer.id, document })),
  );
  const makePrompt = async () =>
    plannerUser(
      await plannerWire(
        f.run,
        sessionModelContext(await f.agent.context(f.client, f.run)),
      ),
    );
  const beforeRefusal = await makePrompt();
  assert.deepEqual(
    beforeRefusal.observations.map(({ snapshotId }) => snapshotId),
    [fresh.snapshotId],
  );
  assert.ok(!JSON.stringify(beforeRefusal).includes(secret));

  const ref = refusedSave(referred);
  explorer.result.exploreWriteRefusals = [ref];
  const prompt = await makePrompt();
  assert.deepEqual(
    prompt.observations.map(({ snapshotId }) => snapshotId),
    [fresh.snapshotId, referred.snapshotId],
  );
  assert.equal(prompt.observations[1].pageRef, ref.pageRef);
  assert.deepEqual(
    [prompt.observations, prompt.sources].map((part) =>
      JSON.stringify(part).includes(secret),
    ),
    [false, false],
    'the neighboring value must not reach either representation on the wire',
  );
  assert.match(prompt.observations[1].nodes[1].text, /\[redacted\].*保留状态/);
  assert.match(referred.nodes[1].text, /fixture-sibling-only/);
});

test('v6-D #1: ordinary Planner observations and every source are scrubbed before clipping', async () => {
  const f = sessionFixture();
  const entry = 'https://fixture.test/refunds';
  const objective = '访问凭证：“fixture-brief 甲乙”；保留目标。';
  f.state.session.objective = objective;
  const fresh = { ...fullSnapshot(entry), nodes: [saveNode('普通查询')] };
  const ordinary = {
    ...fullSnapshot('https://fixture.test/orders?access_token=fixture-url'),
    title: '访问凭证：「fixture-title 甲乙」；订单页。',
    nodes: [
      {
        ...saveNode('访问凭证：“fixture-name 甲乙”；搜索'),
        nodeId: 'testid_fixture-dom-key',
        role: 'textbox',
        text: '密码：\r\n\tfixture-field-line\n订单号',
        value: '口令：“fixture-field-value 甲乙”；保留值说明。',
        placeholder: `${'甲'.repeat(85)} 口令：“fixture-clip ${'乙'.repeat(45)}”；保留占位提示。`,
      },
      {
        ...saveNode('登录凭证'),
        nodeId: 'sensitive-input',
        role: 'textbox',
        sensitive: true,
        value: 'fixture-marked-sensitive',
      },
    ],
  };
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: { entryUrl: entry },
  });
  mockPageSnapshots(
    f,
    [fresh, ordinary].map((document) => ({
      task_id: explorer.id,
      document,
    })),
  );
  const message = '访问凭证：“fixture-message 甲乙”；保留消息。';
  const knowledge = '访问凭证：「fixture-knowledge 甲乙」；保留知识。';
  const query = f.client.query.bind(f.client);
  f.client.query = (sql, params) => {
    if (sql.includes('SELECT id,redacted_text FROM run_messages'))
      return { rows: [{ id: randomUUID(), redacted_text: message }] };
    if (sql.includes('FROM run_knowledge_bindings b'))
      return { rows: [{ id: randomUUID(), document: { text: knowledge } }] };
    return query(sql, params);
  };
  const ctx = await f.agent.context(f.client, f.run);
  const view = sessionModelContext(ctx);
  const prompt = plannerUser(await plannerWire(f.run, view));
  const raw =
    /fixture-(?:brief|url|title|name|dom-key|field-line|field-value|clip|marked-sensitive|message|knowledge)/;
  assert.doesNotMatch(JSON.stringify(prompt.observations), raw);
  assert.doesNotMatch(JSON.stringify(prompt.sources), raw);
  assert.doesNotMatch(prompt.sessionState.objective, raw);
  assert.deepEqual(
    prompt.observations.map(({ snapshotId }) => snapshotId),
    [fresh.snapshotId, ordinary.snapshotId],
  );
  const unlinked = prompt.observations[1];
  assert.equal(unlinked.pageRef, undefined);
  assert.equal(unlinked.displayUrl, 'https://fixture.test/orders');
  assert.match(unlinked.title, /\[redacted\].*订单页/);
  const input = unlinked.nodes.find(({ name }) => name.includes('搜索'));
  assert.match(input.text, /\[redacted\][\s\S]*订单号/);
  assert.match(input.value, /\[redacted\].*保留值说明/);
  assert.match(input.placeholder, /\[redacted\].*保留占位提示/);
  assert.equal(
    unlinked.nodes.find(({ name }) => name === '登录凭证')?.value,
    '[redacted]',
  );
  for (const kept of ['保留目标', '保留消息', '保留知识', '订单页'])
    assert.ok(
      prompt.sources.some(({ text }) => text.includes(kept)),
      kept,
    );
  assert.equal(f.state.session.objective, objective);
});

test('v6-D #3: an exact Planner observation uses the refusal key, not a filtered array index', async () => {
  const f = sessionFixture();
  const entry = 'https://fixture.test/refunds';
  const frameId = 'orders-iframe';
  const exact = {
    ...fullSnapshot(entry),
    frameIds: ['main', frameId],
    nodes: [
      { ...saveNode('隐藏字段'), nodeId: 'hidden', visible: false },
      { ...saveNode('查询退款'), nodeId: 'query' },
      { ...saveNode('保存退款'), nodeId: 'save-refund', frameId },
      { ...saveNode('保存模板'), nodeId: 'save-template', frameId },
      {
        ...saveNode('模板错误提示'),
        nodeId: 'message',
        frameId,
        role: 'status',
        text: '模板错误提示',
        relatedNodeId: 'save-template',
      },
    ],
  };
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: {
      entryUrl: entry,
      exploreWriteRefusals: [
        refusedSave(exact, { frameIndex: 1, controlIndex: 3 }),
      ],
    },
  });
  mockPageSnapshots(f, [{ task_id: explorer.id, document: exact }]);
  const makePrompt = async () =>
    plannerUser(
      await plannerWire(
        f.run,
        sessionModelContext(await f.agent.context(f.client, f.run)),
      ),
    );
  const prompt = await makePrompt();
  const [ref] = prompt.explorerWriteRefusals;
  const [shown] = prompt.observations;
  assert.equal(ref.observationRef, `observation:${shown.snapshotId}`);
  assert.equal(
    shown.nodes[ref.controlIndex - 1].name,
    '保存模板',
    'raw position is not the model list index',
  );
  assert.equal(
    shown.nodes.find(({ nodeId }) => nodeId === ref.controlRef)?.name,
    '保存退款',
  );
  assert.equal(ref.controlAvailable, true);
  assert.equal(
    shown.nodes.find(({ name }) => name === '模板错误提示').relatedNodeId,
    shown.nodes.find(({ name }) => name === '保存模板').nodeId,
  );
  const source = prompt.sources.find(
    ({ ref: id }) => id === ref.observationRef,
  );
  assert.equal(
    JSON.parse(source.text).nodes.find(
      ({ nodeId }) => nodeId === ref.controlRef,
    )?.name,
    '保存退款',
  );
  assert.doesNotMatch(
    JSON.stringify(ref),
    /save-refund|orders-iframe|保存退款/,
  );

  // The POST proof can point to a native default that is not displayed.
  // Keep its ref without letting the freshly visible peer stand in for it.
  exact.nodes[2].visible = false;
  const hidden = await makePrompt();
  assert.deepEqual(hidden.explorerWriteRefusals, [
    { ...ref, controlAvailable: false },
  ]);
  assert.ok(
    !hidden.observations[0].nodes.some(
      ({ nodeId }) => nodeId === ref.controlRef,
    ),
  );
});

test('owner-checked cross-page refusal references survive compaction and reach the Planner adapter', async () => {
  const f = sessionFixture();
  const entry = 'https://fixture.test/orders';
  const other = 'https://fixture.test/refunds?filter=private-query-value';
  const pageId = randomUUID(); // Same tab, different actual location.
  const rawLabel = '保存配置 访问凭证：“v5-demo 甲乙”';
  const first = { ...fullSnapshot(entry), pageId, nodes: [saveNode(rawLabel)] };
  const second = {
    ...fullSnapshot(other),
    pageId,
    nodes: [saveNode(rawLabel)],
  };
  const later = (snapshot) => ({
    ...snapshot,
    snapshotId: randomUUID(),
    nodes: [],
  });
  const refs = [refusedSave(first), refusedSave(second)];
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: {
      entryUrl: entry,
      warnings: [
        '探索任务没有关联具体用例，不能执行已分类的业务写操作。请先规划用例。',
        `BUSINESS_WRITE_REQUIRES_CASE：button 「${rawLabel}」 未执行；如需验证，请先规划具体用例。`,
      ],
      grantDenials: [
        { role: 'button', name: rawLabel, value: 'private-model-value' },
      ],
      exploreWriteRefusals: [
        { ...refs[0], href: entry, name: rawLabel },
        refs[1],
      ],
    },
  });
  f.manager.status = 'succeeded';
  const head = [
    // A newer different tab at the URL must not orphan the owning ref.
    fullSnapshot(entry),
    ...['home', 'status', 'browse', 'history'].map((route) =>
      fullSnapshot(`https://fixture.test/${route}`),
    ),
  ];
  mockPageSnapshots(
    f,
    [...head, later(first), later(second), first, second].map((document) => ({
      task_id: explorer.id,
      document,
    })),
  );
  await f.agent.advance(f.client, f.run, [f.manager, explorer]);
  const events = f.state.events.filter(
    ({ type }) => type === 'session.updated',
  );
  assert.ok(events.length > 0);
  assert.doesNotMatch(
    JSON.stringify(events),
    /v5-demo|private-query-value|private-model-value/,
  );
  const current = await f.agent.context(f.client, f.run);
  for (const { pageRef, snapshotId } of refs) {
    assert.ok(current.observations.some((obs) => obs.pageRef === pageRef));
    assert.ok(
      !current.observations.some((obs) => obs.snapshotId === snapshotId),
      'the dialog has closed before planning',
    );
  }
  // Crowd out ordinary gaps and observations while keeping space for future cases.
  for (let i = 0; i < 24; i++) {
    f.addCase('passed', {
      title: `历史用例 ${i} ${'记录'.repeat(24)}`,
      outline: Array.from(
        { length: 5 },
        (_, k) => `查看已有记录 ${k} ${'详情'.repeat(65)}`,
      ),
      preconditions: [`先准备数据 ${'编号'.repeat(70)}`],
    });
  }
  f.state.session.coverageGaps.push(
    ...Array.from({ length: 15 }, (_, i) => `其他缺口 ${i}`),
  );
  const view = sessionModelContext(await f.agent.context(f.client, f.run));
  assert.equal(view.remainingCases, 6);
  assert.ok(view.observations.length <= 4);
  assert.ok(
    Buffer.byteLength(JSON.stringify(view.knownPageFacts ?? []), 'utf8') <=
      2_200,
  );
  assert.ok(view.knownPageFacts?.length <= 8);
  assert.equal(view.sessionState.coverageGaps, undefined);
  const projection = refs
    .map(({ snapshotId, ...ref }) => ({
      ...ref,
      observationRef: `observation:${snapshotId}`,
      controlRef: 'control:1',
      controlAvailable: false,
    }))
    .reverse();
  assert.deepEqual(view.explorerWriteRefusals, projection);
  const wire = await plannerWire(f.run, view);
  const user = wire.messages.find((message) => message.role === 'user');
  const content =
    typeof user.content === 'string' ? user.content : user.content[0].text;
  assert.deepEqual(JSON.parse(content).explorerWriteRefusals, projection);
  assert.doesNotMatch(
    JSON.stringify(wire),
    /访问凭证|v5-demo|甲乙|private-query-value|private-model-value|private-dom-key/,
  );
});

test('planner rejects refusal references to another task, an auth snapshot, or the wrong frame', async () => {
  const f = sessionFixture();
  const entry = 'https://fixture.test/orders';
  const withSave = () => ({
    ...fullSnapshot(entry),
    nodes: [saveNode('保存')],
  });
  const foreign = withSave(),
    privateSnapshot = withSave(),
    owned = withSave();
  const foreignJob = f.addJob(null, { role: 'explorer', stage: 'explore' });
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    result: {
      entryUrl: entry,
      exploreWriteRefusals: [
        refusedSave(foreign),
        refusedSave(privateSnapshot),
        refusedSave(owned, { frameIndex: 1 }),
      ],
    },
  });
  mockPageSnapshots(f, [
    { task_id: foreignJob.id, document: foreign },
    {
      task_id: explorer.id,
      document: privateSnapshot,
      auth_session_id: randomUUID(),
    },
    { task_id: explorer.id, document: owned },
  ]);
  const view = sessionModelContext(await f.agent.context(f.client, f.run));
  assert.equal(view.explorerWriteRefusals, undefined);
});

test('a sign-in that never left the login page does not mark the explore target as seen', async () => {
  const fixture = sessionFixture();
  const entry = 'https://fixture.test/reports';
  const login = 'https://fixture.test/login';
  fixture.state.session.exploredUrls = [entry];
  const blocked = fixture.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: {
      entryUrl: entry,
      warnings: ['登录失败，未到达目标页面'],
    },
  });
  mockPageSnapshots(fixture, [
    {
      task_id: blocked.id,
      auth_session_id: randomUUID(),
      document: fullSnapshot(login),
    },
  ]);
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual(
    context.session.exploredUrls,
    [login],
    'the login page was seen; the target was not',
  );

  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [
    blocked,
    fixture.manager,
  ]);
  assert.ok(
    fixture.state.session.coverageGaps.some(
      (gap) => gap.includes(entry) && gap.includes('未取得有效观察'),
    ),
  );
});

test('the landing page after signing in is an observation of the explore target', async () => {
  const fixture = sessionFixture();
  const entry = 'https://fixture.test/login';
  const landing = 'https://fixture.test/dashboard';
  const job = fixture.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: { entryUrl: entry },
  });
  const signIn = randomUUID();
  mockPageSnapshots(fixture, [
    { task_id: job.id, auth_session_id: signIn, document: fullSnapshot(entry) },
    {
      task_id: job.id,
      auth_session_id: signIn,
      document: fullSnapshot(landing),
    },
  ]);
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual(
    [...context.session.exploredUrls].sort(),
    [landing, entry].sort(),
  );
  assert.ok(
    context.observations.some((o) => o.displayUrl === landing),
    'the planner still sees the landing page',
  );
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [
    job,
    fixture.manager,
  ]);
  assert.ok(
    !fixture.state.session.coverageGaps.some((gap) =>
      gap.includes('未取得有效观察'),
    ),
  );
});

test('an in-flight explore target reserves capacity without entering the explored lists', async () => {
  const fixture = sessionFixture();
  fixture.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'running',
    result: {
      entryUrl: 'https://fixture.test/pending',
      signedOut: true,
    },
  });
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual(context.pendingExploreTargets, [
    { url: 'https://fixture.test/pending', signedOut: true },
  ]);
  assert.equal(context.remainingPages, 29);
  assert.deepEqual(context.session.exploredUrls, []);
  assert.deepEqual(context.session.signedOutExploredUrls ?? [], []);
});

test('dispatch is not exploration; only persisted valid snapshots enter the explored lists', async () => {
  const fixture = sessionFixture();
  await fixture.agent.applyPlan(
    fixture.client,
    fixture.run,
    fixture.manager,
    proposal({
      exploreTargets: ['https://fixture.test/orders'],
      signedOutExploreTargets: ['https://fixture.test/login'],
    }),
  );
  assert.deepEqual(fixture.state.session.exploredUrls, []);
  assert.deepEqual(fixture.state.session.signedOutExploredUrls ?? [], []);

  const explorers = [...fixture.state.jobs.values()].filter(
    (job) => job.role === 'explorer',
  );
  for (const job of explorers) job.status = 'succeeded';
  mockPageSnapshots(
    fixture,
    explorers.map((job) => ({
      task_id: job.id,
      document: { redacted: true, displayUrl: job.result.entryUrl },
    })),
  );
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, explorers);
  assert.deepEqual(fixture.state.session.exploredUrls, [
    'https://fixture.test/orders',
  ]);
  assert.deepEqual(fixture.state.session.signedOutExploredUrls, [
    'https://fixture.test/login',
  ]);
});

test('a completed blocked explore with no persisted valid snapshot is not explored and leaves an explicit gap', async () => {
  const fixture = sessionFixture();
  const url = 'https://fixture.test/login';
  fixture.state.session.exploredUrls = [url];
  fixture.state.session.signedOutExploredUrls = [url];
  mockPageSnapshots(fixture, []);
  const blocked = fixture.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: {
      entryUrl: url,
      signedOut: true,
      pages: [],
      warnings: ['登录受阻'],
    },
  });
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [blocked]);
  assert.deepEqual(fixture.state.session.exploredUrls, []);
  assert.deepEqual(fixture.state.session.signedOutExploredUrls, []);
  assert.ok(
    fixture.state.session.coverageGaps.some(
      (gap) => gap.includes(url) && gap.includes('受阻，未取得有效观察'),
    ),
  );
});
