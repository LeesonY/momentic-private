import type { PoolClient } from 'pg';
import type {
  Report,
  CaseRecord,
  Verdict,
  Finding,
  Reproduction,
  Artifact,
  ModelUsage,
  CaseDefinition,
  SessionReport,
  SessionRetest,
} from '@localqa/contracts';
import { parseContract } from '@localqa/contracts';
import { summarize } from '@localqa/domain';
import {
  readCaseWriteHolds,
  readFindingSourceWriteHolds,
  resolveFindingGroups,
  runDTO,
  writeReconciliationNote,
  type CaseWriteHold,
  type ReconciliationAction,
} from '@localqa/storage';
import { validateEvidenceReferences } from '../validation/references.js';
import { assessReplayDegradation } from '../replay/degrade.js';
import type { ArtifactStorageBackend } from '../artifacts/types.js';

const CLEANUP_STATUS = [
  'not_required',
  'pending',
  'running',
  'succeeded',
  'failed',
  'manual_required',
] as const;

type CleanupStatus = (typeof CLEANUP_STATUS)[number];

const CLEANUP_RANK: Record<CleanupStatus, number> = {
  not_required: 0,
  succeeded: 1,
  pending: 2,
  running: 3,
  manual_required: 4,
  failed: 5,
};

function isCleanupStatus(value: string): value is CleanupStatus {
  return (CLEANUP_STATUS as readonly string[]).includes(value);
}

// Reads finalizer job results only. Do not write this value onto runs.status
// or jobs.status: those CHECK lists do not contain the report enum.
export function resolveCleanupStatus(
  runStatus: string,
  recorded: readonly (string | null | undefined)[],
): { status: CleanupStatus; unrecognized: string[] } {
  const unrecognized: string[] = [];
  let status: CleanupStatus | null = null;

  for (const value of recorded) {
    if (value == null || value === '') continue;
    const mapped: CleanupStatus = isCleanupStatus(value)
      ? value
      : 'manual_required';
    if (!isCleanupStatus(value)) unrecognized.push(value.slice(0, 80));
    if (status === null || CLEANUP_RANK[mapped] > CLEANUP_RANK[status]) {
      status = mapped;
    }
  }

  if (status === null) {
    status = ['running', 'awaiting_input', 'cancelling'].includes(runStatus)
      ? 'pending'
      : 'not_required';
  }

  return { status, unrecognized };
}

// Report.warnings has a wire limit; keep reconciliation notices first.
export const REPORT_WARNING_LIMIT = 1000;

// A persisted, verdict-bound retest decision can outlive an unsettled ledger
// row. Do not call that decision a new pending or unknown write.
export const FROZEN_RETEST_REASON = 'RETEST_INCONCLUSIVE';
const FROZEN_RETEST_NOTE =
  '本次复测已记为无结论；原执行报告和验收仅供历史查阅，不能作为当前确认。';

async function readStoredSession(
  client: PoolClient,
  run: Report['run'],
): Promise<SessionReport | null> {
  const row = (
    await client.query<{ document: unknown }>(
      'SELECT document FROM run_sessions WHERE project_id=$1 AND run_id=$2',
      [run.projectId, run.id],
    )
  ).rows[0];
  return row ? parseContract('SessionReport', row.document) : null;
}

const retestVerdictKey = (
  caseId: string,
  findingId: string,
  verdictId: string,
) => `${caseId}:${findingId}:${verdictId}`.toLowerCase();

function frozenRetestVerdicts(retests: readonly SessionRetest[]) {
  return new Set(
    retests.flatMap(({ caseId, findingId, verdictId, outcome }) =>
      caseId && verdictId && outcome === 'inconclusive'
        ? [retestVerdictKey(caseId, findingId, verdictId)]
        : [],
    ),
  );
}

function matchesFrozenRetest(
  definition: CaseDefinition,
  verdict: Verdict,
  frozenRetests: ReadonlySet<string>,
): boolean {
  return (
    !!definition.retestOf &&
    verdict.caseId.toLowerCase() === definition.id.toLowerCase() &&
    frozenRetests.has(
      retestVerdictKey(definition.id, definition.retestOf, verdict.id),
    )
  );
}

/** Recover the exact freeze from the report projection even when a live
 * hold supplies the reason code. A hold alone does not add the freeze gap. */
