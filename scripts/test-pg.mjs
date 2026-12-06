#!/usr/bin/env node
// PostgreSQL 18 integration suite run by `deploy/66/test.sh --suite pg`.
// Each test file gets an isolated empty database on the disposable PostgreSQL
// instance so `AccountsRepository.bootstrap()`, `public` schema migrations, and
// row-level security state never leak across files.
//
// Automatically discovers any `*.pg.integration.mjs` across the repository in
// addition to the curated PG-only integration test list below.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(
  new URL('../packages/storage/package.json', import.meta.url),
);
const pg = require('pg');

const rootDir = fileURLToPath(new URL('..', import.meta.url));

const baseFiles = [
  'packages/storage/test/integration.test.mjs',
  'packages/storage/test/t55-expired-worker-failover.integration.mjs',
  'packages/orchestrator/test/model-circuit.pg.integration.mjs',
  'packages/orchestrator/test/replay-assets.integration.mjs',
  'packages/orchestrator/test/replay-repro-link.integration.mjs',
  'packages/orchestrator/test/repro-priority-grace.integration.mjs',
  'packages/orchestrator/test/repro-transient-retry.integration.mjs',
  'packages/orchestrator/test/stopped-recording.integration.mjs',
  'apps/api/test/model-editing.integration.mjs',
];

const ignoredDirs = new Set([
  'node_modules',
  'dist',
  '.git',
  '.cache',
  '.tmp',
  '.localqa-t01',
  '.evidence',
  'evidence',
  'spikes',
  'test-results',
]);

function discoverPgIntegrationFiles() {
  const found = [];
  const walk = (relDir) => {
    const absDir = join(rootDir, relDir);
    if (!existsSync(absDir)) return;
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (ignoredDirs.has(entry.name)) continue;
      const relPath = posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        walk(relPath);
      } else if (entry.isFile() && entry.name.endsWith('.pg.integration.mjs')) {
        found.push(relPath);
      }
    }
  };
  for (const top of ['packages', 'apps', 'deploy', 'scripts']) {
    walk(top);
  }
  return found;
}

function parseDatabaseUrl(raw) {
  if (!raw?.trim()) {
    throw new Error(
      'DATABASE_URL (or LOCALQA_TEST_DATABASE_URL) is required to run scripts/test-pg.mjs',
    );
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('Invalid PostgreSQL connection URL');
  }
  if (
    !['postgresql:', 'postgres:'].includes(parsed.protocol) ||
    !parsed.hostname ||
    !parsed.username ||
    !parsed.pathname ||
    parsed.pathname === '/'
  ) {
    throw new Error('Invalid PostgreSQL connection URL');
  }
  return parsed;
}

