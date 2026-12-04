import type {
  ExternalIssue,
  Finding,
  ProjectFindingRow,
  SessionRetest,
} from '@localqa/contracts';
import { visibleFindings } from './findingDedup.ts';

export const severityLabel: Record<Finding['severity'], string> = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
  info: '提示',
};

export const findingStatusLabel: Record<Finding['status'], string> = {
  suspected: '待复现',
  confirmed: '已确认',
  unconfirmed: '未复现',
  blocked: '复现受阻',
};

export const triageLabel: Record<Finding['triageDisposition'], string> = {
  open: '待审核',
  accepted: '已确认是问题',
  duplicate: '重复',
  works_as_intended: '符合预期',
  cannot_reproduce: '无法复现',
  closed: '已关闭',
};

export type ReviewState = ProjectFindingRow['reviewState'];

export const reviewStateLabel: Record<ReviewState, string> = {
  needs_review: '待审核',
  open: '未解决',
  fixed: '已修复',
  dismissed: '已驳回',
};

/** How a finding relates to an earlier run's problem, if it does: another
 * occurrence of a known problem, or the return of a closed one. */
export interface EarlierLink {
  kind: 'known' | 'recurrence';
  findingId: string;
  label: string;
}

export const earlierLink = (finding: Finding): EarlierLink | null => {
  if (finding.recurrenceOf)
    return {
      kind: 'recurrence',
      findingId: finding.recurrenceOf,
      label: '再次出现',
    };
  if (finding.knownFindingId)
    return {
      kind: 'known',
      findingId: finding.knownFindingId,
      label: '已知问题',
    };
  return null;
};

export const zentaoStatusLabel = (
  status: string | null | undefined,
): string => {
  if (status === null || status === undefined || status === '') return '';
  if (status === 'active') return '激活';
  if (status === 'resolved') return '已解决';
  if (status === 'closed') return '已关闭';
  return status;
};

export const zentaoBadgeText = (issue: ExternalIssue): string => {
  const statusLabel = zentaoStatusLabel(issue.status);
  return statusLabel
    ? `禅道 #${issue.id} · ${statusLabel}`
    : `禅道 #${issue.id}`;
};

export const retestOutcomeLabel: Record<SessionRetest['outcome'], string> = {
  fixed: '已修复',
  recurred: '又出现',
  inconclusive: '没有结论',
  pending: '未出结果',
  not_run: '没复测',
};

export const shouldShowReleaseComparison = (
  findings: readonly Finding[],
  retests?: readonly SessionRetest[] | null,
): boolean =>
  (retests?.length ?? 0) > 0 ||
  visibleFindings(findings).some((f) =>
    Boolean(f.knownFindingId || f.recurrenceOf),
  ) ||
  findings.some((f) => Boolean(f.knownFindingId || f.recurrenceOf));

export interface ReleaseComparison {
  newIssues: number;
  knownIssues: number;
  recurredIssues: number;
  retestFixed: number;
  retestInconclusive: number;
  retestNotRun: number;
}

export const computeReleaseComparison = (
  findings: readonly Finding[],
  retests?: readonly SessionRetest[] | null,
): ReleaseComparison => {
  const active = visibleFindings(findings);
  const list = retests ?? [];
  return {
    newIssues: active.filter((f) => !f.knownFindingId && !f.recurrenceOf)
      .length,
    knownIssues: active.filter(
      (f) => Boolean(f.knownFindingId) && !f.recurrenceOf,
    ).length,
    recurredIssues: active.filter((f) => Boolean(f.recurrenceOf)).length,
    retestFixed: list.filter((r) => r.outcome === 'fixed').length,
    retestInconclusive: list.filter(
      (r) => r.outcome === 'pending' || r.outcome === 'inconclusive',
    ).length,
    retestNotRun: list.filter((r) => r.outcome === 'not_run').length,
  };
};
