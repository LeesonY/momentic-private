import type { Finding, ProjectFindingRow } from '@localqa/contracts';

export type ProjectFindingState = ProjectFindingRow['reviewState'];
export const PROJECT_FINDING_STATES: readonly ProjectFindingState[] = [
  'needs_review',
  'open',
  'fixed',
  'dismissed',
];

/** A finding with the run that reported it. */
export interface ProjectFindingSource {
  finding: Finding;
  runId: string;
  runCreatedAt: string;
  runTitle: string | null;
}

/** The four review buckets of the project findings list. A problem ZenTao
 * resolved or closed as fixed counts as fixed, as it does for retests. */
export function reviewState(
  disposition: Finding['triageDisposition'],
  externalIssue?: Finding['externalIssue'],
): ProjectFindingState {
  if (
    (disposition === 'open' || disposition === 'accepted') &&
    (externalIssue?.status === 'resolved' ||
      externalIssue?.status === 'closed') &&
    externalIssue.resolution === 'fixed'
  )
    return 'fixed';
  switch (disposition) {
    case 'accepted':
      return 'open';
    case 'closed':
      return 'fixed';
    case 'works_as_intended':
    case 'cannot_reproduce':
      return 'dismissed';
    default:
      return 'needs_review';
  }
}

const merged = (finding: Finding) =>
  finding.triageDisposition === 'duplicate' || !!finding.duplicateOf;

/**
 * One row per unique problem across a project's runs. A finding a later run
 * linked to an earlier one (knownFindingId) counts as another occurrence of
 * that row; merged duplicates within a run never form rows. A recurrence of a
 * closed problem is its own row, waiting for review. Newest sighting first.
 */
export function projectFindingRows(
  sources: readonly ProjectFindingSource[],
): ProjectFindingRow[] {
  const byId = new Map(sources.map((source) => [source.finding.id, source]));
  const groups = new Map<string, ProjectFindingSource[]>();
  for (const source of sources) {
    const finding = source.finding;
    if (merged(finding)) continue;
    const original = finding.knownFindingId
      ? byId.get(finding.knownFindingId)
      : undefined;
    // An occurrence whose original is gone (or merged) stands on its own.
    const rootId =
      original && !merged(original.finding) ? original.finding.id : finding.id;
    groups.set(rootId, [...(groups.get(rootId) ?? []), source]);
  }
  const rows: ProjectFindingRow[] = [];
  for (const [rootId, seen] of groups) {
    const root = byId.get(rootId)!;
    const ordered = [...seen].sort((a, b) =>
      a.runCreatedAt.localeCompare(b.runCreatedAt),
    );
    const first = ordered[0]!;
    const last = ordered.at(-1)!;
    rows.push({
      finding: root.finding,
      reviewState: reviewState(
        root.finding.triageDisposition,
        root.finding.externalIssue,
      ),
      occurrences: seen.length,
      firstSeenAt: first.runCreatedAt,
      lastSeenAt: last.runCreatedAt,
      lastSeenRunId: last.runId,
      lastSeenRunTitle: last.runTitle,
    });
  }
  return rows.sort(
    (a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      a.finding.id.localeCompare(b.finding.id),
  );
}

export function projectFindingCounts(
  rows: readonly ProjectFindingRow[],
): Record<ProjectFindingState, number> {
  const counts = { needs_review: 0, open: 0, fixed: 0, dismissed: 0 };
  for (const row of rows) counts[row.reviewState] += 1;
  return counts;
}
