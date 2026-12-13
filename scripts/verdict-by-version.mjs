#!/usr/bin/env node
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const notes = `Tasks are succeeded execute/explore/reproduce jobs. Cases are distinct non-null case IDs per group.
Shares use all valid, non-invalidated verdicts on completed attempts. A mixed version sequence counts once.
Confirmation = issue_found / all linked reproduction verdicts following a valid issue_found, including blocked verdicts and retries. Filters and version apply to the reproducer, even if the original is older.
Averages include zeroes. Actions count non-capture, non-private-auth steps across all leases. Continuations use agentContinuation.attempts.`;
const usage = `Usage: node scripts/verdict-by-version.mjs [--project UUID] [--since ISO_DATE_OR_TIMESTAMP] [--role executor|explorer|reproducer] [--json]
Reads DATABASE_URL. --since includes jobs finished at or after the supplied time (date only = UTC midnight).
${notes}`;

// The final_valid_verdicts view drops reproductions and superseded executions.
// Keep attempt history. EXISTS avoids multiplying samples by reproduction links.
const sql = `
WITH valid_verdicts AS NOT MATERIALIZED (
  SELECT v.project_id, v.case_id, v.attempt_id, v.document->>'status' AS status,
         v.document->>'reasonCode' AS reason_code
    FROM verdicts v
   WHERE v.valid AND NOT EXISTS (
     SELECT 1 FROM verdict_invalidations i WHERE i.project_id=v.project_id AND i.verdict_id=v.id
   )
)
SELECT j.id AS task_id, j.case_id, j.result->'promptVersion' AS version,
       j.result->'agentContinuation'->>'attempts' AS continuations,
       (SELECT count(*)::int FROM steps s
          JOIN action_intents ai ON ai.id=s.action_id AND ai.task_id=s.task_id
         WHERE s.project_id=j.project_id AND s.run_id=j.run_id AND s.task_id=j.id
           AND ai.auth_session_id IS NULL AND s.document->>'toolName'<>'capture') AS actions,
       v.status, v.reason_code,
       j.role='reproducer' AND EXISTS (
         SELECT 1 FROM reproductions r
           JOIN findings f ON f.project_id=r.project_id AND f.run_id=r.run_id AND f.id=r.finding_id
           JOIN valid_verdicts original ON original.project_id=f.project_id
            AND original.case_id=f.case_id AND original.attempt_id=f.original_attempt_id
          WHERE r.project_id=j.project_id AND r.run_id=j.run_id AND r.task_id=j.id
            AND r.attempt_id=v.attempt_id AND f.case_id=j.case_id AND original.status='issue_found'
       ) AS linked
  FROM jobs j
  LEFT JOIN case_attempts a ON a.project_id=j.project_id AND a.run_id=j.run_id
    AND a.task_id=j.id AND a.case_id=j.case_id AND a.status='completed'
  LEFT JOIN valid_verdicts v ON v.project_id=a.project_id AND v.case_id=a.case_id AND v.attempt_id=a.id
 WHERE j.status='succeeded'
   AND (j.role, COALESCE(j.result->>'stage', j.document->>'summary')) IN
       (('executor','execute'), ('explorer','explore'), ('reproducer','reproduce'))
   AND ($1::uuid IS NULL OR j.project_id=$1)
   AND ($2::timestamptz IS NULL OR j.finished_at >= $2)
   AND ($3::text IS NULL OR j.role=$3)`;

function versionLabel({ version }) {
  const versions = [
    ...new Set(
      [version]
        .flat()
        .filter((v) => typeof v === 'string' && /^mo\.\S+$/.test(v)),
    ),
  ];
  return versions.length > 1
    ? `mixed: ${versions.join(' → ')}`
    : (versions[0] ?? 'unknown');
}

function distribution(samples, field) {
  const groups = Map.groupBy(samples, (row) => row[field] || 'unknown');
  return Object.fromEntries(
    [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, rows]) => [
        name,
        { count: rows.length, share: rows.length / samples.length },
      ]),
  );
}

export function aggregate(rows) {
  return [...Map.groupBy(rows, versionLabel)]
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([promptVersion, group]) => {
      const tasks = [
        ...new Map(group.map((row) => [row.task_id, row])).values(),
      ];
      const average = (field) =>
        tasks.reduce((sum, row) => sum + Number(row[field] ?? 0), 0) /
        tasks.length;
      const samples = group.filter((row) => row.status != null);
      const linked = samples.filter((row) => row.linked);
      const confirmed = linked.filter(
        (row) => row.status === 'issue_found',
      ).length;
      return {
        promptVersion,
        tasks: tasks.length,
        cases: new Set(tasks.map((row) => row.case_id).filter(Boolean)).size,
        verdicts: samples.length,
        status: distribution(samples, 'status'),
        reasonCode: distribution(samples, 'reason_code'),
        confirmation: {
          confirmed,
          samples: linked.length,
          rate: linked.length ? confirmed / linked.length : null,
        },
        avgActions: average('actions'),
        avgContinuations: average('continuations'),
      };
    });
}

function markdown(groups) {
  const escape = (s) =>
    s
      .replaceAll('\\', '\\\\')
      .replaceAll('|', '\\|')
      .replaceAll('<', '&lt;')
      .replace(/[\r\n]+/g, ' ');
  const percent = (n) => `${(n * 100).toFixed(2)}%`;
  const breakdown = (counts) =>
    Object.entries(counts)
      .map(
        ([name, { count, share }]) =>
          `${escape(name)} ${count} (${percent(share)})`,
      )
      .join('<br>') || '—';
  return [
    '| promptVersion | Tasks | Cases | Verdicts | status | reasonCode | Confirmation | Actions/task | Continuations/task |',
    '| --- | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: |',
    ...groups.map((group) => {
      const { confirmed, samples, rate } = group.confirmation;
      const confirmation = samples
        ? `${confirmed}/${samples} (${percent(rate)})`
        : '—';
      return `| ${escape(group.promptVersion)} | ${group.tasks} | ${group.cases} | ${group.verdicts} | ${breakdown(group.status)} | ${breakdown(group.reasonCode)} | ${confirmation} | ${group.avgActions.toFixed(2)} | ${group.avgContinuations.toFixed(2)} |`;
    }),
    '',
    notes,
  ].join('\n');
}

async function readRows(text, values) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const require = createRequire(
    new URL('../packages/storage/package.json', import.meta.url),
  );
  const { Client } = require('pg');
  const client = new Client({ connectionString });
  try {
    await client.connect();
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

export async function run(args, query = readRows) {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: 'string' },
      since: { type: 'string' },
      role: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return usage;
  const { project = null, since = null, role = null } = values;
  if (
    project !== null &&
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(project)
  )
    throw new Error('--project requires a UUID');
  if (role !== null && !['executor', 'explorer', 'reproducer'].includes(role))
    throw new Error('Invalid --role');
  const iso =
    /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/;
  if (
    since !== null &&
    (!iso.test(since) ||
      !Number.isFinite(Date.parse(since)) ||
      !new Date(since.slice(0, 10))
        .toISOString()
        .startsWith(since.slice(0, 10)))
  )
    throw new Error('--since requires an ISO date or timestamp with timezone');
  const groups = aggregate(
    await query(sql, [project, since && new Date(since).toISOString(), role]),
  );
  return values.json ? JSON.stringify(groups, null, 2) : markdown(groups);
}

if (import.meta.main) {
  try {
    console.log(await run(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