export function projectedFrozenRetestCaseIds(
  cases: readonly CaseRecord[],
  retests: readonly SessionRetest[],
): ReadonlySet<string> {
  const frozenRetests = frozenRetestVerdicts(retests);
  return new Set(
    cases.flatMap(({ definition, outcome, verdict }) =>
      outcome === 'inconclusive' &&
      verdict?.status === 'inconclusive' &&
      verdict.gaps.length === 1 &&
      verdict.gaps[0] === FROZEN_RETEST_NOTE &&
      matchesFrozenRetest(definition, verdict, frozenRetests)
        ? [definition.id.toLowerCase()]
        : [],
    ),
  );
}

function sourceWriteNote(
  action: ReconciliationAction,
  caseId?: string,
): string {
  return action.sourceCaseId &&
    action.sourceCaseId.toLowerCase() !== caseId?.toLowerCase()
    ? ` 来源用例 ${action.sourceCaseId}${action.sourceRunId ? `（运行 ${action.sourceRunId}）` : ''}。`
    : '';
}

function reportHoldNote(hold: CaseWriteHold, caseId?: string): string {
  if (hold.unknown)
    return `${writeReconciliationNote(hold.unknown)}${sourceWriteNote(hold.unknown, caseId)}`;
  if (hold.pending)
    return `相关写操作尚在结算，不能确认本案或复测结论。${sourceWriteNote(hold.pending, caseId)}`;
  return '';
}

/** This is the current read model, not an edit to a stored verdict/Attempt.
 * Report scope includes only this case and its exact persisted retest source,
 * never admission-only requested targets or later retest peers. */
