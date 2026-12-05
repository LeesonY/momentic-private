import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { reviewSessionProposal } from '../dist/session-planning.js';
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
  assert.deepEqual(context.session.exploredUrls, [login], 'the login page was seen; the target was not');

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
    { task_id: job.id, auth_session_id: signIn, document: fullSnapshot(landing) },
  ]);
  const context = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual([...context.session.exploredUrls].sort(), [landing, entry].sort());
  assert.ok(
    context.observations.some((o) => o.displayUrl === landing),
    'the planner still sees the landing page',
  );
  fixture.manager.status = 'succeeded';
  await fixture.agent.advance(fixture.client, fixture.run, [job, fixture.manager]);
  assert.ok(
    !fixture.state.session.coverageGaps.some((gap) => gap.includes('未取得有效观察')),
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
