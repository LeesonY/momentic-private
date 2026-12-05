import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  parseContract,
  type Run,
  type SessionReport,
  type BrowserSnapshot,
  type CaseRecord,
  type Finding,
} from '@localqa/contracts';
import { sanitizeText } from '@localqa/browser';
import { DomainError, displayUrl, smokeCase } from '@localqa/domain';
import { appendEvent, hashPayload, StorageError } from '@localqa/storage';
import type { Coordinator, JobRow } from './core.js';
import {
  reviewSessionProposal,
  sessionEntryUrl,
  type SessionSource,
} from './session-planning.js';
import { mergeSessionFindings } from './session-findings.js';
import { planningNodes, sessionModelContext } from './session-schemas.js';
import {
  RETEST_LIMIT,
  closeRetests,
  refreshRetests,
  type RetestTarget,
} from './session-retests.js';
import {
  readCaseRetries,
  retrySessionCases,
  type CaseRetryState,
} from './session-retries.js';

/** Each round adds at most 4 cases, so 100+ case sessions need many rounds;
 * budgets bound the cost. History keeps only the latest rounds. */
export const SESSION_ROUND_LIMIT = 1000;
export const SESSION_HISTORY_LIMIT = 64;
/**
 * A malformed/unauthorized planner round no longer ends the session: up to two
 * consecutive invalid rounds are retried. The third consecutive invalid round
 * stops planning and finalizes, so a broken provider cannot loop or bill
 * forever. Any accepted round clears the streak.
 */
export const INVALID_PLAN_STREAK_LIMIT = 3;
/** Earlier runs' findings offered to the planner for cross-run linking. */
export const KNOWN_FINDING_LIMIT = 30;
/** Assumptions kept on the session report, newest last. */
const SESSION_ASSUMPTION_LIMIT = 30;
type PlanFailureCode =
  | 'MODEL_OUTPUT_TRUNCATED'
  | 'VALIDATION_ERROR'
  | 'TARGET_NOT_ALLOWED'
  /** action=dispatch with nothing to dispatch; asked again once. */
  | 'EMPTY_DISPATCH';
/** Schema-path hints only; never model text, values or credentials. */
const SCHEMA_PATH_HINT = /^[A-Za-z0-9_./*:-]{1,200}$/;

function planFailure(
  reasonCode: PlanFailureCode,
  schemaErrors: readonly string[] | undefined,
): PlanFailure {
  if (schemaErrors === undefined) return { reasonCode, schemaErrors: [] };
  if (!Array.isArray(schemaErrors) || schemaErrors.length > 6)
    throw new StorageError('VALIDATION_ERROR');
  const checked: string[] = [];
  for (const entry of schemaErrors) {
    if (typeof entry !== 'string' || !SCHEMA_PATH_HINT.test(entry))
      throw new StorageError('VALIDATION_ERROR');
    checked.push(entry);
  }
  return { reasonCode, schemaErrors: checked };
}

export interface PlanFailure {
  reasonCode: PlanFailureCode;
  schemaErrors: string[];
  /** The model service refused the request (HTTP 4xx); there was no output. */
  providerStatus?: number;
}
const clean = (value: string) =>
  sanitizeText(value).replace(
    /((?:密码|口令|password|secret|api[_ -]?key)\s*[:：=]\s*)\S+/gi,
    '$1[redacted]',
  );
/** Gaps restated with other spacing or punctuation are one gap; the first
 * wording is kept, in order. Each is bounded by the contract (2000). */
export function distinctGaps(gaps: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const gap of gaps) {
    const text = clean(gap).trim().slice(0, 2000);
    const key = text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
    if (key && !seen.has(key)) seen.set(key, text);
  }
  return [...seen.values()];
}

interface ObservedExplorations {
  exploredUrls: string[];
  signedOutExploredUrls: string[];
  byTask: Map<string, string[]>;
}

async function observedExplorationUrls(
  client: PoolClient,
  run: Run,
  jobs: readonly JobRow[],
): Promise<ObservedExplorations> {
  const explorers = jobs.filter(
    (job) =>
      job.role === 'explorer' &&
      !['queued', 'running', 'waiting'].includes(job.status),
  );
  if (!explorers.length)
    return {
      exploredUrls: [],
      signedOutExploredUrls: [],
      byTask: new Map(),
    };
  const byId = new Map(explorers.map((job) => [job.id, job]));
  const rows =
    // Every tick advances the session: read three fields, not the snapshot.
    (
      await client.query<{
        task_id: string;
        display_url: string | null;
        redacted: boolean | null;
        sign_in: boolean;
      }>(
        `SELECT task_id,document->>'displayUrl' AS display_url,
              (document->>'redacted')::boolean AS redacted,
              auth_session_id IS NOT NULL AS sign_in
       FROM page_snapshots
       WHERE project_id=$1 AND run_id=$2 AND task_id=ANY($3::uuid[])
       ORDER BY task_id,document->>'capturedAt',id`,
        [run.projectId, run.id, explorers.map((job) => job.id)],
      )
    ).rows;
  const signedIn = new Set<string>();
  const signedOut = new Set<string>();
  const seen = new Map<string, Set<string>>();
  const pastSignIn = new Set<string>();
  for (const { task_id: taskId, display_url: shown, redacted, sign_in } of rows) {
    if (!byId.has(taskId) || redacted !== true || typeof shown !== 'string')
      continue;
    try {
      const url = displayUrl(shown);
      const job = byId.get(taskId)!;
      // Every page a snapshot shows was seen, sign-in pages included (the
      // last sign-in snapshot is often the landing page after signing in).
      (job.result?.['signedOut'] === true ? signedOut : signedIn).add(url);
      const urls = seen.get(taskId) ?? new Set<string>();
      urls.add(url);
      seen.set(taskId, urls);
      if (!sign_in) pastSignIn.add(taskId);
    } catch {
      // A malformed snapshot URL cannot prove that a page was observed.
    }
  }
  // The task's own target counts as explored only when the task got past
  // signing in or a snapshot shows that very address. A target that
  // redirected elsewhere is then not dispatched again, and a sign-in that
  // never left the login page does not mark the target as seen.
  const byTask = new Map<string, string[]>();
  for (const [taskId, urls] of seen) {
    const job = byId.get(taskId)!;
    const entry = job.result?.['entryUrl'];
    let target: string | null = null;
    try {
      target = typeof entry === 'string' ? displayUrl(entry) : null;
    } catch {
      target = null;
    }
    if (!pastSignIn.has(taskId) && !(target && urls.has(target))) continue;
    if (target)
      (job.result?.['signedOut'] === true ? signedOut : signedIn).add(target);
    byTask.set(taskId, [...urls]);
  }
  return {
    exploredUrls: [...signedIn],
    signedOutExploredUrls: [...signedOut],
    byTask,
  };
}