export async function projectReportCases(
  client: PoolClient,
  run: Report['run'],
  storedCases: readonly CaseRecord[],
) {
  const holds = await readCaseWriteHolds(
    client,
    run,
    storedCases
      .filter(
        ({ definition }) =>
          run.effectiveConfig.actionPolicy === 'approved_workflows' ||
          Boolean(definition.retestOf),
      )
      .map(({ definition }) => definition.id),
    'report',
  );
  // Reuse this session read for the overview; case-only requests need it
  // only if a linked conclusive verdict could match a persisted freeze.
  const storedSession = storedCases.some(
    ({ definition, verdict }) =>
      definition.retestOf &&
      (verdict?.status === 'passed' || verdict?.status === 'issue_found'),
  )
    ? await readStoredSession(client, run)
    : undefined;
  const frozenRetests = frozenRetestVerdicts(storedSession?.retests ?? []);
  const unknownWarnings: string[] = [];
  const pendingWarnings: string[] = [];
  const frozenCaseIds = new Set<string>();
  const cases = storedCases.map((record): CaseRecord => {
    const { definition, verdict } = record;
    const hold = holds.get(definition.id.toLowerCase());
    const note = hold ? reportHoldNote(hold, definition.id) : '';
    if (hold) {
      const title = definition.title
        .replace(/https?:\/\/\S+/gi, '[地址已省略]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      const action = hold.unknown ?? hold.pending;
      const step = action?.stepId ? ` 步骤 ID：${action.stepId}。` : '';
      (hold.unknown ? unknownWarnings : pendingWarnings).push(
        `用例「${title}」（${definition.id}）：${note}${step}`,
      );
    }
    if (record.outcome !== 'passed' && record.outcome !== 'issue_found')
      return record;
    if (
      verdict?.status === record.outcome &&
      matchesFrozenRetest(definition, verdict, frozenRetests)
    ) {
      frozenCaseIds.add(definition.id.toLowerCase());
      return {
        ...record,
        outcome: 'inconclusive',
        verdict: {
          ...verdict,
          status: 'inconclusive',
          reasonCode: hold?.unknown
            ? 'ACTION_OUTCOME_UNKNOWN'
            : hold?.pending
              ? 'ACTION_WRITE_PENDING'
              : FROZEN_RETEST_REASON,
          summary: note ? `${note} ${FROZEN_RETEST_NOTE}` : FROZEN_RETEST_NOTE,
          criterionResults: verdict.criterionResults.map((criterion) => ({
            ...criterion,
            result:
              criterion.result === 'passed' || criterion.result === 'failed'
                ? 'unknown'
                : criterion.result,
            reason: '此执行证据仅供历史查阅，不确认当前复测结果。',
          })),
          gaps: [FROZEN_RETEST_NOTE],
          ...(verdict.verified !== undefined ? { verified: [] } : {}),
        },
      };
    }
    if (!hold) return record;
    // Preserve the actual historical evidence. Do not present either a
    // pass or a confirmed issue/recurrence from a held case as current.
    return {
      ...record,
      outcome: 'inconclusive',
      verdict:
        verdict?.status === 'passed' || verdict?.status === 'issue_found'
          ? {
              ...verdict,
              status: 'inconclusive',
              reasonCode: hold.unknown
                ? 'ACTION_OUTCOME_UNKNOWN'
                : 'ACTION_WRITE_PENDING',
              summary: [...`${note} 先前判定（历史记录）：${verdict.summary}`]
                .slice(0, 4000)
                .join(''),
              criterionResults: verdict.criterionResults.map((criterion) =>
                criterion.result === 'passed' || criterion.result === 'failed'
                  ? {
                      ...criterion,
                      result: 'unknown',
                      reason: [
                        ...`${note} 先前验收（历史${criterion.result === 'passed' ? '通过' : '失败'}）：${criterion.reason}`,
                      ]
                        .slice(0, 2000)
                        .join(''),
                    }
                  : criterion,
              ),
              ...(verdict.verified !== undefined ? { verified: [] } : {}),
            }
          : verdict,
    };
  });
  const summary = summarize(cases.map(({ outcome }) => outcome));
  return {
    run: run.stats
      ? {
          ...run,
          stats: {
            ...run.stats,
            cases: summary.planned,
            passed: summary.passed,
            issues: summary.issueFound,
            blocked: summary.blocked,
          },
        }
      : run,
    cases,
    summary,
    warnings: [...unknownWarnings, ...pendingWarnings],
    holds,
    frozenCaseIds,
    storedSession,
  };
}

type RetestResult = Pick<SessionRetest, 'outcome' | 'recurrenceFindingId'>;

export function isConclusiveRetest(outcome: unknown): boolean {
  return outcome === 'fixed' || outcome === 'recurred';
}

/** Neither a pending nor an unknown write confirms a fix or recurrence.
 * Only the live retest projection changes; the stored history is untouched. */
export function projectRetestResult(
  result: RetestResult,
  hold: CaseWriteHold | undefined,
): RetestResult {
  return (hold?.unknown || hold?.pending) && isConclusiveRetest(result.outcome)
    ? { outcome: 'inconclusive', recurrenceFindingId: null }
    : result;
}

/** An explicitly requested source may be held before any linked case was
 * created. Describe that Finding separately, not as a failed technical smoke
 * case, and do not retroactively project holds from other retest runs. */
async function readUnlinkedRequestedFindingHolds(
  client: PoolClient,
  run: Report['run'],
  cases: readonly CaseRecord[],
) {
  const warnings: string[] = [];
  const byMember = new Map<string, CaseWriteHold>();
  if (run.effectiveConfig.taskIntent !== 'reproduce')
    return { warnings, byMember };
  const linked = new Set(
    cases.flatMap(({ definition }) =>
      definition.retestOf ? [definition.retestOf.toLowerCase()] : [],
    ),
  );
  const requested = (run.effectiveConfig.retestFindingIds ?? []).filter(
    (id) => !linked.has(id.toLowerCase()),
  );
  if (!requested.length) return { warnings, byMember };
  const groups = await resolveFindingGroups(client, run.projectId, requested);
  const unlinked = new Map(
    [...groups.values()]
      .filter(
        (group) => !group.memberIds.some((id) => linked.has(id.toLowerCase())),
      )
      .map((group) => [group.findingId, group]),
  );
  const holds = await readFindingSourceWriteHolds(client, run, [
    ...unlinked.keys(),
  ]);
  for (const [findingId, hold] of holds) {
    const group = unlinked.get(findingId);
    if (!group) continue;
    for (const id of group.memberIds) byMember.set(id.toLowerCase(), hold);
    const action = hold.unknown ?? hold.pending;
    const step = action?.stepId ? ` 步骤 ID：${action.stepId}。` : '';
    warnings.push(
      `点名复测问题（${findingId}）尚无关联用例；来源问题：${reportHoldNote(hold)}${step}`,
    );
  }
  return { warnings, byMember };
}

/** Mark server-generated triage notes, not arbitrary coverage prose.
 * The exact affected case must support this occurrence. A separate current
 * issue or verified retest of the occurrence still stands. */
function historicalFindingNotes(
  findings: readonly Finding[],
  retests: readonly SessionRetest[],
  cases: readonly CaseRecord[],
  frozenCaseIds: ReadonlySet<string>,
): (gap: string) => string {
  const byCase = new Map(cases.map((c) => [c.definition.id.toLowerCase(), c]));
  const confirmed = new Set(
    retests.flatMap((r) =>
      r.outcome === 'recurred' && r.recurrenceFindingId
        ? [r.recurrenceFindingId.toLowerCase()]
        : [],
    ),
  );
  const recurrencePairs = new Set<string>();
  const knownPairs = new Set<string>();
  for (const finding of findings) {
    const id = finding.id.toLowerCase();
    if (confirmed.has(id)) continue;
    const members = finding.caseIds.map((caseId) =>
      byCase.get(caseId.toLowerCase()),
    );
    if (members.some((c) => c?.outcome === 'issue_found')) continue;
    for (const c of members) {
      if (!c || !frozenCaseIds.has(c.definition.id.toLowerCase())) continue;
      // A known note names the persisted triage link, not the retest source.
      if (finding.knownFindingId)
        knownPairs.add(`${id}:${finding.knownFindingId.toLowerCase()}`);
      // The triage link can point at an earlier canonical issue than the
      // exact retest source (e.g. when the latter was a known occurrence).
      for (const prior of [c.definition.retestOf, finding.recurrenceOf])
        if (prior) recurrencePairs.add(`${id}:${prior.toLowerCase()}`);
    }
  }
  return (gap) => {
    const recurrence =
      /^缺陷再次出现：([\da-f-]{36}) 与之前(?:已关闭|禅道已解决|无法复现)的 ([\da-f-]{36}) 相同，按新问题待审核；/iu.exec(
        gap,
      );
    const known =
      /^已知问题：([\da-f-]{36}) 与之前运行中的 ([\da-f-]{36}) 是同一个问题；/iu.exec(
        gap,
      );
    const [match, pairs] = recurrence
      ? [recurrence, recurrencePairs]
      : [known, knownPairs];
    if (!match || !pairs.has(`${match[1]}:${match[2]}`.toLowerCase()))
      return gap;
    return [...`历史记录（关联复测未确认）：${gap}`].slice(0, 2000).join('');
  };
}

export async function readReportSession(
  client: PoolClient,
  run: Report['run'],
  projected: Awaited<ReturnType<typeof projectReportCases>>,
  findings: readonly Finding[],
): Promise<{ session: SessionReport | null; sourceWarnings: string[] }> {
  const requested = await readUnlinkedRequestedFindingHolds(
    client,
    run,
    projected.cases,
  );
  const session =
    projected.storedSession === undefined
      ? await readStoredSession(client, run)
      : projected.storedSession;
  const sourceWarnings = requested.warnings;
  if (!session) return { session: null, sourceWarnings };
  if (
    !projected.holds.size &&
    !requested.byMember.size &&
    !projected.frozenCaseIds.size
  )
    return { session, sourceWarnings };

  const retests = session.retests?.map((retest) => ({
    ...retest,
    ...projectRetestResult(
      retest,
      (retest.caseId
        ? projected.holds.get(retest.caseId.toLowerCase())
        : undefined) ?? requested.byMember.get(retest.findingId.toLowerCase()),
    ),
  }));
  const counts = projected.summary;
  const holds = [...projected.holds.values(), ...requested.byMember.values()];
  const writeStates = [
    ...(holds.some((hold) => hold.pending) ? ['尚未结算'] : []),
    ...(holds.some((hold) => hold.unknown) ? ['结果未知、需人工核对'] : []),
  ].join('或');
  // The stored model overview may assert a successful save or fix. Use a
  // deterministic current overview for holds or frozen decisions. An older
  // published pass under a transient hold can still return when it clears;
  // a verdict-bound freeze cannot be reversed by that same settlement.
  const summary = [
    `当前计划 ${counts.planned} 条用例，通过 ${counts.passed} 条，发现问题 ${counts.issueFound} 条，受阻 ${counts.blocked} 条，无结论 ${counts.inconclusive} 条，未执行 ${counts.notRun} 条。`,
    ...(writeStates
      ? [
          `存在${writeStates}的关联写操作；涉及这些写操作的先前通过或复测结论不能作为当前确认，问题及复现证据仍保留为历史记录。`,
        ]
      : []),
    ...(projected.frozenCaseIds.size
      ? [
          `${projected.frozenCaseIds.size} 条用例的关联复测已记为无结论；原执行报告、验收与证据仅供历史查阅。`,
        ]
      : []),
    ...(sourceWarnings.length
      ? [
          '点名复测的来源问题有未完成的写操作核对，见单独的问题告警；无关联的技术检查按其自身结果统计。',
        ]
      : []),
    ...(retests?.length
      ? [
          `当前复测：已修复 ${retests.filter((r) => r.outcome === 'fixed').length} 项，又出现 ${retests.filter((r) => r.outcome === 'recurred').length} 项，无结论或待定 ${retests.filter((r) => r.outcome === 'inconclusive' || r.outcome === 'pending').length} 项，未复测 ${retests.filter((r) => r.outcome === 'not_run').length} 项。`,
        ]
      : []),
  ].join('\n');
  const markHistorical = projected.frozenCaseIds.size
    ? historicalFindingNotes(
        findings,
        retests ?? [],
        projected.cases,
        projected.frozenCaseIds,
      )
    : undefined;
  return {
    sourceWarnings,
    session: {
      ...session,
      summary,
      ...(retests ? { retests } : {}),
      ...(markHistorical
        ? {
            coverageGaps: session.coverageGaps.map(markHistorical),
            ...(session.plannerGaps
              ? { plannerGaps: session.plannerGaps.map(markHistorical) }
              : {}),
          }
        : {}),
    },
  };
}

export interface ReportBuildOptions {
  artifactStore?: ArtifactStorageBackend;
  example?: boolean;
}

export class ReportBuilder {
  async build(
    client: PoolClient,
    projectId: string,
    runId: string,
    options?: ReportBuildOptions,
  ): Promise<Report> {
    // 1. Fetch Run DTO
    const run = await runDTO(client, projectId, runId);

    // 2. Fetch planned cases
    const casesRows = (
      await client.query<{ id: string; document: CaseDefinition }>(
        'SELECT id, document FROM run_cases WHERE project_id = $1 AND run_id = $2 ORDER BY id',
        [projectId, runId],
      )
    ).rows;

    // 3. Fetch case attempts
    const attemptsRows = (
      await client.query<{
        id: string;
        case_id: string;
        attempt_number: number;
        status: string;
      }>(
        'SELECT id, case_id, attempt_number, status FROM case_attempts WHERE project_id = $1 AND run_id = $2 ORDER BY attempt_number ASC',
        [projectId, runId],
      )
    ).rows;
    const attemptedCaseIds = new Set(
      attemptsRows
        .filter((a) =>
          ['running', 'completed', 'interrupted', 'cancelled'].includes(
            a.status,
          ),
        )
        .map((a) => a.case_id),
    );

    // 4. Fetch final valid verdicts
    const verdictsRows = (
      await client.query<{
        id: string;
        case_id: string;
        attempt_id: string;
        document: Verdict;
      }>(
        `SELECT v.id, v.case_id, v.attempt_id, v.document
         FROM run_cases c
         JOIN LATERAL (
           SELECT verdict.id,verdict.case_id,verdict.attempt_id,verdict.document
             FROM (
               SELECT a.id AS attempt_id
                 FROM case_attempts a
                 JOIN jobs j ON j.project_id=a.project_id AND j.id=a.task_id
                WHERE a.project_id=c.project_id AND a.run_id=c.run_id
                  AND a.case_id=c.id AND j.role<>'reproducer'
                ORDER BY a.attempt_number DESC LIMIT 1
             ) latest
             JOIN verdicts verdict ON verdict.project_id=c.project_id
               AND verdict.case_id=c.id AND verdict.attempt_id=latest.attempt_id
               AND verdict.valid
            WHERE NOT EXISTS (
              SELECT 1 FROM verdict_invalidations i
               WHERE i.project_id=verdict.project_id AND i.verdict_id=verdict.id
            )
         ) v ON TRUE
         WHERE c.project_id = $1 AND c.run_id = $2`,
        [projectId, runId],
      )
    ).rows;
    const verdictByCaseId = new Map<string, Verdict>();
    for (const row of verdictsRows) {
      verdictByCaseId.set(row.case_id, row.document);
    }

    // 5. Fetch findings
    const findingsRows = (
      await client.query<{ document: Finding }>(
        'SELECT document FROM findings WHERE project_id = $1 AND run_id = $2 ORDER BY id ASC',
        [projectId, runId],
      )
    ).rows;
    const findings = findingsRows.map((f) => f.document);

    // 6. Fetch reproductions
    const reproductionsRows = (
      await client.query<{ document: Reproduction }>(
        'SELECT document FROM reproductions WHERE project_id = $1 AND run_id = $2 ORDER BY id ASC',
        [projectId, runId],
      )
    ).rows;
    const reproductions = reproductionsRows.map((r) => r.document);

    // 7. Fetch artifacts
    const artifactsRows = (
      await client.query<{ document: Artifact }>(
        'SELECT document FROM artifacts WHERE project_id = $1 AND run_id = $2 ORDER BY id ASC',
        [projectId, runId],
      )
    ).rows;
    const artifacts = artifactsRows.map((a) => a.document);

    // 8. Fetch steps for replay assessment
    const stepsRows = (
      await client.query<{ document: import('@localqa/contracts').Step }>(
        'SELECT document FROM steps WHERE project_id = $1 AND run_id = $2 ORDER BY seq ASC',
        [projectId, runId],
      )
    ).rows;
    const steps = stepsRows.map((s) => s.document);

    // 9. Fetch model requests and aggregate usage
    const modelReqRows = (
      await client.query<{
        status: string;
        redacted_diagnostic: Record<string, unknown>;
      }>(
        'SELECT status, redacted_diagnostic FROM model_requests WHERE project_id = $1 AND run_id = $2',
        [projectId, runId],
      )
    ).rows;

    const usageMap = new Map<
      string,
      {
        profileId: string;
        configuredModelId: string;
        reportedModelId: string | null;
        requests: number;
        inputTokens: number;
        outputTokens: number;
        sources: Set<string>;
      }
    >();

    for (const req of modelReqRows) {
      const diag = req.redacted_diagnostic || {};
      const profileId = String(
        diag.profileId || run.effectiveConfig.models.coordinator.profileId,
      );
      const configuredModelId = String(diag.configuredModelId || 'unknown');
      const reportedModelId =
        typeof diag.reportedModelId === 'string' ? diag.reportedModelId : null;
      const key = `${profileId}:${configuredModelId}:${reportedModelId ?? ''}`;

      const existing = usageMap.get(key) || {
        profileId,
        configuredModelId,
        reportedModelId,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        sources: new Set<string>(),
      };

      existing.requests += 1;
      const inTok = Number(diag.inputTokens);
      const outTok = Number(diag.outputTokens);
      if (Number.isSafeInteger(inTok) && inTok > 0)
        existing.inputTokens += inTok;
      if (Number.isSafeInteger(outTok) && outTok > 0)
        existing.outputTokens += outTok;

      const src = String(diag.usageSource || 'unknown');
      existing.sources.add(src);
      usageMap.set(key, existing);
    }

    const modelUsage: ModelUsage[] = Array.from(usageMap.values()).map(
      (item) => {
        let usageSource: ModelUsage['usageSource'] = 'unknown';
        if (item.sources.size === 1) {
          const single = Array.from(item.sources)[0];
          if (
            single === 'reported' ||
            single === 'estimated' ||
            single === 'unknown'
          ) {
            usageSource = single;
          } else {
            usageSource = 'mixed';
          }
        } else if (item.sources.size > 1) {
          usageSource = 'mixed';
        }

        return {
          profileId: item.profileId,
          configuredModelId: item.configuredModelId,
          reportedModelId: item.reportedModelId,
          requests: item.requests,
          inputTokens: item.inputTokens > 0 ? item.inputTokens : null,
          outputTokens: item.outputTokens > 0 ? item.outputTokens : null,
          usageSource,
        };
      },
    );

    // 10. Build case records and determine outcomes
    const storedCases: CaseRecord[] = casesRows.map(({ id, document }) => {
      const verdict = verdictByCaseId.get(id) ?? null;
      return {
        definition: document,
        outcome:
          verdict?.status ??
          (attemptedCaseIds.has(id) ? 'inconclusive' : 'not_run'),
        verdict,
      };
    });

    // 11. Project holds even when a lost lease left no verdict.
    const projected = await projectReportCases(client, run, storedCases);
    const { cases, summary } = projected;
    const { session, sourceWarnings } = await readReportSession(
      client,
      run,
      projected,
      findings,
    );

    // 12. Validate evidence references and check missing files
    const allVerdicts = Array.from(verdictByCaseId.values());
    const refCheck = await validateEvidenceReferences(
      projectId,
      runId,
      artifacts,
      allVerdicts,
      findings,
      reproductions,
      options?.artifactStore,
    );

    // 13. Replay assessment
    const replayAssessment = assessReplayDegradation(
      artifacts,
      steps,
      refCheck.manifest,
    );

    // 14. Aggregate warnings
    const warnings: string[] = [
      ...projected.warnings,
      ...sourceWarnings,
      ...refCheck.warnings,
      ...replayAssessment.warnings,
    ];

    if (run.budgetUsed.actions >= run.effectiveConfig.budget.maxActions) {
      warnings.push('会话已用完配置的动作预算。');
    }
    if (run.budgetUsed.modelCalls >= run.effectiveConfig.budget.maxModelCalls) {
      warnings.push('会话已用完配置的模型调用预算。');
    }

    // 15. Coverage gaps calculation
    const coverageGaps: string[] = [...sourceWarnings];
    if (summary.notRun > 0) {
      const notRunTitles = cases
        .filter((c) => c.outcome === 'not_run')
        .map((c) => c.definition.title);
      coverageGaps.push(
        `${summary.notRun} 条计划用例没有开始：${notRunTitles.slice(0, 5).join('、')}${notRunTitles.length > 5 ? '…' : ''}`,
      );
    }
    if (summary.blocked > 0) {
      coverageGaps.push(
        `${summary.blocked} 条用例因账号、权限、数据或环境原因受阻`,
      );
    }
    if (summary.inconclusive > 0) {
      coverageGaps.push(`${summary.inconclusive} 条用例证据不足，没有结论`);
    }
    if (run.terminationReason && run.terminationReason !== 'normal') {
      coverageGaps.push(`会话提前结束，原因：${run.terminationReason}`);
    }
    if (coverageGaps.length === 0) {
      coverageGaps.push(
        `${summary.planned} 条计划用例全部执行并判定。超过最大深度 ${run.effectiveConfig.budget.maxDepth} 的路径和未授权的来源按策略未测。`,
      );
    }

    // 16. Cleanup status from finalizer job results. A terminal run with no
    // recorded cleanup is not_required, never succeeded.
    const cleanupRows = (
      await client.query<{ cleanup_status: string | null }>(
        `SELECT result->>'cleanupStatus' AS cleanup_status
         FROM jobs
         WHERE project_id = $1 AND run_id = $2 AND role = 'finalizer'`,
        [projectId, runId],
      )
    ).rows;
    const resolvedCleanup = resolveCleanupStatus(
      run.status,
      cleanupRows.map((row) => row.cleanup_status),
    );
    const cleanupStatus =
      run.effectiveConfig.actionPolicy === 'approved_workflows' &&
      ['not_required', 'succeeded'].includes(resolvedCleanup.status)
        ? 'manual_required'
        : resolvedCleanup.status;
    if (
      cleanupStatus === 'manual_required' &&
      run.effectiveConfig.actionPolicy === 'approved_workflows'
    )
      warnings.push(
        '本次允许业务操作，尚无独立的测试数据清理证据，请核对并清理测试数据。',
      );
    for (const value of resolvedCleanup.unrecognized) {
      warnings.push(`收尾清理状态「${value}」无法识别，按「需人工清理」记录。`);
    }
    if (cleanupStatus === 'failed') {
      warnings.push('测试数据清理失败（已记在清理状态里），不算成功。');
    }

    const reportData: Report = {
      schemaVersion: 1,
      example: options?.example ?? false,
      generatedAt: new Date().toISOString(),
      run: projected.run,
      summary,
      cases,
      findings,
      reproductions,
      artifacts,
      modelUsage,
      ...(session ? { session } : {}),
      coverageGaps,
      cleanupStatus,
      warnings: warnings.slice(0, REPORT_WARNING_LIMIT),
    };

    return parseContract('Report', reportData);
  }
}