function inspectFileUrlRequirements(file, index) {
  const source = readFileSync(join(rootDir, file), 'utf8');
  const pathMatch = source.match(
    /\.pathname\s*!==\s*['"]\/([a-z0-9_]{1,63})['"]/,
  );
  const hostMatch = source.match(
    /\.hostname\s*!==\s*['"]([a-z0-9.-]{1,63})['"]/,
  );

  let dbName = pathMatch ? pathMatch[1] : '';
  if (!dbName) {
    const base = posix
      .basename(file)
      .replace(/\.(pg\.)?integration\.mjs$/, '')
      .replace(/\.test\.mjs$/, '')
      .replace(/\.mjs$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 36);
    dbName = `localqa_pg_${String(index + 1).padStart(2, '0')}_${base || 'case'}`;
  }
  if (!/^[a-z0-9_]{1,63}$/.test(dbName)) {
    throw new Error(`Invalid generated database identifier: ${dbName}`);
  }
  return {
    dbName,
    requiredHost: hostMatch ? hostMatch[1] : null,
  };
}

function sanitizeChildNodeOptions(raw = '') {
  const cleaned = raw
    .split(/\s+/)
    .filter(
      (token) =>
        token &&
        token !== '--test-reporter=spec' &&
        !token.startsWith('--test-reporter='),
    )
    .join(' ');
  return cleaned;
}

function splitSpecOutput(stdout) {
  const lines = stdout.split(/\r?\n/);
  const bodyLines = [];
  const failingLines = [];
  const counts = {};
  let inFailing = false;

  for (const line of lines) {
    if (line === '✖ failing tests:') {
      inFailing = true;
      continue;
    }
    if (inFailing) {
      failingLines.push(line);
      continue;
    }
    const metric = line.match(
      /^ℹ (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([0-9.]+)$/,
    );
    if (metric) {
      if (metric[1] !== 'duration_ms') {
        counts[metric[1]] = Number(metric[2]);
      }
      continue;
    }
    bodyLines.push(line);
  }

  return {
    body: bodyLines.join('\n').trimEnd(),
    failing: failingLines.join('\n').trim(),
    counts,
  };
}

const rawArgs = process.argv.slice(2);
const extraFlags = rawArgs.filter((arg) => arg.startsWith('-'));
const explicitCliFiles = rawArgs.filter((arg) => !arg.startsWith('-'));

const files =
  explicitCliFiles.length > 0
    ? explicitCliFiles
    : Array.from(new Set([...baseFiles, ...discoverPgIntegrationFiles()]));

for (const file of files) {
  if (!existsSync(join(rootDir, file))) {
    console.error(`Missing PG integration test file: ${file}`);
    process.exit(1);
  }
}

const baseUrl = parseDatabaseUrl(
  process.env.DATABASE_URL || process.env.LOCALQA_TEST_DATABASE_URL,
);
const filePlans = files.map((file, index) => ({
  file,
  ...inspectFileUrlRequirements(file, index),
}));
const controlUrl = new URL(baseUrl.href);
const requestedDbNames = new Set(filePlans.map((plan) => plan.dbName));
if (requestedDbNames.has(controlUrl.pathname.slice(1))) {
  controlUrl.pathname = '/postgres';
}

const reachableHosts = new Map([[baseUrl.hostname, true]]);
async function isHostReachable(host) {
  if (reachableHosts.has(host)) return reachableHosts.get(host);
  try {
    await lookup(host);
    reachableHosts.set(host, true);
    return true;
  } catch {
    reachableHosts.set(host, false);
    return false;
  }
}

const masterHex =
  process.env.LQA_MASTER_KEY &&
  /^[0-9a-fA-F]{64}$/.test(process.env.LQA_MASTER_KEY.trim())
    ? process.env.LQA_MASTER_KEY.trim().toLowerCase()
    : randomBytes(32).toString('hex');
const key1 = Buffer.from(masterHex, 'hex').toString('base64');
const key2 = randomBytes(32).toString('base64');

const kekDir = mkdtempSync(join(tmpdir(), 'localqa-test-pg-'));
chmodSync(kekDir, 0o700);
const kekPath = join(kekDir, 'kek.json');
const kekNextPath = join(kekDir, 'kek-next.json');
writeFileSync(
  kekPath,
  JSON.stringify({ activeVersion: 1, keys: { 1: key1 } }),
  { mode: 0o600 },
);
chmodSync(kekPath, 0o600);
writeFileSync(
  kekNextPath,
  JSON.stringify({ activeVersion: 2, keys: { 1: key1, 2: key2 } }),
  { mode: 0o600 },
);
chmodSync(kekNextPath, 0o600);

const totals = {
  tests: 0,
  suites: 0,
  pass: 0,
  fail: 0,
  cancelled: 0,
  skipped: 0,
  todo: 0,
};
const failingBlocks = [];
let overallFailed = false;
const startedAt = performance.now();

console.log(`PG test files: ${files.length}`);

const adminClient = new pg.Client({ connectionString: controlUrl.href });
try {
  await adminClient.connect();

  for (let index = 0; index < filePlans.length; index += 1) {
    const { file, dbName, requiredHost } = filePlans[index];
    if (!/^[a-z0-9_]{1,63}$/.test(dbName)) {
      throw new Error(`Unsafe database identifier: ${dbName}`);
    }

    const fileUrl = new URL(baseUrl.href);
    fileUrl.pathname = `/${dbName}`;
    if (requiredHost && (await isHostReachable(requiredHost))) {
      fileUrl.hostname = requiredHost;
    }

    await adminClient.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await adminClient.query(`CREATE DATABASE "${dbName}"`);

    try {
      const childEnv = {
        ...process.env,
        DATABASE_URL: fileUrl.href,
        LOCALQA_TEST_DATABASE_URL: fileUrl.href,
        LQA_MASTER_KEY: masterHex,
        MASTER_KEY_FILE: kekPath,
        LOCALQA_TEST_KEK: kekPath,
        LOCALQA_TEST_NEXT_KEK: kekNextPath,
      };
      delete childEnv.DATABASE_URL_FILE;
      const cleanedNodeOptions = sanitizeChildNodeOptions(
        process.env.NODE_OPTIONS,
      );
      if (cleanedNodeOptions) {
        childEnv.NODE_OPTIONS = cleanedNodeOptions;
      } else {
        delete childEnv.NODE_OPTIONS;
      }

      console.log(`\n# [${index + 1}/${files.length}] ${file} (${dbName})`);
      const result = spawnSync(
        process.execPath,
        [
          '--test',
          '--test-reporter=spec',
          '--test-concurrency=1',
          ...extraFlags,
          file,
        ],
        {
          cwd: rootDir,
          env: childEnv,
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      if (result.error) throw result.error;

      const stdout = result.stdout ?? '';
      const stderr = result.stderr ?? '';
      const { body, failing, counts } = splitSpecOutput(stdout);

      if (body) {
        console.log(body);
      }
      if (stderr.trim()) {
        console.error(stderr.trimEnd());
      }

      const hasSummary =
        typeof counts.tests === 'number' &&
        typeof counts.pass === 'number' &&
        typeof counts.fail === 'number';

      if (hasSummary) {
        totals.tests += counts.tests ?? 0;
        totals.suites += counts.suites ?? 0;
        totals.pass += counts.pass ?? 0;
        totals.fail += counts.fail ?? 0;
        totals.cancelled += counts.cancelled ?? 0;
        totals.skipped += counts.skipped ?? 0;
        totals.todo += counts.todo ?? 0;
      }

      if (result.status !== 0 || (counts.fail ?? 0) > 0) {
        overallFailed = true;
        if (!hasSummary) {
          totals.tests += 1;
          totals.fail += 1;
        } else if ((counts.fail ?? 0) === 0) {
          totals.fail += 1;
        }
        const details = [];
        if (failing) details.push(failing);
        if (failing.includes("'test failed'") && body.trim()) {
          details.push(body.trim());
        }
        if (stderr.trim()) details.push(stderr.trim());
        if (details.length === 0) {
          details.push(
            `test at ${file}:1:1\n✖ ${file} (exit=${result.status ?? result.signal ?? 1})`,
          );
        }
        failingBlocks.push(details.join('\n'));
      }
    } finally {
      await adminClient
        .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
        .catch(() => {});
    }
  }
} finally {
  await adminClient.end().catch(() => {});
  rmSync(kekDir, { recursive: true, force: true });
}

const durationMs = performance.now() - startedAt;
console.log(`ℹ tests ${totals.tests}`);
console.log(`ℹ suites ${totals.suites}`);
console.log(`ℹ pass ${totals.pass}`);
console.log(`ℹ fail ${totals.fail}`);
console.log(`ℹ cancelled ${totals.cancelled}`);
console.log(`ℹ skipped ${totals.skipped}`);
console.log(`ℹ todo ${totals.todo}`);
console.log(`ℹ duration_ms ${durationMs.toFixed(3)}`);

if (failingBlocks.length > 0) {
  console.log('\n✖ failing tests:\n');
  console.log(failingBlocks.join('\n\n'));
}

process.exit(overallFailed ? 1 : 0);