function retainVerifiedOrder(
  previous: readonly string[],
  observed: readonly string[],
): string[] {
  const remaining = new Set(observed);
  const retained = previous.filter((url) => {
    if (!remaining.has(url)) return false;
    remaining.delete(url);
    return true;
  });
  return [...retained, ...[...remaining].sort()];
}

function reconcileExploredUrls(
  session: SessionReport,
  observed: Pick<
    ObservedExplorations,
    'exploredUrls' | 'signedOutExploredUrls'
  >,
): SessionReport {
  const previousExplored = session.exploredUrls ?? [];
  const previousSignedOut = session.signedOutExploredUrls ?? [];
  const exploredUrls = retainVerifiedOrder(
    previousExplored,
    observed.exploredUrls,
  );
  const signedOutExploredUrls = retainVerifiedOrder(
    previousSignedOut,
    observed.signedOutExploredUrls,
  );
  if (
    JSON.stringify(exploredUrls) === JSON.stringify(previousExplored) &&
    JSON.stringify(signedOutExploredUrls) ===
      JSON.stringify(previousSignedOut) &&
    (session.signedOutExploredUrls !== undefined ||
      !signedOutExploredUrls.length)
  )
    return session;
  return {
    ...session,
    exploredUrls,
    ...(session.signedOutExploredUrls !== undefined ||
    signedOutExploredUrls.length
      ? { signedOutExploredUrls }
      : {}),
  };
}

function observationUrlsInPlanContext(context: SessionContext): string[] {
  const projection = sessionModelContext(context, 'plan');
  const urls = new Set<string>();
  const observations = projection['observations'];
  if (Array.isArray(observations))
    for (const observation of observations) {
      if (!observation || typeof observation !== 'object') continue;
      const url = (observation as Record<string, unknown>)['displayUrl'];
      if (typeof url === 'string') urls.add(url);
    }

  // The planner also receives observation citations in sources[]. The legacy
  // context compactor keeps up to eight sources independently of observations,
  // so a fifth page can be absent from observations but still present here.
  const sources = projection['sources'];
  if (!Array.isArray(sources)) return [...urls];
  const snapshots = new Map(
    context.observations.map((observation) => [
      `observation:${observation.snapshotId}`,
      observation,
    ]),
  );
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const row = source as Record<string, unknown>;
    if (typeof row['ref'] !== 'string' || typeof row['text'] !== 'string')
      continue;
    const observation = snapshots.get(row['ref']);
    if (
      observation &&
      row['text'].includes(JSON.stringify(observation.displayUrl))
    )
      urls.add(observation.displayUrl);
  }
  return [...urls];
}

export interface SessionContext {
  session: SessionReport;
  targetUrl: string;
  sources: SessionSource[];
  observations: Array<
    Pick<
      BrowserSnapshot,
      'snapshotId' | 'displayUrl' | 'title' | 'responseStatus' | 'truncated'
    > & {
      nodes: Array<
        Pick<
          BrowserSnapshot['nodes'][number],
          | 'nodeId'
          | 'role'
          | 'name'
          | 'text'
          | 'value'
          | 'relatedNodeId'
          | 'placeholder'
          | 'invalid'
          | 'focused'
          | 'selected'
        >
      >;
    }
  >;
  cases: CaseRecord[];
  caseRetries?: CaseRetryState;
  findings: Finding[];
  /** Unique problems reported by earlier runs of this project, newest first.
   * Loaded only while this run has a finding not yet merged or linked. */
  knownFindings?: Finding[];
  /** Earlier problems now marked fixed (closed in review, or resolved/closed
   * in ZenTao) that this session has not re-checked yet. */
  retestFindings?: RetestTarget[];
  activeTasks: Array<{
    id: string;
    role: JobRow['role'];
    status: JobRow['status'];
    caseId: string | null;
    summary: string;
  }>;
  /** In-flight explorers reserve budget but do not count as explored. */
  pendingExploreTargets: Array<{ url: string; signedOut: boolean }>;
  concurrency: number;
  remainingCases: number;
  remainingPages: number;
  /** Per-case action cap the planner must fit each case into. */
  maxActionsPerCase?: number;
  actionPolicy: Run['effectiveConfig']['actionPolicy'];
  taskIntent: Run['effectiveConfig']['taskIntent'];
  writeScope: readonly string[];
  assertionCapabilities: {
    structuredOutput: boolean;
    nativeTools: boolean;
    imageInput: boolean;
  };
  /** Run-bound login configuration and this session's self sign-in results.
   * Names and outcome text only: credential values never enter the context. */
  signIn: {
    configured: boolean;
    profileName: string | null;
    sharingPolicy: 'exclusive_run' | 'shared_state' | null;
    succeeded: number;
    failed: number;
    lastFailure: string | null;
  };
}

/** A task's sign-in report in words, without exposing credentials. */
export function loginReportText(report: {
  reasonCode: string | null;
  detail: string | null;
}): string {
  if (report.detail) return clean(report.detail).slice(0, 300);
  const code = report.reasonCode ?? 'AUTH_FAILED';
  if (code === 'MODEL_TIMEOUT') return '登录代理调用模型超时，没能完成登录。';
  if (code.startsWith('MODEL_') || code === 'RATE_LIMITED')
    return `登录代理调用模型失败（${code}），没能完成登录。`;
  if (code === 'AGENT_STEP_LIMIT') return '登录代理在步数上限内没能完成登录。';
  if (code === 'OTP_UNAVAILABLE') return '需要验证码，但没有拿到。';
  if (code === 'AUTH_INTERRUPTED') return '登录过程被中断。';
  if (code === 'POLICY_DENIED')
    return '登录时页面发出的请求被网络策略拦截（超出登录配置声明的登录页/认证域名），没能完成登录。';
  if (code === 'BROWSER_UNAVAILABLE')
    return '登录页或认证服务连接失败（超时或不可达），没能完成登录。';
  if (code === 'TARGET_NOT_ALLOWED')
    return '登录地址或跳转目标不在登录配置声明的域名范围内，没能完成登录。';
  return `登录没有完成（${code}）。`;
}

