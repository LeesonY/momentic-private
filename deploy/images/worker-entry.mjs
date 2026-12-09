#!/usr/bin/env node
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '../../packages/browser/node_modules/playwright/index.mjs';
import { BrowserManager } from '../../packages/browser/dist/index.js';
import { Worker, CandidateVerifier } from '../../apps/worker/dist/index.js';
import { pruneExpiredLiveFrames } from '../../apps/worker/dist/live-frame.js';
import { pruneOrphanScratchDirs } from '../../apps/worker/dist/scratch-cleanup.js';
import {
  Database,
  claimProbeCandidateSql,
} from '../../packages/storage/dist/index.js';
import { loadProtectedKek } from './kek.mjs';
import {
  Coordinator,
  RuntimeClient,
  ArtifactStore,
} from '../../packages/orchestrator/dist/index.js';
import { ModelRepository } from '../../packages/storage/dist/index.js';
import { createWorkerModelOptions } from '../../packages/orchestrator/dist/index.js';
import { readiness } from './readiness.mjs';
import {
  claimableProjectOffers,
  readClaimableProjectRows,
} from './project-scheduling.mjs';
import { workerPoolMax } from './worker-pool.mjs';
import { probePersistentBrowserHealth } from './worker-browser-health.mjs';
import { createCapacityProbeScheduler } from './worker-capacity-probe.mjs';
import { loadDatabaseUrl } from './database-url.mjs';

if (process.getuid() === 0) throw new Error('Refusing to run browser as root');
const connectionString = await loadDatabaseUrl();
const allowTestStub = process.env.LOCALQA_ALLOW_TEST_STUB === '1';
const scratch = '/var/localqa/scratch';
const slots = Number(process.env.BROWSER_SLOTS || 4);
if (!Number.isSafeInteger(slots) || slots < 1)
  throw new Error('Invalid BROWSER_SLOTS');
// Planner and finalizer tasks do not use a browser. One platform-wide slot
// serialized every run's planning behind a single long model call. Each run
// still holds at most one control task, so the default only bounds the total.
const controlSlots = Number(process.env.CONTROL_SLOTS || slots);
// A failing claim probe falls back to offering every project each round
// (about once a second); log the first failure and then at most once a
// minute with the number of failures since the last line.
const probeErrorLog = { at: 0, suppressed: 0 };
if (!Number.isSafeInteger(controlSlots) || controlSlots < 1)
  throw new Error('Invalid CONTROL_SLOTS');
const vault = await loadProtectedKek();
const identity = (
  await readFile(
    process.env.WORKER_IDENTITY_FILE || '/run/secrets/worker_identity.json',
    'utf8',
  )
).trim();
if (!identity) throw new Error('Worker identity missing');
const workerId = `worker-${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`;
const db = new Database(connectionString, {
  poolMax: workerPoolMax(slots, process.env.DB_POOL_MAX, controlSlots),
});
const adminId = await db.auth(
  async (client) =>
    (
      await client.query(
        "SELECT id FROM users WHERE global_role='admin' AND NOT disabled ORDER BY created_at LIMIT 1",
      )
    ).rows[0]?.id,
);
if (!adminId) throw new Error('Bootstrap admin before starting worker');
const actor = { userId: adminId };
const coordinator = new Coordinator({
  db,
  serviceActor: actor,
  vault,
  platformSlots: slots,
  projectSlots: slots,
  controlSlots,
});
const artifacts = new ArtifactStore(
  process.env.DATA_DIR || '/var/localqa/data',
);
const browser = new BrowserManager();
const modelRepo = new ModelRepository(db, vault);
const options = createWorkerModelOptions({
  transport: globalThis.fetch,
  allowTestStub,
  async load(id, version) {
    if (allowTestStub) {
      const document = await db.actor(
        actor,
        async (client) =>
          (
            await client.query(
              'SELECT document FROM model_profile_versions WHERE profile_id=$1 AND version=$2',
              [id, version],
            )
          ).rows[0]?.document,
      );
      if (!document) throw new Error('Test stub profile not configured');
      return { document, apiKey: null };
    }
    return modelRepo.readVersion(actor, id, version);
  },
});
const shutdownController = new AbortController();
const browserHealthState = { lastLoggedDisconnectedAt: null };
let running = true;
let nextProject = 0;
let stopCandidateVerifier = null;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    running = false;
    if (!shutdownController.signal.aborted) shutdownController.abort(signal);
    stopCandidateVerifier?.();
  });
