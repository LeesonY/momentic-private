import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createCapacityProbeScheduler } from './worker-capacity-probe.mjs';

const workerEntry = readFileSync(
  new URL('./worker-entry.mjs', import.meta.url),
  'utf8',
);

test('capacity health probes are non-blocking and allow only one in-flight probe', async () => {
  let now = 100_000;
  let releaseProbe;
  let starts = 0;
  const scheduler = createCapacityProbeScheduler(
    () => {
      starts += 1;
      return new Promise((resolve) => {
        releaseProbe = resolve;
      });
    },
    { now: () => now },
  );

  const flight = scheduler.startIfDue();
  assert.ok(flight instanceof Promise);
  assert.equal(scheduler.startIfDue(), null);
  assert.equal(scheduler.state.inFlight, true);

  // The worker can continue its claim-loop work without waiting for this flight.
  let claims = 0;
  claims += 1;
  assert.equal(claims, 1);
  await Promise.resolve();
  assert.equal(starts, 1);
  releaseProbe();
  await flight;

  assert.equal(scheduler.state.inFlight, false);
  assert.equal(scheduler.state.failureCount, 0);
  assert.equal(scheduler.state.nextAt, now + 15_000);
});

test('capacity probe failures back off exponentially, cap, and reset after recovery', async () => {
  let now = 50_000;
  let shouldFail = true;
  const failures = [];
  const scheduler = createCapacityProbeScheduler(
    () => {
      if (shouldFail)
        throw Object.assign(new Error('probe failed'), { code: 'ENOMEM' });
    },
    {
      now: () => now,
      onError: (error, retry) => failures.push({ code: error.code, ...retry }),
    },
  );

  for (const [delay, failureCount] of [
    [15_000, 1],
    [30_000, 2],
    [60_000, 3],
    [60_000, 4],
  ]) {
    const flight = scheduler.startIfDue();
    assert.ok(flight);
    await flight;
    assert.equal(scheduler.state.failureCount, failureCount);
    assert.equal(scheduler.state.nextAt, now + delay);
    assert.equal(failures.at(-1).retryInMs, delay);
    assert.equal(failures.at(-1).failureCount, failureCount);
    assert.equal(failures.at(-1).code, 'ENOMEM');
    assert.equal(
      scheduler.startIfDue(),
      null,
      'retry waits for its scheduled backoff',
    );
    now += delay;
  }

  shouldFail = false;
  await scheduler.startIfDue();
  assert.equal(scheduler.state.failureCount, 0);
  assert.equal(scheduler.state.nextAt, now + 15_000);
  assert.equal(
    scheduler.startIfDue(),
    null,
    'success resumes the normal cadence',
  );
});

test('worker-entry health checks do not launch disposable Chromium in the claim loop', () => {
  const loopStart = workerEntry.indexOf('while (running)');
  const loopEnd = workerEntry.indexOf('\n  }\n} finally {', loopStart);
  assert.ok(loopStart >= 0 && loopEnd > loopStart);
  const taskLoop = workerEntry.slice(loopStart, loopEnd);
  assert.match(taskLoop, /capacityProbes\.startIfDue\(\)/);
  assert.doesNotMatch(taskLoop, /await\s+capacity/);
  assert.equal(
    [...workerEntry.matchAll(/chromium\.launch(?:PersistentContext)?\(/g)]
      .length,
    1,
    'only the one-shot sandbox acceptance probe launches Chromium',
  );

  const startupStart = workerEntry.indexOf(
    'async function startupBrowserProbe()',
  );
  const startupEnd = workerEntry.indexOf(
    '\nasync function capacityHealthProbe()',
    startupStart,
  );
  const startupProbe = workerEntry.slice(startupStart, startupEnd);
  assert.match(
    startupProbe,
    /ignoreDefaultArgs: \['--disable-dev-shm-usage'\]/,
  );
  assert.match(
    startupProbe,
    /mkdtemp\(\s*join\(tmpdir\(\), `localqa-worker-probe-/,
  );
  assert.match(
    startupProbe,
    /rm\(probeDirectory, \{ recursive: true, force: true \}\)/,
  );
  assert.match(workerEntry, /void startupBrowserProbe\(\)/);
});

test('worker shm allocation is 2g in both deployment compose definitions', () => {
  const compose = readFileSync(
    new URL('../docker-compose.yml', import.meta.url),
    'utf8',
  );
  const stack66 = readFileSync(
    new URL('../66/init-next.sh', import.meta.url),
    'utf8',
  );
  const workerComposeStart = compose.indexOf('  worker:\n    image:');
  const devCompose = readFileSync(
    new URL('../docker-compose.dev.yml', import.meta.url),
    'utf8',
  );
  const workerStack66Start = stack66.indexOf('  worker:\n    image:');
  const workerCompose = compose.slice(
    workerComposeStart,
    compose.indexOf('\n  postgres:', workerComposeStart),
  );
  const workerStack66 = stack66.slice(
    workerStack66Start,
    stack66.indexOf('\n  web:', workerStack66Start),
  );
  assert.match(workerCompose, /shm_size: '2g'/);
  assert.match(devCompose, /shm_size: '2g'/);
  assert.match(workerStack66, /shm_size: '2g'/);
});