/** Model proposes work; transactions own IDs, quotas, source checks and dispatch. */
export class SessionAgent {
  constructor(private coordinator: Coordinator) {}
  async initialize(client: PoolClient, run: Run, brief: string): Promise<void> {
    const document = parseContract('SessionReport', {
      objective: clean(brief),
      round: 0,
      status: 'planning',
      plan: '',
      caseIds: [],
      exploredUrls: [],
      coverageGaps: [],
      summary: '',
      history: [],
    });
    await client.query(
      'INSERT INTO run_sessions(project_id,run_id,document) VALUES($1,$2,$3)',
      [run.projectId, run.id, document],
    );
    await appendEvent(
      client,
      run.projectId,
      run.id,
      'session.updated',
      document,
    );
  }
  async read(client: PoolClient, run: Run): Promise<SessionReport | null> {
    const row = (
      await client.query<{ document: unknown }>(
        'SELECT document FROM run_sessions WHERE project_id=$1 AND run_id=$2',
        [run.projectId, run.id],
      )
    ).rows[0];
    return row ? parseContract('SessionReport', row.document) : null;
  }
  async write(
    client: PoolClient,
    run: Run,
    document: SessionReport,
  ): Promise<void> {
    const checked = parseContract('SessionReport', document);
    await client.query(
      'UPDATE run_sessions SET document=$3 WHERE project_id=$1 AND run_id=$2',
      [run.projectId, run.id, checked],
    );
    await appendEvent(
      client,
      run.projectId,
      run.id,
      'session.updated',
      checked,
    );
  }
  async context(client: PoolClient, run: Run): Promise<SessionContext | null> {
    let session = await this.read(client, run);
    if (!session) return null;
    const explorerJobs = (
      await client.query<JobRow>(
        "SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND role='explorer'",
        [run.projectId, run.id],
      )
    ).rows;
    const observed = await observedExplorationUrls(client, run, explorerJobs);
    session = reconcileExploredUrls(session, observed);
    const sources: SessionSource[] = session.objective.trim()
      ? [
          {
            kind: 'user_spec',
            ref: `brief:${hashPayload(session.objective)}`,
            text: session.objective,
          },
        ]
      : [];
    const messages = (
      await client.query<{ id: string; redacted_text: string }>(
        'SELECT id,redacted_text FROM run_messages WHERE project_id=$1 AND run_id=$2 AND actor_id IS NOT NULL AND context_version<=$3 ORDER BY created_at DESC LIMIT 5',
        [run.projectId, run.id, run.contextVersion],
      )
    ).rows;
    for (const message of messages)
      sources.push({
        kind: 'user_spec',
        ref: `message:${message.id}`,
        text: clean(message.redacted_text),
      });
    const knowledge = (
      await client.query<{
        id: string;
        document: { text?: string; sourceRef?: string };
      }>(
        'SELECT v.id,v.document FROM run_knowledge_bindings b JOIN knowledge_versions v ON v.id=b.knowledge_version_id AND v.project_id=b.project_id WHERE b.project_id=$1 AND b.run_id=$2',
        [run.projectId, run.id],
      )
    ).rows;
    for (const row of knowledge)
      if (row.document.text)
        sources.push({
          kind: 'project_knowledge',
          ref: `knowledge:${row.id}`,
          text: clean(row.document.text).slice(0, 4000),
        });
    const snapshots = (
      await client.query<{ document: BrowserSnapshot }>(
        `SELECT document FROM page_snapshots WHERE project_id=$1 AND run_id=$2 ORDER BY document->>'capturedAt' DESC,id LIMIT 12`,
        [run.projectId, run.id],
      )
    ).rows;
    const observations: SessionContext['observations'] = [];
    const urls = new Set<string>();
    for (const { document: snapshot } of snapshots) {
      if (urls.has(snapshot.displayUrl)) continue;
      urls.add(snapshot.displayUrl);
      const observed = {
        snapshotId: snapshot.snapshotId,
        displayUrl: snapshot.displayUrl,
        title: snapshot.title,
        responseStatus: snapshot.responseStatus,
        truncated: snapshot.truncated,
        nodes: planningNodes(
          snapshot.nodes.filter((n) => n.visible),
          60,
        ).map((n) => ({
          // nodeId keeps the relatedNodeId references resolvable.
          nodeId: n.nodeId,
          role: n.role,
          name: clean(n.name).slice(0, 160),
          text: clean(n.text).slice(0, 240),
          ...(n.value !== undefined
            ? { value: clean(n.value).slice(0, 120) }
            : {}),
          ...(n.relatedNodeId ? { relatedNodeId: n.relatedNodeId } : {}),
          ...(n.placeholder
            ? { placeholder: clean(n.placeholder).slice(0, 120) }
            : {}),
          ...(n.invalid ? { invalid: true } : {}),
          ...(n.focused ? { focused: true } : {}),
          ...(n.selected ? { selected: true } : {}),
        })),
      };
      observations.push(observed);
      sources.push({
        kind: 'inferred',
        ref: `observation:${snapshot.snapshotId}`,
        text: JSON.stringify(observed),
      });
    }
    const rows = (
      await client.query<{
        definition: unknown;
        verdict: unknown;
        outcome: string;
      }>(
        `SELECT c.document AS definition,v.document AS verdict,COALESCE(v.document->>'status',
         CASE WHEN EXISTS(SELECT 1 FROM case_attempts a WHERE a.project_id=c.project_id AND a.case_id=c.id AND a.status IN ('running','completed','interrupted','cancelled')) THEN 'inconclusive' ELSE 'not_run' END) AS outcome
       FROM run_cases c LEFT JOIN final_valid_verdicts v ON v.project_id=c.project_id AND v.case_id=c.id
       WHERE c.project_id=$1 AND c.run_id=$2 ORDER BY c.id`,
        [run.projectId, run.id],
      )
    ).rows;
    const cases = rows.map((row) =>
      parseContract('CaseRecord', { ...row, verdict: row.verdict ?? null }),
    );
    const findings = (
      await client.query<{ document: unknown }>(
        'SELECT document FROM findings WHERE project_id=$1 AND run_id=$2 ORDER BY id',
        [run.projectId, run.id],
      )
    ).rows.map((row) => parseContract('Finding', row.document));
    // Earlier runs' unique problems, so a finding seen again is linked instead
    // of being reviewed again every release. Nothing to compare while every
    // finding of this run is already merged or linked.
    const unlinked = findings.some(
      (finding) =>
        finding.triageDisposition !== 'duplicate' &&
        !finding.duplicateOf &&
        !finding.knownFindingId &&
        !finding.recurrenceOf,
    );
    const knownFindings = unlinked
      ? (
          await client.query<{ document: unknown }>(
            `SELECT f.document FROM findings f
             JOIN runs r ON r.project_id=f.project_id AND r.id=f.run_id
             WHERE f.project_id=$1 AND f.run_id<>$2
               AND COALESCE(f.document->>'triageDisposition','open')<>'duplicate'
               AND f.document->>'duplicateOf' IS NULL
               AND f.document->>'knownFindingId' IS NULL
             ORDER BY r.created_at DESC,f.id LIMIT $3`,
            [run.projectId, run.id, KNOWN_FINDING_LIMIT],
          )
        ).rows.map((row) => parseContract('Finding', row.document))
      : [];
    // Earlier problems marked fixed since, not yet re-checked by this session,
    // not verified (or seen back) by another one, and not already recurred.
    const claimed = new Set((session.retests ?? []).map((r) => r.findingId));
    const toTarget = (
      row: { document: unknown; first_case: unknown },
      requested: boolean,
    ): RetestTarget => {
      const finding = parseContract('Finding', row.document);
      const first = row.first_case
        ? parseContract('CaseDefinition', row.first_case)
        : null;
      return {
        finding,
        entryUrl: first ? sessionEntryUrl(first, run.targetUrl) : null,
        requiresLogin: first ? first.requiresLogin !== false : true,
        ...(requested ? { requested: true } : {}),
      };
    };
    // A retest session re-checks only the problems it was started for, in
    // whatever state they are.
    const requestedIds = run.effectiveConfig.retestFindingIds ?? [];
    // The report keeps 50 retests; past that, claims would be forgotten and
    // problems re-checked again, so stop offering new ones.
    const retestRoom = claimed.size < 50;
    const retestFindings: RetestTarget[] = !retestRoom
      ? []
      : (requestedIds.length
          ? (
              await client.query<{ document: unknown; first_case: unknown }>(
                `SELECT f.document, c.document AS first_case FROM findings f
               LEFT JOIN run_cases c ON c.project_id=f.project_id
                 AND c.id::text=f.document->'caseIds'->>0
               WHERE f.project_id=$1 AND f.run_id<>$2 AND f.id = ANY($3::uuid[])
               ORDER BY f.id`,
                [run.projectId, run.id, requestedIds],
              )
            ).rows.map((row) => toTarget(row, true))
          : (
              await client.query<{
                document: unknown;
                first_case: unknown;
              }>(
                `SELECT f.document, c.document AS first_case FROM findings f
             JOIN runs r ON r.project_id=f.project_id AND r.id=f.run_id
             LEFT JOIN run_cases c ON c.project_id=f.project_id
               AND c.id::text=f.document->'caseIds'->>0
             WHERE f.project_id=$1 AND f.run_id<>$2
               AND COALESCE(f.document->>'triageDisposition','open')<>'duplicate'
               AND f.document->>'duplicateOf' IS NULL
               AND (f.document->>'triageDisposition'='closed'
                 OR (f.document->'externalIssue'->>'status' IN ('resolved','closed')
                   AND f.document->'externalIssue'->>'resolution'='fixed'))
               AND NOT EXISTS (SELECT 1 FROM findings g WHERE g.project_id=f.project_id
                 AND g.document->>'recurrenceOf'=f.id::text)
               AND NOT EXISTS (SELECT 1 FROM run_sessions s WHERE s.project_id=f.project_id
                 AND s.run_id<>$2 AND run_visible(s.project_id,s.run_id) AND (
                   s.document->'retests' @> jsonb_build_array(jsonb_build_object('findingId',f.id::text,'outcome','fixed'))
                   OR s.document->'retests' @> jsonb_build_array(jsonb_build_object('findingId',f.id::text,'outcome','recurred'))))
             ORDER BY r.created_at DESC,f.id LIMIT $3`,
                [run.projectId, run.id, RETEST_LIMIT + claimed.size],
              )
            ).rows.map((row) => toTarget(row, false))
        )
          .filter((target) => !claimed.has(target.finding.id))
          .slice(0, Math.max(0, Math.min(RETEST_LIMIT, 50 - claimed.size)));
    const activeJobRows = (
      await client.query<JobRow>(
        "SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2 AND role IN ('explorer','executor','reproducer') AND status IN ('queued','running','waiting') ORDER BY available_at,id",
        [run.projectId, run.id],
      )
    ).rows;
    const activeTasks = activeJobRows.map((job) => ({
      id: job.id,
      role: job.role,
      status: job.status,
      caseId: job.case_id,
      summary: clean(job.document.summary).slice(0, 200),
    }));
    const pendingExploreTargets = activeJobRows.flatMap((job) => {
      const url = job.result?.['entryUrl'];
      return job.role === 'explorer' &&
        job.document.summary === 'explore' &&
        typeof url === 'string'
        ? [{ url, signedOut: job.result?.['signedOut'] === true }]
        : [];
    });
    const exploredIn = new Set(session.exploredUrls.map(displayUrl));
    const exploredOut = new Set(
      (session.signedOutExploredUrls ?? []).map(displayUrl),
    );
    const pendingExploreKeys = new Set<string>();
    for (const target of pendingExploreTargets) {
      try {
        const url = displayUrl(target.url);
        if (!(target.signedOut ? exploredOut : exploredIn).has(url))
          pendingExploreKeys.add(`${target.signedOut ? 'out' : 'in'}:${url}`);
      } catch {
        // Invalid task input does not consume a page slot.
      }
    }
    const binding = run.effectiveConfig.models.assertion;
    const profile = (
      await client.query<{ document: unknown }>(
        'SELECT document FROM model_profile_versions WHERE profile_id=$1 AND version=$2',
        [binding.profileId, binding.version],
      )
    ).rows[0];
    const assertionCapabilities = profile
      ? parseContract('ModelProfile', profile.document).capabilities
      : { structuredOutput: false, nativeTools: false, imageInput: false };
    // The run's frozen login profile, if it is still usable. Only the display
    // name and sharing policy are read; secrets live in the write-only vault.
    const signInProfile = (
      await client.query<{
        name: string | null;
        sharing_policy: string | null;
      }>(
        `SELECT v.document->>'name' AS name,
                v.document->>'sharingPolicy' AS sharing_policy
         FROM runs r
         JOIN auth_profiles p ON p.project_id=r.project_id
           AND p.id=r.auth_profile_id AND p.deleted_at IS NULL
           AND NOT p.revoked
         JOIN auth_profile_versions v ON v.project_id=p.project_id
           AND v.auth_profile_id=p.id AND v.version=r.auth_profile_version
         WHERE r.project_id=$1 AND r.id=$2
           AND v.document->>'status'='active'
           AND v.document->>'mode'<>'none'`,
        [run.projectId, run.id],
      )
    ).rows[0];
    // Server-verified self sign-ins are successes; the Worker marks a task's
    // blocked sign-in report with signInFailure so a failure that never got an
    // auth session (e.g. account contention) is counted too.
    const signInSucceeded =
      (
        await client.query<{ succeeded: number }>(
          "SELECT count(*)::integer AS succeeded FROM auth_execution_sessions WHERE project_id=$1 AND run_id=$2 AND purpose='initializer' AND end_reason='signed_in'",
          [run.projectId, run.id],
        )
      ).rows[0]?.succeeded ?? 0;
    const signInFailures = (
      await client.query<{ failed: number; last_failure: string | null }>(
        `SELECT count(*)::integer AS failed,
                (array_agg(j.result->'signInFailure'->>'text'
                  ORDER BY j.finished_at DESC NULLS LAST,j.id DESC))[1] AS last_failure
         FROM jobs j
         WHERE j.project_id=$1 AND j.run_id=$2
           AND j.role IN ('explorer','executor','reproducer')
           AND j.result ? 'signInFailure'`,
        [run.projectId, run.id],
      )
    ).rows[0];
    const sharingPolicy =
      signInProfile?.sharing_policy === 'exclusive_run' ||
      signInProfile?.sharing_policy === 'shared_state'
        ? signInProfile.sharing_policy
        : null;
    return {
      session,
      targetUrl: run.targetUrl,
      sources,
      observations,
      cases,
      caseRetries: await readCaseRetries(client, run),
      findings,
      ...(knownFindings.length ? { knownFindings } : {}),
      ...(retestFindings.length ? { retestFindings } : {}),
      activeTasks,
      pendingExploreTargets,
      concurrency: run.effectiveConfig.budget.concurrency,
      remainingCases: Math.max(
        0,
        run.effectiveConfig.budget.maxCases - cases.length,
      ),
      remainingPages: Math.max(
        0,
        run.effectiveConfig.budget.maxPages -
          session.exploredUrls.length -
          (session.signedOutExploredUrls?.length ?? 0) -
          pendingExploreKeys.size,
      ),
      maxActionsPerCase: run.effectiveConfig.budget.maxActionsPerCase,
      actionPolicy: run.effectiveConfig.actionPolicy,
      taskIntent: run.effectiveConfig.taskIntent ?? 'flow',
      writeScope: run.effectiveConfig.writeScope ?? [],
      assertionCapabilities,
      signIn: {
        configured: Boolean(
          run.effectiveConfig.authProfileVersion !== null && signInProfile,
        ),
        profileName: signInProfile?.name
          ? clean(signInProfile.name).slice(0, 120)
          : null,
        sharingPolicy,
        succeeded: signInSucceeded,
        failed: signInFailures?.failed ?? 0,
        lastFailure: signInFailures?.last_failure ?? null,
      },
    };
  }
  async applyPlan(
    client: PoolClient,
    run: Run,
    job: JobRow,
    input: unknown,
    plannerFailureCode?: string,
    plannerFailureHint?: readonly string[],
    plannerProviderStatus?: number,
  ): Promise<void> {
    if (job.role !== 'coordinator' || job.result?.['stage'] !== 'plan')
      throw new StorageError('FORBIDDEN');
    await client.query(
      'SELECT run_id FROM run_sessions WHERE project_id=$1 AND run_id=$2 FOR UPDATE',
      [run.projectId, run.id],
    );
    const context = await this.context(client, run);
    if (!context || context.session.round !== job.result['sessionRound'])
      throw new StorageError('VERSION_CONFLICT');
    let accepted: ReturnType<typeof reviewSessionProposal>;
    let fallbackToTechnicalSmoke = false;
    /** Set when this round's planner output was not acceptable as a plan. */
    let invalidPlan: PlanFailure | null = null;
    // A hint is only meaningful together with a trusted failure code.
    if (plannerFailureCode === undefined && plannerFailureHint !== undefined)
      throw new StorageError('VALIDATION_ERROR');
    if (
      plannerProviderStatus !== undefined &&
      (plannerFailureCode === undefined ||
        !Number.isInteger(plannerProviderStatus) ||
        plannerProviderStatus < 400 ||
        plannerProviderStatus > 499)
    )
      throw new StorageError('VALIDATION_ERROR');
    if (plannerFailureCode !== undefined) {
      // Failure codes are emitted by the trusted model gateway, not inferred
      // from model text. Provider/network/billing failures must NOT fall back.
      if (
        input !== undefined ||
        !['MODEL_OUTPUT_TRUNCATED', 'VALIDATION_ERROR'].includes(
          plannerFailureCode,
        )
      )
        throw new StorageError('VALIDATION_ERROR');
      if (plannerFailureHint !== undefined)
        invalidPlan = planFailure(
          plannerFailureCode as PlanFailureCode,
          plannerFailureHint,
        );
      else
        invalidPlan = {
          reasonCode: plannerFailureCode as PlanFailureCode,
          schemaErrors: [],
        };
      if (invalidPlan && plannerProviderStatus !== undefined)
        invalidPlan = { ...invalidPlan, providerStatus: plannerProviderStatus };
      // Say what happened: a refused request had no output to be invalid.
      const rejected =
        plannerProviderStatus === undefined
          ? null
          : `模型服务拒绝了规划请求（HTTP ${plannerProviderStatus}），没有得到 AI 规划`;
      // Recover once by exploring the server-authorized entry URL.
      // A repeated planner failure still uses immutable technical smoke.
      const exploreBeforeFallback =
        context.session.round === 1 &&
        context.session.exploredUrls.length === 0 &&
        context.remainingPages > 0 &&
        run.effectiveConfig.taskIntent !== 'plan';
      fallbackToTechnicalSmoke =
        !exploreBeforeFallback &&
        context.cases.length === 0 &&
        context.remainingCases > 0 &&
        run.effectiveConfig.taskIntent !== 'plan';
      accepted = {
        action: 'dispatch',
        rationale: exploreBeforeFallback
          ? rejected
            ? `${rejected}；先只读探索已授权入口，再重新规划。`
            : 'AI 规划输出无效；使用已授权入口的只读探索结果重新规划。'
          : rejected
            ? `${rejected}；本轮没有可执行的规划。`
            : 'AI 规划输出被截断或格式不合法；服务端未采用该输出。',
        cases: [],
        exploreTargets: exploreBeforeFallback ? [run.targetUrl] : [],
        signedOutExploreTargets: [],
        coverageGaps: [
          exploreBeforeFallback
            ? rejected
              ? `${rejected}；仅探索已授权入口，等待下一轮规划。`
              : '首次 AI 规划无效；仅探索已授权入口，等待基于观察的下一轮规划。'
            : rejected
              ? `${rejected}；业务用例未得到确认。`
              : 'AI 规划的结构化输出无效；业务用例未得到确认。',
          ...(fallbackToTechnicalSmoke
            ? ['仅执行服务端固定的入口 HTTP/可见性技术冒烟。']
            : []),
        ],
      };
    } else {
      try {
        accepted = reviewSessionProposal(input, {
          ...context,
          targetUrl: run.targetUrl,
          allowedOrigins: run.effectiveConfig.allowedOrigins,
          protectedOrigins: this.coordinator.protectedOrigins,
          existingCases: context.cases.map((c) => c.definition),
          exploredUrls: context.session.exploredUrls,
          signedOutExploredUrls: context.session.signedOutExploredUrls ?? [],
          attachedObservationUrls: observationUrlsInPlanContext(context),
          imageInput: context.assertionCapabilities.imageInput,
          claimedRetests: (context.session.retests ?? []).map(
            (r) => r.findingId,
          ),
        });
      } catch (error) {
        // A model's invalid source attribution or unauthorized proposed case
        // must never become an executable business assertion. Preserve an
        // explicit coverage gap and use only the server-owned technical smoke
        // oracle (with immutable FR-013/016 criteria) on the approved entry.
        const invalidProposal =
          (error instanceof DomainError || error instanceof StorageError) &&
          ['VALIDATION_ERROR', 'TARGET_NOT_ALLOWED'].includes(error.code);
        if (!invalidProposal) throw error;
        invalidPlan = {
          reasonCode: error.code as PlanFailureCode,
          schemaErrors: [],
        };
        fallbackToTechnicalSmoke =
          context.cases.length === 0 &&
          context.remainingCases > 0 &&
          run.effectiveConfig.taskIntent !== 'plan';
        accepted = {
          action: 'dispatch',
          rationale: 'AI 规划不符合源引用或授权约束，已拒绝原方案。',
          cases: [],
          exploreTargets: [],
          signedOutExploreTargets: [],
          coverageGaps: [
            'AI 规划未通过服务端校验；未执行其业务断言。',
            ...(fallbackToTechnicalSmoke
              ? ['仅执行服务端固定的入口 HTTP/可见性技术冒烟。']
              : []),
          ],
        };
      }
    }
    // A problem reported by a retest case is the earlier one coming back:
    // link it even when the planner did not say so.
    const retestOfCase = new Map(
      (context.session.retests ?? [])
        .filter((r) => r.caseId)
        .map((r) => [r.caseId!, r.findingId]),
    );
    const named = new Set(
      (accepted.duplicateFindings ?? []).map((d) => d.findingId),
    );
    const recurrences = context.findings.flatMap((finding) => {
      const earlier = finding.caseIds
        .map((id) => retestOfCase.get(id))
        .find(Boolean);
      return earlier &&
        !named.has(finding.id) &&
        finding.triageDisposition !== 'duplicate' &&
        !finding.duplicateOf &&
        !finding.knownFindingId &&
        !finding.recurrenceOf
        ? [
            {
              findingId: finding.id,
              sameAs: earlier,
              reason: '复测已修复问题时再次出现。',
            },
          ]
        : [];
    });
    const reviewNotes = await mergeSessionFindings(client, run, [
      ...(accepted.duplicateFindings ?? []),
      ...recurrences,
    ]);
    const retries = await retrySessionCases(
      client,
      this.coordinator,
      run,
      context.cases,
      accepted.retryCaseIds ?? [],
    );
    const caseIds: string[] = [...retries.caseIds];
    const planningOnly = run.effectiveConfig.taskIntent === 'plan';
    if (fallbackToTechnicalSmoke && !planningOnly) {
      const c = smokeCase(run, run.targetUrl);
      await this.coordinator.insertCase(client, c);
      await this.coordinator.enqueue(
        client,
        run,
        'executor',
        'execute',
        `${c.id}:v${c.version}`,
        c.id,
        1,
        { entryUrl: run.targetUrl },
      );
      caseIds.push(c.id);
    }
    const retestsAdded: NonNullable<SessionReport['retests']> = [];
    for (const candidate of accepted.cases) {
      const { entryUrl, ...data } = candidate;
      const definition = parseContract('CaseDefinition', {
        ...data,
        id: randomUUID(),
        projectId: run.projectId,
        runId: run.id,
        version: 1,
        outline: [`Navigate ${entryUrl}`, ...data.outline],
      });
      await this.coordinator.insertCase(client, definition);
      if (!planningOnly)
        await this.coordinator.enqueue(
          client,
          run,
          'executor',
          'execute',
          `${definition.id}:v1`,
          definition.id,
          1,
          { entryUrl },
        );
      caseIds.push(definition.id);
      const target = candidate.retestOf
        ? context.retestFindings?.find(
            (t) => t.finding.id === candidate.retestOf,
          )
        : undefined;
      // A plan-only run dispatches nothing, so it re-checks nothing either.
      if (target && !planningOnly)
        retestsAdded.push({
          findingId: target.finding.id,
          title: target.finding.title.slice(0, 200),
          caseId: definition.id,
          outcome: 'pending',
          recurrenceFindingId: null,
        });
    }
    for (const url of planningOnly ? [] : accepted.exploreTargets)
      await this.coordinator.enqueue(
        client,
        run,
        'explorer',
        'explore',
        `session:${context.session.round}:${hashPayload(url)}`,
        null,
        1,
        { entryUrl: url },
      );
    // A signed-out exploration takes no sign-in and no exclusive account.
    for (const url of planningOnly ? [] : accepted.signedOutExploreTargets)
      await this.coordinator.enqueue(
        client,
        run,
        'explorer',
        'explore',
        `session:${context.session.round}:signed-out:${hashPayload(url)}`,
        null,
        1,
        { entryUrl: url, signedOut: true },
      );
    if (
      !planningOnly &&
      caseIds.length &&
      ['explore', 'plan'].includes(run.phase)
    )
      await this.coordinator.change(client, run, 'running', 'execute');
    const hasWork =
      caseIds.length > 0 ||
      accepted.exploreTargets.length > 0 ||
      accepted.signedOutExploreTargets.length > 0;
    // A dispatch that sends nothing contradicts itself: the prompt says to
    // finish when there is no new work. A rationale promising wrong-password
    // cases next to an empty cases list ended a session without testing them.
    // Ask once more, saying why; a second empty dispatch in a row stops as
    // before. With tasks still running, their results bring a review anyway.
    if (
      !hasWork &&
      !invalidPlan &&
      accepted.action === 'dispatch' &&
      !planningOnly &&
      !context.activeTasks?.length &&
      (context.remainingCases > 0 || context.remainingPages > 0) &&
      context.session.lastPlanFailure?.reasonCode !== 'EMPTY_DISPATCH'
    )
      invalidPlan = { reasonCode: 'EMPTY_DISPATCH', schemaErrors: [] };
    const invalidPlanStreak = invalidPlan
      ? (context.session.invalidPlanStreak ?? 0) + 1
      : 0;
    const planExhausted =
      invalidPlan !== null && invalidPlanStreak >= INVALID_PLAN_STREAK_LIMIT;
    // The planner's gaps are its current view and replace the last round's;
    // an invalid round's gaps are platform notes and are kept.
    const gaps = [
      ...context.session.coverageGaps,
      ...(invalidPlan ? accepted.coverageGaps : (accepted.platformNotes ?? [])),
      ...reviewNotes,
      ...retries.notes,
    ];
    if (invalidPlan) {
      gaps.push(
        planExhausted
          ? `主 AI 连续 ${INVALID_PLAN_STREAK_LIMIT} 轮规划输出不合格（${invalidPlan.reasonCode}），停止继续规划并进入收尾。`
          : invalidPlan.reasonCode === 'EMPTY_DISPATCH'
            ? '主 AI 本轮说要继续派工，但没有给出任何用例或探索地址，已要求它重新规划一次。'
            : `主 AI 本轮规划输出不合格（${invalidPlan.reasonCode}），未采用其业务用例，稍后重试规划。`,
      );
    }
    if (!hasWork && accepted.action === 'dispatch' && !invalidPlan)
      gaps.push('主 AI 未提出可执行的新任务，已停止重复派工。');
    if (!hasWork && !context.cases.length)
      gaps.push('本次没有可执行用例，不能据此认为目标系统通过测试。');
    const document: SessionReport = {
      ...context.session,
      // An invalid round keeps the session reviewable so the planner gets
      // another chance; only the streak limit (or an explicit plan-only run)
      // stops planning. The fixed technical smoke is dispatched without
      // stopping planning, so its result can still be reviewed and questioned.
      status:
        accepted.action === 'ask'
          ? 'reviewing'
          : planningOnly || planExhausted
            ? 'finalizing'
            : hasWork
              ? 'working'
              : invalidPlan
                ? 'reviewing'
                : 'finalizing',
      planningStopped: planningOnly || planExhausted,
      invalidPlanStreak,
      lastPlanFailure: invalidPlan,
      plan: clean(accepted.rationale),
      ...(!context.session.title && accepted.title?.trim()
        ? { title: clean(accepted.title).slice(0, 60) }
        : {}),
      caseIds: [...new Set([...context.session.caseIds, ...caseIds])],
      // Exploration history is updated only from completed results containing
      // valid PageGraph snapshots in advance(), never from accepted dispatches.
      coverageGaps: distinctGaps(gaps).slice(-100),
      ...(invalidPlan
        ? {}
        : {
            plannerGaps: distinctGaps(
              accepted.plannerGaps ?? accepted.coverageGaps,
            ).slice(0, 30),
          }),
      // Defaults the planner chose instead of asking, shown with the report.
      ...(context.session.assumptions?.length || accepted.assumptions?.length
        ? {
            // The same default restated with other spacing or punctuation
            // is one assumption.
            assumptions: [
              ...new Map(
                [
                  ...(context.session.assumptions ?? []),
                  ...(accepted.assumptions ?? []).map((item) =>
                    clean(item).slice(0, 300),
                  ),
                ]
                  .filter(Boolean)
                  .map(
                    (item) =>
                      [
                        item.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase(),
                        item,
                      ] as const,
                  )
                  .reverse(),
              ).values(),
            ]
              .reverse()
              .slice(-SESSION_ASSUMPTION_LIMIT),
          }
        : {}),
      history: [
        ...context.session.history,
        {
          round: context.session.round,
          reason: clean(accepted.rationale),
          caseIds,
          exploreTargets: accepted.exploreTargets,
        },
      ].slice(-SESSION_HISTORY_LIMIT),
      ...(context.session.retests?.length || retestsAdded.length
        ? {
            retests: refreshRetests(
              [...(context.session.retests ?? []), ...retestsAdded],
              context.cases,
              context.findings,
            ).slice(-50),
          }
        : {}),
    };
    await this.write(client, run, document);
  }
  async conclude(client: PoolClient, run: Run, input: unknown): Promise<void> {
    const conclusion = parseContract('SessionConclusion', input);
    const context = await this.context(client, run);
    if (!context) throw new StorageError('NOT_FOUND');
    const ids = new Set(context.cases.map((c) => c.definition.id));
    if (conclusion.caseComments.some((comment) => !ids.has(comment.caseId)))
      throw new StorageError('VALIDATION_ERROR');
    const retests = closeRetests(
      context.session,
      context.retestFindings ?? [],
      context.cases,
      context.findings,
    );
    await this.write(client, run, {
      ...context.session,
      status: 'complete',
      summary: clean(conclusion.overview),
      ...(retests.retests.length ? { retests: retests.retests } : {}),
      // The conclusion is the planner's final view; without one, its last
      // round's gaps stand.
      plannerGaps: [],
      coverageGaps: distinctGaps([
        ...context.session.coverageGaps,
        ...(conclusion.coverageGaps.length
          ? conclusion.coverageGaps
          : (context.session.plannerGaps ?? [])),
        ...retests.gaps,
        ...context.cases
          .filter((c) => !['passed', 'issue_found'].includes(c.outcome))
          .map((c) => `尚未验证：${c.definition.title}（${c.outcome}）`),
        ...context.findings
          .filter(
            (f) =>
              f.triageDisposition !== 'duplicate' && f.status !== 'confirmed',
          )
          .map((f) => `缺陷尚未复现确认：${f.title}（${f.status}）`),
      ]).slice(0, 100),
    });
  }
  async advance(
    client: PoolClient,
    run: Run,
    jobs: JobRow[],
  ): Promise<boolean> {
    let session = await this.read(client, run);
    if (!session) return false;
    const observed = await observedExplorationUrls(client, run, jobs);
    const verifiedSession = reconcileExploredUrls(session, observed);
    if (verifiedSession !== session) {
      session = verifiedSession;
      await this.write(client, run, session);
    }
    const latestMessage =
      (
        await client.query<{ id: string }>(
          'SELECT id FROM run_messages WHERE project_id=$1 AND run_id=$2 AND actor_id IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 1',
          [run.projectId, run.id],
        )
      ).rows[0]?.id ?? null;
    const pending = (job: JobRow) =>
      ['queued', 'running', 'waiting'].includes(job.status);
    // Completion watermarks are consumed only when a manager is enqueued.
    // Results arriving during its model call remain available for the next
    // review. Tick/retried finish calls cannot create competing managers.
    if (
      jobs.some(
        (job) =>
          ['coordinator', 'finalizer'].includes(job.role) && pending(job),
      )
    )
      return true;
    const children = jobs.filter(
      (job) =>
        ['explorer', 'executor', 'reproducer'].includes(job.role) &&
        ['explore', 'execute', 'reproduce', 'recover'].includes(
          String(job.result?.['stage'] ?? job.document.summary),
        ),
    );
    const completed = children
      .filter((job) => !pending(job))
      .map((job) => job.id);
    const reviewed = new Set(session.reviewedTaskIds ?? []);
    // Only completed explorer results backed by persisted, redacted snapshots
    // count as explored. A dispatch or warning alone never marks an address.
    const exploreNotes = [
      ...new Set(
        children
          .filter(
            (job) =>
              job.role === 'explorer' && !pending(job) && !reviewed.has(job.id),
          )
          .flatMap((job) => {
            const hasObservation =
              (observed.byTask.get(job.id)?.length ?? 0) > 0;
            const url =
              typeof job.result?.['entryUrl'] === 'string'
                ? clean(job.result['entryUrl']).slice(0, 200)
                : '目标页面';
            const warnings = Array.isArray(job.result?.['warnings'])
              ? (job.result['warnings'] as unknown[]).filter(
                  (warning): warning is string =>
                    typeof warning === 'string' && warning.trim().length > 0,
                )
              : [];
            const failure = job.result?.['failure'];
            const failureDetail =
              failure &&
              typeof failure === 'object' &&
              typeof (failure as { detail?: unknown }).detail === 'string'
                ? [(failure as { detail: string }).detail]
                : [];
            const reasons = warnings.length ? warnings : failureDetail;
            if (hasObservation)
              return reasons.map(
                (warning) =>
                  `探索 ${url} 已取得有效观察，但后续探索受阻：${clean(warning).slice(0, 300)}`,
              );
            if (reasons.length)
              return reasons.map(
                (warning) =>
                  `探索 ${url} 受阻，未取得有效观察：${clean(warning).slice(0, 300)}`,
              );
            return [
              `探索 ${url} 未取得有效观察（任务结果未包含有效页面快照）。`,
            ];
          }),
      ),
    ];
    if (exploreNotes.length)
      session = {
        ...session,
        coverageGaps: [
          ...new Set([...session.coverageGaps, ...exploreNotes]),
        ].slice(-100),
      };
    const hasNewResult = completed.some((id) => !reviewed.has(id));
    const hasNewMessage = latestMessage !== (session.messageCursor ?? null);
    const invalidPlanStreak = session.invalidPlanStreak ?? 0;
    // An invalid round is immediately re-planned while nothing is in flight:
    // there is no new result to wait for, and the streak limit plus the round
    // limit and budget bound the number of paid attempts.
    const retryInvalidPlan =
      invalidPlanStreak > 0 &&
      invalidPlanStreak < INVALID_PLAN_STREAK_LIMIT &&
      !session.planningStopped &&
      !children.some(pending);
    const reviewDue =
      run.phase !== 'finalize' &&
      session.status !== 'complete' &&
      !session.planningStopped &&
      session.round < SESSION_ROUND_LIMIT &&
      (session.round === 0 ||
        hasNewResult ||
        hasNewMessage ||
        retryInvalidPlan);
    const reproduced =
      run.phase !== 'finalize' && !reviewDue
        ? await this.coordinator.enqueueReproductions(
            client,
            run,
            jobs,
            session.planningStopped || session.round >= SESSION_ROUND_LIMIT
              ? undefined
              : (session.reviewedTaskIds ?? []),
          )
        : 0;
    if (reproduced && run.phase !== 'reproduce')
      run = await this.coordinator.change(client, run, 'running', 'reproduce');
    const childrenPending = reproduced > 0 || children.some(pending);
    if (session.status === 'planning' || session.status === 'reviewing') {
      const round = session.round;
      // The latest planner of the round: an interrupted one may have been
      // replaced by a retry (see Coordinator.stopTask).
      const manager = jobs
        .filter(
          (j) =>
            j.result?.['sessionRound'] === round && j.role === 'coordinator',
        )
        .sort(
          (a, b) => (b.document.attempt ?? 1) - (a.document.attempt ?? 1),
        )[0];
      if (
        manager &&
        ['interrupted', 'failed', 'cancelled'].includes(manager.status)
      ) {
        if (!childrenPending)
          await this.coordinator.finalize(
            client,
            run,
            run.terminationReason ?? 'worker_failure',
            'completed',
          );
        return true;
      }
    }
    if (reviewDue) {
      const next: SessionReport = {
        ...session,
        round: session.round + 1,
        messageCursor: latestMessage,
        reviewedTaskIds: [...new Set([...reviewed, ...completed])],
        status: session.round ? 'reviewing' : 'planning',
      };
      await this.write(client, run, next);
      await this.coordinator.enqueue(
        client,
        run,
        'coordinator',
        'plan',
        `session:${next.round}`,
        null,
        1,
        { sessionRound: next.round },
      );
      return true;
    }
    if (session.round >= SESSION_ROUND_LIMIT && !session.planningStopped) {
      session = {
        ...session,
        status: 'finalizing',
        planningStopped: true,
        coverageGaps: [
          ...session.coverageGaps,
          '规划轮次达到上限，停止继续补测。',
        ].slice(0, 100),
      };
      await this.write(client, run, session);
    }
    // A finish proposal stops adding work until fresh results arrive. Reporting
    // is allowed only after every browser job (including waiting jobs) settles.
    if (childrenPending) return true;
    if (!['finalizing', 'complete'].includes(session.status))
      await this.write(client, run, {
        ...session,
        status: 'finalizing',
      });
    if (run.phase !== 'finalize')
      run = await this.coordinator.change(client, run, 'running', 'finalize');
    const finalizer = jobs.find((job) => job.role === 'finalizer');
    if (finalizer && !pending(finalizer))
      await this.coordinator.finalize(
        client,
        run,
        run.terminationReason ??
          (finalizer.status === 'succeeded' ? 'normal' : 'worker_failure'),
        'completed',
      );
    else
      await this.coordinator.enqueue(
        client,
        run,
        'finalizer',
        'finalize',
        'session-report',
        null,
      );
    return true;
  }
  async finishRun(client: PoolClient, run: Run, reason: string): Promise<void> {
    const session = await this.read(client, run);
    if (!session) return;
    await this.write(client, run, {
      ...session,
      status: 'complete',
      coverageGaps:
        reason === 'normal'
          ? session.coverageGaps
          : [
              ...new Set([
                ...session.coverageGaps,
                `运行提前结束：${reason}，覆盖范围以实际执行记录为准。`,
              ]),
            ].slice(0, 100),
    });
  }
}