async function startupBrowserProbe() {
  const probeDirectory = await mkdtemp(
    join(tmpdir(), `localqa-worker-probe-${process.pid}-`),
  );
  const userDataDirectory = join(probeDirectory, 'user-data');
  const artifactsDirectory = join(probeDirectory, 'artifacts');
  let browserContext;
  try {
    await mkdir(artifactsDirectory);
    browserContext = await chromium.launchPersistentContext(userDataDirectory, {
      chromiumSandbox: true,
      artifactsDir: artifactsDirectory,
      ignoreDefaultArgs: ['--disable-dev-shm-usage'],
    });
    const page = await browserContext.newPage();
    const target =
      process.env.WORKER_FIXTURE_URL ||
      'data:text/html,<button id="action">Ready</button>';
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 12000 });
    if (process.env.WORKER_FIXTURE_URL) {
      if (!(await page.title()).includes('LocalQA Test Fixture'))
        throw new Error('Fixture title mismatch');
      await page.getByTestId('tab-btn-details').click({ timeout: 5000 });
      if (!(await page.getByTestId('tab-panel-details').isVisible()))
        throw new Error('Fixture tab action failed');
    } else await page.locator('button').click({ timeout: 5000 });
    const pids = (await readdir('/proc')).filter((pid) => /^\d+$/.test(pid));
    const processes = [];
    for (const pid of pids) {
      try {
        const cmdline = (await readFile(`/proc/${pid}/cmdline`, 'utf8'))
          .split('\0')
          .filter(Boolean);
        if (!cmdline[0]?.includes('chrome')) continue;
        const status = await readFile(`/proc/${pid}/status`, 'utf8');
        processes.push({
          uid: Number(status.match(/^Uid:\s+(\d+)/m)?.[1]),
          seccomp: Number(status.match(/^Seccomp:\s+(\d+)/m)?.[1]),
          noSandbox: cmdline.includes('--no-sandbox'),
        });
      } catch {
        /* short-lived browser process */
      }
    }
    if (
      !processes.length ||
      processes.some((p) => p.uid === 0 || p.seccomp !== 2 || p.noSandbox)
    )
      throw new Error('Chromium sandbox invariant failed');
    await writeFile(
      `${scratch}/sandbox-result.json`,
      JSON.stringify({
        node: process.version,
        uid: process.getuid(),
        url: target,
        action: process.env.WORKER_FIXTURE_URL
          ? 'details-tab.click'
          : 'button.click',
        processes,
        browserVersion: browserContext.browser()?.version(),
        playwright: (
          await import(
            '../../packages/browser/node_modules/playwright/package.json',
            { with: { type: 'json' } }
          )
        ).default.version,
      }),
    );
  } finally {
    try {
      await browserContext?.close();
    } finally {
      // Use a probe-owned directory instead of sweeping /tmp/playwright-*:
      // task contexts may be live while this one-shot probe is running.
      await rm(probeDirectory, { recursive: true, force: true });
    }
  }
  startupBrowserProbeSucceeded = true;
  const persistentHealth = browser.getBrowserHealth?.();
  if (
    !persistentHealth ||
    (persistentHealth.status !== 'disconnected' &&
      !persistentHealth.lastDisconnectedAt)
  )
    await writeFile(`${scratch}/browser-ready`, String(Date.now()));
}
async function capacityHealthProbe() {
  const result = await probePersistentBrowserHealth(browser, {
    scratch,
    state: browserHealthState,
  });
  if (!startupBrowserProbeSucceeded) {
    try {
      await startupBrowserProbe();
    } catch (error) {
      await rm(`${scratch}/browser-ready`, { force: true }).catch(() => {});
      throw error;
    }
    return;
  }

  const health = result.health;
  if (health?.status === 'connected') {
    await writeFile(`${scratch}/browser-ready`, String(Date.now()));
  } else if (health?.status === 'idle' && !health.lastDisconnectedAt) {
    try {
      await access(`${scratch}/browser-ready`);
      await writeFile(`${scratch}/browser-ready`, String(Date.now()));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}
let startupBrowserProbeSucceeded = false;
let startupBrowserProbeSettled = false;
void startupBrowserProbe()
  .catch(async (error) => {
    startupBrowserProbeSucceeded = false;
    await rm(`${scratch}/browser-ready`, { force: true }).catch(() => {});
    console.warn(
      JSON.stringify({
        event: 'worker.startup_browser_probe.failed',
        code: error?.code ?? 'probe_error',
      }),
    );
  })
  .finally(() => {
    startupBrowserProbeSettled = true;
  });
const active = new Set();
const candidateVerifier = new CandidateVerifier(
  db,
  actor,
  browser,
  `${workerId}-candidate`,
  vault,
);
stopCandidateVerifier = () => candidateVerifier.cancelActive();
let candidateFlight = false;
const evidenceMaintenanceAt = new Map();
let lastFrameMaintenanceAt = 0;
const capacityProbes = createCapacityProbeScheduler(capacityHealthProbe, {
  onError(error, { failureCount, retryInMs }) {
    console.warn(
      JSON.stringify({
        event: 'worker.capacity_probe.failed',
        code: error?.code ?? 'probe_error',
        failureCount,
        retryInMs,
      }),
    );
  },
});
try {
  while (running) {
    if (startupBrowserProbeSettled) capacityProbes.startIfDue();
    try {
      if (!(await readiness()))
        throw new Error('Database/schema/data not ready');
      // Safe after a prior Worker crash: periodically remove expired live-only
      // screenshots and temporary captures. Keep it bounded and fail-open for
      // business execution; active frames have fresh mtimes and are untouched.
      if (Date.now() - lastFrameMaintenanceAt >= 10 * 60_000) {
        lastFrameMaintenanceAt = Date.now();
        try {
          const cleaned = await pruneExpiredLiveFrames();
          if (cleaned.removed)
            console.info('Expired live frames cleaned:', cleaned.removed);
        } catch (cause) {
          console.warn(
            'Live frame cleanup skipped:',
            cause?.code ?? 'io_error',
          );
        }
        try {
          const cleanedScratch = await pruneOrphanScratchDirs({
            root: scratch,
          });
          if (cleanedScratch.removed)
            console.info(
              'Orphan scratch directories cleaned:',
              cleanedScratch.removed,
            );
        } catch (cause) {
          console.warn(
            'Orphan scratch cleanup skipped:',
            cause?.code ?? 'io_error',
          );
        }
      }
      // Poll and claim using the storage lease/fencing transaction. Worker.once owns
      // heartbeat, action intents, isolated browser contexts and result submission.
      // This is an advisory queue probe, not a replacement for the fenced
      // Coordinator.claim. It evaluates claimTask's own candidate predicate,
      // and keeps the full active-project list for candidate verification and
      // maintenance. With no due claimable job, avoid creating a pool of empty
      // claim flights; with every flight busy, skip the scan altogether.
      const projectRows = await readClaimableProjectRows(
        db,
        actor,
        claimProbeCandidateSql(),
        {
          platformSlots: slots,
          projectSlots: slots,
          controlSlots,
        },
        {
          probe: active.size < slots + controlSlots,
          onProbeError: (error) => {
            const now = Date.now();
            if (now - probeErrorLog.at < 60_000) {
              probeErrorLog.suppressed++;
              return;
            }
            console.warn(
              JSON.stringify({
                event: 'worker.claim_probe.failed',
                code: error?.code ?? 'probe_error',
                suppressed: probeErrorLog.suppressed,
              }),
            );
            probeErrorLog.at = now;
            probeErrorLog.suppressed = 0;
          },
        },
      );
      const projects = projectRows.map((row) => row.id);
      // Spread each round across projects before offering another slot to one
      // project. Rotate the starting project between rounds to avoid a stable
      // lexicographic winner when total demand exceeds browser capacity.
      // Browser capacity limits children. The control slots (planning and
      // reporting) are leased beside them, so planning still runs while every
      // browser slot is busy.
      const offers = claimableProjectOffers(
        projectRows,
        slots + controlSlots,
        nextProject++,
      );
      for (const [offered, projectId] of offers.entries()) {
        if (!running || active.size >= slots + controlSlots) break;
        const runtime = new RuntimeClient(
          coordinator,
          { projectId, workerId: `${workerId}-${offered}` },
          artifacts,
          options,
        );
        const worker = new Worker({
          runtime,
          browser,
          scratch,
          pollMs: 500,
          heartbeatMs: Number(process.env.JOB_HEARTBEAT_SECONDS || 10) * 1000,
          leaseSeconds: Number(process.env.JOB_LEASE_SECONDS || 45),
        });
        await writeFile(`${scratch}/task-ready`, String(Date.now()));
        const flight = worker.once(shutdownController.signal).catch((error) => {
          console.error('Worker leased task failed:', error.message);
          throw error;
        });
        active.add(flight);
        void flight.finally(() => active.delete(flight)).catch(() => {});
      }
      // Dedicated candidate validation is strictly separate from ordinary
      // approved-run leases. Reserve at most one spare browser slot and never
      // let a draft compete with a slot already occupied by normal work.
      if (
        running &&
        projects.length &&
        !candidateFlight &&
        active.size < slots
      ) {
        candidateFlight = true;
        const candidateProject = projects[nextProject % projects.length];
        const flight = candidateVerifier
          .once(candidateProject)
          .catch(() => {
            console.error('Candidate verifier iteration failed');
          })
          .finally(() => {
            candidateFlight = false;
          });
        active.add(flight);
        void flight.finally(() => active.delete(flight)).catch(() => {});
      }
      // Bounded privacy maintenance: at most 100 aged evidence rows/project
      // per hour. Run only once we have DB readiness, never grant DELETE to
      // ordinary app sessions or active candidate execution leases.
      if (projects.length) {
        const maintenanceProject = projects[nextProject % projects.length];
        if (
          Date.now() - (evidenceMaintenanceAt.get(maintenanceProject) ?? 0) >
          3600_000
        ) {
          await candidateVerifier.pruneExpiredEvidence(maintenanceProject);
          evidenceMaintenanceAt.set(maintenanceProject, Date.now());
        }
      }
      if (!projects.length && (await readiness()))
        await writeFile(`${scratch}/task-ready`, String(Date.now()));
      // Even with no queued job, reaching this point proves the lease-claim
      // path is live; stamp task-ready so readiness reflects actual capability.
      await writeFile(`${scratch}/task-ready`, String(Date.now()));
    } catch (error) {
      console.error('Worker task loop failed:', error.message);
      // Do not clear readiness markers on task-loop errors: task-ready expires
      // itself and browser-ready is owned by the recurring health probe.
    }
    if (running)
      await delay(Number(process.env.JOB_POLL_INTERVAL_MS || 1000), undefined, {
        signal: shutdownController.signal,
      }).catch(() => {});
  }
} finally {
  if (!shutdownController.signal.aborted) shutdownController.abort('SHUTDOWN');
  await rm(`${scratch}/task-ready`, { force: true });
  await Promise.allSettled([...active]);
  await browser.close();
  await db.close();
  vault.dispose();
}
