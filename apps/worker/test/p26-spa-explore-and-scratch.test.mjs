// Pure Node: P26 worker regressions for P25 #13 (SPA signed-in explore page
// graph tracking on initial observe & SPA click route transitions) and P25 #12
// (task scratch directory cleanup in Worker.once finally + periodic orphan
// scratch sweep wired beside liveFrames in worker-entry.mjs).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { DomainError } from '@localqa/domain';
import { Worker } from '../dist/index.js';
import {
  DEFAULT_ORPHAN_SCRATCH_TTL_MS,
  pruneOrphanScratchDirs,
  resolveOrphanScratchTtlMs,
  trackActiveScratchTask,
} from '../dist/scratch-cleanup.js';
import { signInFixture, loginOrigin } from './fixtures/task-sign-in.mjs';

const PAGE_ID = '22222222-2222-4222-8222-222222222222';
let snapSeq = 0;

function makeSpaSnapshot(displayUrl, label, extras = []) {
  snapSeq += 1;
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: PAGE_ID,
    frameIds: ['main'],
    displayUrl,
    title: label,
    responseStatus: 200,
    capturedAt: '2026-12-09T12:00:00.000Z',
    stateVersion: snapSeq,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: `btn_${snapSeq}`,
        frameId: 'main',
        role: 'button',
        name: `前往${label}`,
        text: `前往${label}`,
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 120, height: 36 },
      },
      {
        nodeId: `text_${snapSeq}`,
        frameId: 'main',
        role: 'statictext',
        name: `页面内容:${label}`,
        text: `页面内容:${label}`,
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 60, width: 240, height: 24 },
      },
      ...extras,
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

test('P25 #13: signed-in SPA explorer uses initial observe and records entry page plus SPA click routes without false additions', async () => {
  const fixture = signInFixture({
    role: 'explorer',
    loginUrl: `${loginOrigin}/login`,
  });
  fixture.work.stage = 'explore';
  fixture.work.definition = undefined;
  fixture.work.targetUrl = `${loginOrigin}/login`;
  fixture.work.run.effectiveConfig.allowedOrigins = [loginOrigin];
  fixture.work.run.effectiveConfig.budget = {
    maxActionsPerCase: 10,
    maxPages: 5,
    maxDepth: 2,
  };

  const sHome = makeSpaSnapshot(`${loginOrigin}/home`, '工作台');
  const sOrders = makeSpaSnapshot(`${loginOrigin}/orders`, '订单管理');
  const sOrdersSameUrl = makeSpaSnapshot(`${loginOrigin}/orders`, '订单筛选后');
  const sOrdersQueryOnly = makeSpaSnapshot(
    `${loginOrigin}/orders?page=2#list`,
    '订单第二页',
  );
  const sExternal = makeSpaSnapshot('https://external.example/landing', '外站');
  const sBackHome = makeSpaSnapshot(`${loginOrigin}/home`, '回到工作台');
  const sUsers = makeSpaSnapshot(`${loginOrigin}/users`, '用户管理');

  let clickStep = 0;
  const origCreateSession = fixture.browser.createSession.bind(fixture.browser);
  fixture.browser.createSession = async (opts) => {
    const session = await origCreateSession(opts);
    session.executeTool = async (call) => {
      if (call.name === 'observe') {
        return { status: 'succeeded', reasonCode: null, data: sHome };
      }
      if (call.name === 'click') {
        clickStep += 1;
        if (clickStep === 1)
          return { status: 'succeeded', reasonCode: null, data: sOrders };
        if (clickStep === 2)
          return {
            status: 'succeeded',
            reasonCode: null,
            data: sOrdersSameUrl,
          };
        if (clickStep === 3)
          return {
            status: 'succeeded',
            reasonCode: null,
            data: sOrdersQueryOnly,
          };
        if (clickStep === 4)
          return { status: 'succeeded', reasonCode: null, data: sExternal };
        if (clickStep === 5)
          return { status: 'succeeded', reasonCode: null, data: sBackHome };
        if (clickStep === 6)
          return { status: 'succeeded', reasonCode: null, data: sUsers };
      }
      throw new Error(`unexpected tool call: ${call.name}`);
    };
    return session;
  };

  let workRound = 0;
  const origModel = fixture.runtime.model.bind(fixture.runtime);
  fixture.runtime.model = async (proof, role, request) => {
    const system = request.messages[0].content[0].text;
    if (system.includes('role=auth_agent')) {
      return origModel(proof, role, request);
    }
    workRound += 1;
    const targets = [
      { snapshotId: sHome.snapshotId, nodeId: sHome.nodes[0].nodeId },
      { snapshotId: sOrders.snapshotId, nodeId: sOrders.nodes[0].nodeId },
      {
        snapshotId: sOrdersSameUrl.snapshotId,
        nodeId: sOrdersSameUrl.nodes[0].nodeId,
      },
      {
        snapshotId: sOrdersQueryOnly.snapshotId,
        nodeId: sOrdersQueryOnly.nodes[0].nodeId,
      },
      { snapshotId: sExternal.snapshotId, nodeId: sExternal.nodes[0].nodeId },
      { snapshotId: sBackHome.snapshotId, nodeId: sBackHome.nodes[0].nodeId },
    ];
    const next = targets[workRound - 1];
    if (!next) {
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    }
    return {
      requestResult: 'ok',
      data: {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: next.snapshotId,
                pageId: PAGE_ID,
                nodeId: next.nodeId,
              },
            },
          },
        ],
      },
    };
  };

  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    // Initial explorer step used observe instead of navigate (signed in on login entry).
    assert.equal(fixture.grants[0].name, 'observe');
    assert.equal(
      fixture.grants.filter((call) => call.name === 'navigate').length,
      0,
    );
    assert.equal(fixture.finishes.length, 1);
    const result = fixture.finishes[0].result;
    assert.equal(result.stage, 'explore');
    assert.deepEqual(
      result.pages.map((page) => ({ url: page.url, depth: page.depth })),
      [
        { url: `${loginOrigin}/home`, depth: 0 },
        { url: `${loginOrigin}/orders`, depth: 1 },
        { url: `${loginOrigin}/users`, depth: 1 },
      ],
    );
    assert.equal(result.modelActionDenials, 0);
  } finally {
    await fixture.cleanup();
  }
});

