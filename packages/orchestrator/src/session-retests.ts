import type {
  CaseRecord,
  Finding,
  SessionDuplicateFinding,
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

export interface RetestWriteHolds {
  caseWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
  caseDecisionWriteHolds?: Readonly<Record<string, CaseWriteHold>>;
}

interface RetestAssertion {
  outcome: 'fixed' | 'recurred';
  verdictId: string;
  published: boolean;
  frozen: boolean;
  hold: CaseWriteHold | undefined;
}

export function conclusiveCaseRetest(record: CaseRecord | undefined) {
  const verdict = record?.verdict;
  if (verdict?.status === 'passed')
    return { outcome: 'fixed' as const, verdictId: verdict.id };
  if (verdict?.status === 'issue_found')
    return { outcome: 'recurred' as const, verdictId: verdict.id };
  return undefined;
}

/** Resolve the eligibility of the actual latest verdict, not just its result
 * string: a second pass is new evidence, not the already published fix. */
export function retestAssertions(
  retests: readonly SessionRetest[],
  cases: readonly CaseRecord[],
  holds: RetestWriteHolds,
): Map<string, RetestAssertion> {
  const byId = new Map(cases.map((c) => [c.definition.id, c]));
  return new Map(
    retests.flatMap((retest) => {
      const caseId = retest.caseId;
      if (!caseId) return [];
      const result = conclusiveCaseRetest(byId.get(caseId));
      if (!result) return [];
      const sameVerdict = retest.verdictId === result.verdictId;
      const published = sameVerdict && retest.outcome === result.outcome;
      const frozen = sameVerdict && retest.outcome === 'inconclusive';
      const hold = published
        ? holds.caseWriteHolds?.[caseId]
        : (holds.caseDecisionWriteHolds?.[caseId] ??
          holds.caseWriteHolds?.[caseId]);
      return [[caseId, { ...result, published, frozen, hold }] as const];
    }),
  );
}

export function isPendingRetest(assertion: RetestAssertion): boolean {
  return (
    !assertion.frozen && !!assertion.hold?.pending && !assertion.hold.unknown
  );
}

export function freezeRetest(
  retest: SessionRetest,
  verdictId: string,
): SessionRetest {
  return {
    ...retest,
    verdictId,
    outcome: 'inconclusive',
    recurrenceFindingId: null,
  };
}

/** Use only the actual latest verdict. A first conclusion needs the complete
 * decision relationship check, while a verified result of that same verdict
 * remains historical even if another retest later begins a write. */
export function refreshRetests(
  retests: readonly SessionRetest[],
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  holds: RetestWriteHolds = {},
  terminal = false,
): SessionRetest[] {
  const assertions = retestAssertions(retests, cases, holds);
  return retests.map((retest) => {
    if (!retest.caseId) return retest;
    const record = cases.find((c) => c.definition.id === retest.caseId);
    if (!record) return retest;
    const assertion = assertions.get(retest.caseId);
    if (assertion?.frozen) return retest;
    if (assertion?.hold?.unknown)
      return freezeRetest(retest, assertion.verdictId);
    if (assertion?.published) return retest;
    if (assertion?.hold?.pending && terminal)
      return freezeRetest(retest, assertion.verdictId);

    const { findingId, title, caseId } = retest;
    // A newer attempt without a current decision cannot inherit an earlier
    // fix or recurrence. Its evidence (like the original verdict) is retained.
    if (!assertion || assertion.hold?.pending)
      return {
        findingId,
        title,
        caseId,
        outcome:
          assertion ||
          (record.outcome === 'not_run' && retest.outcome !== 'inconclusive')
            ? 'pending'
            : 'inconclusive',
        recurrenceFindingId: null,
      };
    const reported =
      assertion.outcome === 'recurred'
        ? findings.filter((f) => f.caseIds.includes(caseId))
        : [];
    const recurrence =
      reported.find(
        (f) => f.triageDisposition !== 'duplicate' && !f.duplicateOf,
      ) ?? reported[0];
    return {
      findingId,
      title,
      caseId,
      outcome: assertion.outcome,
      verdictId: assertion.verdictId,
      recurrenceFindingId: recurrence?.duplicateOf ?? recurrence?.id ?? null,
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
  session: Pick<SessionReport, 'retests' | 'status'>,
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  holds: RetestWriteHolds,
): SessionRetest[] {
  const stored = session.retests ?? [];
  const retests =
    session.status === 'complete'
      ? stored
      : refreshRetests(stored, cases, findings, holds);
  return retests.map((retest) =>
    maskHeldRetest(
      retest,
      retest.caseId ? holds.caseWriteHolds?.[retest.caseId] : undefined,
    ),
  );
}

export function retestRecurrenceLinks(
  findings: readonly Finding[],
  caseSources: ReadonlyMap<string, string>,
  named?: ReadonlySet<string>,
): SessionDuplicateFinding[] {
  return findings.flatMap((finding) => {
    const earlier = finding.caseIds
      .map((id) => caseSources.get(id))
      .find(Boolean);
    return earlier &&
      !named?.has(finding.id) &&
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
}

/** At the end, every offered problem has a line: re-checked or not. */
export function closeRetests(
  session: SessionReport,
  targets: readonly RetestTarget[],
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  holds: RetestWriteHolds = {},
  blockedFindingIds?: ReadonlySet<string>,
  aliases?: Readonly<Record<string, string>>,
): { retests: SessionRetest[]; gaps: string[] } {
  const retests = refreshRetests(
    session.retests ?? [],
    cases,
    findings,
    holds,
    true,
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
