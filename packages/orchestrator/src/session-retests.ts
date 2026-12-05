import type {
  CaseRecord,
  Finding,
  SessionReport,
  SessionRetest,
} from '@localqa/contracts';
import type { CaseWriteHold } from './write-safety.js';

/** Earlier problems now marked fixed, offered to the planner per round. */
export const RETEST_LIMIT = 20;

/** An earlier problem to re-check, with where its case started. */
export interface RetestTarget {
  finding: Finding;
  entryUrl: string | null;
  requiresLogin: boolean;
  /** Named when the run was started (a retest session): must be re-checked. */
  requested?: boolean;
}

const zentaoDone = (finding: Finding): boolean =>
  finding.externalIssue?.status === 'resolved' ||
  finding.externalIssue?.status === 'closed';
/** Resolved or closed in ZenTao as fixed. Closed as by-design, won't-fix or
 * duplicate is not a fix and is not re-checked. */
export const zentaoFixed = (finding: Finding): boolean =>
  zentaoDone(finding) && finding.externalIssue?.resolution === 'fixed';
/** Resolved in ZenTao as not reproducible. */
const zentaoNotReproduced = (finding: Finding): boolean =>
  zentaoDone(finding) && finding.externalIssue?.resolution === 'notrepro';

/** Marked fixed, so it is worth re-checking: closed in review or in ZenTao. */
export const markedFixed = (finding: Finding): boolean =>
  finding.triageDisposition === 'closed' || zentaoFixed(finding);

/** Seen again after it was closed, judged unreproducible, or resolved in
 * ZenTao: a recurrence to review again, not just another occurrence. */
export const reopensOnReturn = (finding: Finding): boolean =>
  markedFixed(finding) ||
  finding.triageDisposition === 'cannot_reproduce' ||
  zentaoNotReproduced(finding);

/** Each retest's outcome from its case's latest result. Recomputed every
 * round: a retried case can move from inconclusive to passed. */
export function refreshRetests(
  retests: readonly SessionRetest[],
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  caseWriteHolds?: Readonly<Record<string, CaseWriteHold>>,
): SessionRetest[] {
  return retests.map((retest) => {
    if (!retest.caseId) return retest;
    const hold = caseWriteHolds?.[retest.caseId];
    if (hold?.unknown)
      return { ...retest, outcome: 'inconclusive', recurrenceFindingId: null };
    const record = cases.find((c) => c.definition.id === retest.caseId);
    if (!record) return retest;
    // Never infer a new fix/recurrence from a held observation. Keep a prior
    // stored decision for history, unless there is a newer actual verdict
    // of no-conclusion (e.g. the bounded wait expired in Coordinator.finish).
    if (
      hold?.pending &&
      (!record.verdict ||
        record.outcome === 'passed' ||
        record.outcome === 'issue_found')
    )
      return retest;
    const reported = findings.filter((f) => f.caseIds.includes(retest.caseId!));
    const recurrence =
      reported.find(
        (f) => f.triageDisposition !== 'duplicate' && !f.duplicateOf,
      ) ?? reported[0];
    // A stale Finding is historical evidence, not a current failed verdict.
    // In particular, a blocked/inconclusive later attempt must not become a
    // recurrence just because an earlier attempt once reported a problem.
    const outcome: SessionRetest['outcome'] =
      record.outcome === 'passed'
        ? 'fixed'
        : record.outcome === 'issue_found'
          ? 'recurred'
          : record.outcome === 'not_run' && retest.outcome !== 'inconclusive'
            ? 'pending'
            : 'inconclusive';
    return {
      findingId: retest.findingId,
      title: retest.title,
      caseId: retest.caseId,
      outcome,
      recurrenceFindingId:
        outcome === 'recurred'
          ? (recurrence?.duplicateOf ?? recurrence?.id ?? null)
          : null,
    };
  });
}

export function maskHeldRetest(
  retest: SessionRetest,
  hold: CaseWriteHold | undefined,
): SessionRetest {
  return hold && (retest.outcome === 'fixed' || retest.outcome === 'recurred')
    ? { ...retest, outcome: 'inconclusive', recurrenceFindingId: null }
    : retest;
}

/** Live projection only: a pending write may settle and expose the factual
 * prior verdict again. Never persist a temporary pending downgrade to a
 * completed attempt; unknown writes require permanent reconciliation. */
export function projectRetests(
  retests: readonly SessionRetest[],
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  caseWriteHolds?: Readonly<Record<string, CaseWriteHold>>,
): SessionRetest[] {
  return refreshRetests(retests, cases, findings, caseWriteHolds).map(
    (retest) =>
      maskHeldRetest(
        retest,
        retest.caseId ? caseWriteHolds?.[retest.caseId] : undefined,
      ),
  );
}

/** At the end, every offered problem has a line: re-checked or not. */
export function closeRetests(
  session: SessionReport,
  targets: readonly RetestTarget[],
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  caseWriteHolds?: Readonly<Record<string, CaseWriteHold>>,
  blockedFindingIds?: ReadonlySet<string>,
  aliases?: Readonly<Record<string, string>>,
): { retests: SessionRetest[]; gaps: string[] } {
  // Recompute from actual latest verdicts. Unknown requires reconciliation;
  // a later pending hold only affects the current projection, not history.
  // A terminal run must not leave an unfinished actual recheck as pending.
  const retests = refreshRetests(
    session.retests ?? [],
    cases,
    findings,
    caseWriteHolds,
  ).map((retest): SessionRetest =>
    retest.outcome === 'pending'
      ? { ...retest, outcome: 'inconclusive', recurrenceFindingId: null }
      : retest,
  );
  const known = new Set(
    retests.map((r) => aliases?.[r.findingId] ?? r.findingId),
  );
  const gaps: string[] = [];
  for (const target of targets) {
    if (known.has(target.finding.id)) continue;
    const held = blockedFindingIds?.has(target.finding.id);
    retests.push({
      findingId: target.finding.id,
      title: target.finding.title.slice(0, 200),
      caseId: null,
      outcome: held ? 'inconclusive' : 'not_run',
      recurrenceFindingId: null,
    });
    known.add(target.finding.id);
    if (!held)
      gaps.push(
        `已修复问题本次没有复测：${target.finding.title.slice(0, 120)}`,
      );
  }
  for (const retest of retests)
    if (retest.outcome === 'pending' || retest.outcome === 'inconclusive')
      gaps.push(`已修复问题复测没有结论：${retest.title.slice(0, 120)}`);
  return { retests: retests.slice(0, 50), gaps };
}