test('P25 #13: SPA click route recording respects maxDepth and ignores failed clicks', async () => {
  const fixture = signInFixture({
    role: 'explorer',
    loginUrl: `${loginOrigin}/login`,
  });
  fixture.work.stage = 'explore';
  fixture.work.definition = undefined;
  fixture.work.targetUrl = `${loginOrigin}/login`;
  fixture.work.run.effectiveConfig.allowedOrigins = [loginOrigin];
  fixture.work.run.effectiveConfig.budget = {
    maxActionsPerCase: 6,
    maxPages: 5,
    maxDepth: 1,
  };

  const sHome = makeSpaSnapshot(`${loginOrigin}/home`, '首页');
  const sLevel1 = makeSpaSnapshot(`${loginOrigin}/orders`, '一级路由');
  const sLevel2 = makeSpaSnapshot(`${loginOrigin}/orders/42`, '二级详情');

  let clickStep = 0;
  const origCreateSession = fixture.browser.createSession.bind(fixture.browser);
  fixture.browser.createSession = async (opts) => {
    const session = await origCreateSession(opts);
    session.executeTool = async (call) => {
      if (call.name === 'observe') {
        return { status: 'succeeded', reasonCode: null, data: sHome };
      }
      if (call.name === 'click') {
        clickStep += 1;
        if (clickStep === 1) {
          // Failed click must not add a page even if data carries a snapshot.
          return {
            status: 'failed',
            reasonCode: 'TARGET_DISABLED',
            data: null,
          };
        }
        if (clickStep === 2) {
          return { status: 'succeeded', reasonCode: null, data: sLevel1 };
        }
        if (clickStep === 3) {
          return { status: 'succeeded', reasonCode: null, data: sLevel2 };
        }
      }
      throw new Error(`unexpected tool call: ${call.name}`);
    };
    return session;
  };

  let workRound = 0;
  const origModel = fixture.runtime.model.bind(fixture.runtime);
  fixture.runtime.model = async (proof, role, request) => {
    const system = request.messages[0].content[0].text;
    if (system.includes('role=auth_agent')) {
      return origModel(proof, role, request);
    }
    workRound += 1;
    const snapshots = [sHome, sHome, sLevel1];
    const snap = snapshots[workRound - 1];
    if (!snap) {
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    }
    return {
      requestResult: 'ok',
      data: {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: snap.snapshotId,
                pageId: PAGE_ID,
                nodeId: snap.nodes[0].nodeId,
              },
            },
          },
        ],
      },
    };
  };

  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    const result = fixture.finishes[0].result;
    assert.deepEqual(
      result.pages.map((page) => ({ url: page.url, depth: page.depth })),
      [
        { url: `${loginOrigin}/home`, depth: 0 },
        { url: `${loginOrigin}/orders`, depth: 1 },
      ],
      'depth=2 route must not exceed maxDepth=1',
    );
    assert.deepEqual(result.modelActionDenialReasons, { TARGET_DISABLED: 1 });
  } finally {
    await fixture.cleanup();
  }
});

test('P25 #12: Worker.once removes task scratch directory on normal completion and on exception without deleting scratch root', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p26-scratch-worker-'));
  const sentinel = join(scratch, 'browser-ready');
  writeFileSync(sentinel, '1');

  const runOne = async ({ failInSession }) => {
    const ids = {
      project: randomUUID(),
      run: randomUUID(),
      task: randomUUID(),
      context: randomUUID(),
    };
    const taskDir = join(scratch, ids.task);
    let sawTaskDirDuringWork = false;
    const stops = [];
    const finishes = [];
    const entry = makeSpaSnapshot('http://fixture.local/dashboard', '仪表盘');

    const runtime = {
      async claim() {
        return {
          task: { id: ids.task, runId: ids.run, role: 'explorer' },
          fencingToken: 1,
          leaseToken: 'fake',
          contextVersion: 1,
        };
      },
      async work() {
        return {
          stage: 'explore',
          task: { id: ids.task, role: 'explorer' },
          withoutSignIn: true,
          targetUrl: entry.displayUrl,
          contextId: ids.context,
          run: {
            projectId: ids.project,
            id: ids.run,
            executionMode: 'smoke',
            effectiveConfig: {
              authProfileVersion: null,
              actionPolicy: 'non_submitting',
              allowedOrigins: ['http://fixture.local'],
              budget: { maxActionsPerCase: 4, maxPages: 2, maxDepth: 1 },
            },
          },
        };
      },
      async requireAnonymousOrInput() {
        return true;
      },
      async model() {
        return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
      },
      async grant() {
        return { step: { id: randomUUID(), seq: 1 } };
      },
      async record() {},
      async finish(_proof, result) {
        finishes.push(result);
      },
      async stop(_proof, reason, failure) {
        stops.push({ reason, failure });
      },
      async heartbeat() {
        return { contextVersion: 1, cancelRequested: false };
      },
    };

    const browser = {
      async createSession(opts) {
        assert.equal(opts.artifactsDir, taskDir);
        sawTaskDirDuringWork = existsSync(taskDir);
        // Simulate artifacts written inside the task scratch directory.
        writeFileSync(join(taskDir, 'capture.png'), 'fake-png-bytes');
        mkdirSync(join(taskDir, 'nested'), { recursive: true });
        writeFileSync(join(taskDir, 'nested', 'trace.dat'), 'trace');
        if (failInSession) {
          throw new DomainError('BROWSER_UNAVAILABLE');
        }
        return {
          id: ids.context,
          activePageId: PAGE_ID,
          getPageById: () => undefined,
          async executeTool() {
            return { status: 'succeeded', reasonCode: null, data: entry };
          },
          async close() {},
        };
      },
    };

    const worker = new Worker({
      runtime,
      browser,
      scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(sawTaskDirDuringWork, true, 'task scratch dir existed in run');
    assert.equal(
      existsSync(taskDir),
      false,
      'task scratch dir must be deleted in finally',
    );
    assert.equal(existsSync(scratch), true, 'scratch root must remain');
    assert.equal(existsSync(sentinel), true, 'sibling marker must remain');
    return { finishes, stops };
  };

  try {
    const ok = await runOne({ failInSession: false });
    assert.equal(ok.finishes.length, 1);
    assert.equal(ok.stops.length, 0);

    const failed = await runOne({ failInSession: true });
    assert.equal(failed.finishes.length, 0);
    assert.deepEqual(failed.stops, [
      { reason: 'worker_failure', failure: { code: 'BROWSER_UNAVAILABLE' } },
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('P25 #12: pruneOrphanScratchDirs removes only expired inactive UUID dirs and preserves fresh, active, non-target, file, symlink, and root entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'localqa-p26-orphan-sweep-'));
  const externalTarget = mkdtempSync(join(tmpdir(), 'localqa-p26-symlink-'));
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const oldDate = new Date(nowMs - DEFAULT_ORPHAN_SCRATCH_TTL_MS - 60_000);
  const freshDate = new Date(nowMs - 5 * 60_000);

  const expiredOrphanId = randomUUID();
  const freshTaskId = randomUUID();
  const explicitActiveId = randomUUID();
  const trackedActiveId = randomUUID();
  const uuidFileId = randomUUID();
  const uuidSymlinkId = randomUUID();

  const mkDirAt = (name, mtime) => {
    const full = join(root, name);
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, 'artifact.bin'), 'data');
    utimesSync(full, mtime, mtime);
    return full;
  };

  const expiredDir = mkDirAt(expiredOrphanId, oldDate);
  const freshDir = mkDirAt(freshTaskId, freshDate);
  const explicitActiveDir = mkDirAt(explicitActiveId, oldDate);
  const trackedActiveDir = mkDirAt(trackedActiveId, oldDate);
  const dotCacheDir = mkDirAt('.cache', oldDate);
  const liveFramesDir = mkDirAt('liveFrames', oldDate);
  const liveFramesDashDir = mkDirAt('live-frames', oldDate);
  const namedDir = mkDirAt('custom-subdir', oldDate);

  const readyFile = join(root, 'browser-ready');
  writeFileSync(readyFile, String(nowMs));
  utimesSync(readyFile, oldDate, oldDate);

  const uuidFile = join(root, uuidFileId);
  writeFileSync(uuidFile, 'not-a-directory');
  utimesSync(uuidFile, oldDate, oldDate);

  const uuidSymlink = join(root, uuidSymlinkId);
  symlinkSync(externalTarget, uuidSymlink);

  const releaseTracked = trackActiveScratchTask(trackedActiveId);
  try {
    const result = await pruneOrphanScratchDirs({
      root,
      nowMs,
      activeTaskIds: new Set([explicitActiveId]),
    });
    assert.equal(result.removed, 1);
    assert.equal(existsSync(expiredDir), false, 'expired orphan dir removed');
    assert.equal(existsSync(freshDir), true, 'fresh task dir kept');
    assert.equal(existsSync(explicitActiveDir), true, 'activeTaskIds dir kept');
    assert.equal(existsSync(trackedActiveDir), true, 'tracked active dir kept');
    assert.equal(existsSync(dotCacheDir), true, 'HOME dotdir kept');
    assert.equal(existsSync(liveFramesDir), true, 'liveFrames dir kept');
    assert.equal(existsSync(liveFramesDashDir), true, 'live-frames dir kept');
    assert.equal(existsSync(namedDir), true, 'non-UUID dir kept');
    assert.equal(existsSync(readyFile), true, 'readiness marker file kept');
    assert.equal(existsSync(uuidFile), true, 'UUID regular file kept');
    assert.equal(existsSync(uuidSymlink), true, 'UUID symlink kept');
    assert.equal(
      existsSync(externalTarget),
      true,
      'symlink target never deleted',
    );
    assert.equal(existsSync(root), true, 'scratch root itself never deleted');

    // Once active tracking is released, a custom shorter TTL via env reclaims it.
    releaseTracked();
    const prevEnv = process.env.SCRATCH_ORPHAN_TTL_MS;
    try {
      process.env.SCRATCH_ORPHAN_TTL_MS = '60000';
      assert.equal(resolveOrphanScratchTtlMs(), 60_000);
      assert.equal(
        resolveOrphanScratchTtlMs('invalid'),
        DEFAULT_ORPHAN_SCRATCH_TTL_MS,
      );
      const second = await pruneOrphanScratchDirs({
        root,
        nowMs,
        activeTaskIds: new Set([explicitActiveId]),
      });
      assert.equal(second.removed, 2, 'tracked + fresh dirs reclaimed at 60s');
      assert.equal(existsSync(trackedActiveDir), false);
      assert.equal(existsSync(freshDir), false);
      assert.equal(existsSync(explicitActiveDir), true);
    } finally {
      if (prevEnv === undefined) delete process.env.SCRATCH_ORPHAN_TTL_MS;
      else process.env.SCRATCH_ORPHAN_TTL_MS = prevEnv;
    }

    // Missing directory is a clean no-op.
    const missing = await pruneOrphanScratchDirs({
      root: join(root, 'does-not-exist'),
    });
    assert.deepEqual(missing, { examined: 0, removed: 0 });
  } finally {
    releaseTracked();
    rmSync(root, { recursive: true, force: true });
    rmSync(externalTarget, { recursive: true, force: true });
  }
});

test('P25 #12: worker-entry.mjs wires orphan scratch sweep beside liveFrames cleanup and leaves capacityProbe untouched', () => {
  const entryPath = new URL(
    '../../../deploy/images/worker-entry.mjs',
    import.meta.url,
  );
  const source = readFileSync(entryPath, 'utf8');
  const liveIdx = source.indexOf('pruneExpiredLiveFrames()');
  const scratchIdx = source.indexOf('pruneOrphanScratchDirs(');
  const probeStart = source.indexOf('async function capacityProbe()');
  const probeEnd = source.indexOf('const active = new Set();');
  assert.ok(liveIdx > 0, 'pruneExpiredLiveFrames call present');
  assert.ok(
    scratchIdx > liveIdx,
    'pruneOrphanScratchDirs placed right after liveFrames',
  );
  assert.ok(
    scratchIdx - liveIdx < 600,
    'orphan scratch cleanup lives directly inside the liveFrames maintenance block',
  );
  assert.ok(
    scratchIdx > probeEnd || scratchIdx < probeStart,
    'orphan scratch cleanup must not touch capacityProbe',
  );
});
